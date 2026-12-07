import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
    existsSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    renameSync,
    rmSync,
    statfsSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { json } from "node:stream/consumers";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import pacote from "pacote";
import { gt, lt, maxSatisfying, prerelease, valid, validRange } from "semver";
import ts from "typescript";

// Popular and Critical packages both exceed this limit:
// https://github.com/microsoft/DefinitelyTyped-tools/blob/a014cafa97b565021d8013e4721e8245ef3ded5e/packages/mergebot/src/pr-info.ts#L750
const maxMonthlyDownloads = 200_000;
const root = fileURLToPath(new URL("../", import.meta.url));
const dependencyGroups = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];
let packageProgress = "";

/** @param {string} typingsPackageName */
function libraryNameFor(typingsPackageName) {
    return typingsPackageName.includes("__") ? `@${typingsPackageName.replace("__", "/")}` : typingsPackageName;
}

/** @param {string} message */
function logPackage(message) {
    console.error(`${packageProgress}${message}`);
}

/** @param {number} attempt */
function retryDelay(attempt) {
    return Math.ceil(Math.min(60_000, 1_000 * 2 ** attempt) * (0.5 + Math.random() / 2));
}

/** @param {unknown} error */
function isTimeout(error) {
    while (error instanceof Error) {
        if (error.name === "TimeoutError") {
            return true;
        }
        error = error.cause;
    }
    return false;
}

/**
 * @param {typeof fetch} fetcher
 * @param {(ms: number, signal?: AbortSignal) => Promise<void>} wait
 * @param {() => number} now
 * @returns {typeof fetch}
 */
export function createNpmFetch(
    fetcher = fetch,
    wait = (ms, signal) => setTimeout(ms, undefined, { signal }),
    now = () => performance.now(),
) {
    let downloadQueue = Promise.resolve();
    let lastDownloadRequest = -Infinity;
    let downloadCooldownUntil = -Infinity;
    return async (input, options) => {
        const url = input instanceof Request ? input.url : String(input);
        const parsedUrl = new URL(url);
        const isDownloadRequest = parsedUrl.origin === "https://api.npmjs.org"
            && parsedUrl.pathname.startsWith("/downloads/");
        const method = (options?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
        const signal = options?.signal ?? (input instanceof Request ? input.signal : undefined);
        const retryableStatuses = [408, 429, 500, 502, 503, 504];
        for (let attempt = 0;; attempt++) {
            signal?.throwIfAborted();
            const request = async () => {
                signal?.throwIfAborted();
                if (isDownloadRequest) {
                    const delay = Math.max(lastDownloadRequest + 20_000, downloadCooldownUntil) - now();
                    if (delay > 0) {
                        await wait(delay, signal ?? undefined);
                    }
                    signal?.throwIfAborted();
                    lastDownloadRequest = now();
                }
                const timeout = AbortSignal.timeout(30_000);
                let response;
                try {
                    response = await fetcher(input, {
                        ...options,
                        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
                    });
                } catch (error) {
                    // fetch reports connection failures (e.g. EPIPE/ECONNRESET on a stale pooled socket) as TypeError.
                    if (
                        !(error instanceof TypeError) || !["GET", "HEAD"].includes(method) || signal?.aborted
                        || attempt === 5
                    ) {
                        throw error;
                    }
                    return { delay: retryDelay(attempt), reason: String(error.cause ?? error) };
                }
                if (!["GET", "HEAD"].includes(method) || !retryableStatuses.includes(response.status)) {
                    return { response };
                }
                const retryAfter = response.headers.get("retry-after")?.trim();
                const requestedDelay = retryAfter === undefined
                    ? NaN
                    : /^\d+$/.test(retryAfter)
                    ? Number(retryAfter) * 1_000
                    : Date.parse(retryAfter) - Date.now();
                if (requestedDelay > 2_147_483_647) {
                    throw new Error(`Retry-After exceeds the supported timer duration: ${url}`);
                }
                const delay = Number.isFinite(requestedDelay)
                    ? Math.max(0, requestedDelay)
                    : retryDelay(attempt);
                if (isDownloadRequest) {
                    downloadCooldownUntil = Math.max(downloadCooldownUntil, now() + delay);
                }
                if (attempt === 5) {
                    return { response };
                }
                await response.body?.cancel();
                return { response, delay, reason: `HTTP ${response.status}` };
            };
            const pending = isDownloadRequest ? downloadQueue.then(request) : request();
            if (isDownloadRequest) {
                downloadQueue = pending.then(() => {}, () => {});
            }
            const { response, delay, reason } = await pending;
            if (delay === undefined) {
                return /** @type {Response} */ (response);
            }
            logPackage(`Retrying ${url} in ${delay}ms (retry ${attempt + 1}/5, ${reason})`);
            await wait(delay, signal ?? undefined);
        }
    };
}

export const npmFetch = createNpmFetch();

/**
 * @typedef {{ typingsPackageName: string; libraryName: string; asOfVersion: string }} Removal
 * @typedef {{ file: string; group: string; version: string }} Pin
 * @typedef {Removal & { testCommand: string; pins: Pin[] }} TestedRemoval
 * @typedef {{ path: string; error: string }} TestFailure
 * @typedef {(name: string) => Promise<Record<string, unknown> | undefined>} TypesMetadataReader
 * @typedef {{ shardIndex?: number; shardCount?: number; packageNames?: readonly string[]; readTypesMetadata?: TypesMetadataReader; wait?: (ms: number) => Promise<void> }} ScanOptions
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {Record<string, unknown>} typings
 * @param {string} typesName
 */
function publishedVersions(typings, typesName) {
    if (!isRecord(typings.versions) || !Object.keys(typings.versions).length) {
        throw new Error(`Missing published versions for ${typesName}`);
    }
    const versions = Object.keys(typings.versions);
    if (versions.some(version => !valid(version))) {
        throw new Error(`Invalid published versions for ${typesName}`);
    }
    return versions;
}

/**
 * @param {string} libraryName
 * @param {Record<string, unknown>} manifest
 * @param {readonly string[]} fileNames
 */
export function hasBundledTypes(libraryName, manifest, fileNames) {
    const packageRoot = `/node_modules/${libraryName}/`;
    const files = new Set(fileNames.map(name => packageRoot + name));
    const packageJson = JSON.stringify(manifest);
    /** @type {import("typescript").ModuleResolutionHost} */
    const host = {
        fileExists: path => files.has(path),
        readFile: path => path === `${packageRoot}package.json` ? packageJson : undefined,
    };
    /** @type {import("typescript").ResolutionMode[]} */
    const resolutionModes = [ts.ModuleKind.ESNext, ts.ModuleKind.CommonJS];
    // Let TypeScript find both explicit types and implicit declarations beside entry points.
    return resolutionModes.some(mode => {
        const { resolvedModule } = ts.resolveModuleName(
            libraryName,
            "/index.ts",
            { module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext },
            host,
            undefined,
            undefined,
            mode,
        );
        return resolvedModule !== undefined && /\.(?:[cm]?ts|tsx)$/.test(resolvedModule.resolvedFileName);
    });
}

/**
 * @param {string} url
 * @param {typeof fetch} fetcher
 * @param {boolean} skipServerErrors
 */
async function fetchJson(url, fetcher, skipServerErrors = false) {
    let response;
    try {
        response = await fetcher(url, {
            headers: { accept: "application/json" },
        });
    } catch (cause) {
        throw new Error(`Failed to fetch metadata response: ${url}: ${cause}`, { cause });
    }
    if (response.status === 404 || (skipServerErrors && response.status >= 500 && response.status < 600)) {
        logPackage(`Skipping unavailable metadata (HTTP ${response.status}): ${url}`);
        await response.body?.cancel();
        return undefined;
    }
    if (!response.ok) {
        throw new Error(`Request failed (${response.status} ${response.statusText}): ${url}`);
    }
    if (!response.body) {
        throw new Error(`Missing JSON response body: ${url}`);
    }
    let result;
    try {
        result = await json(Readable.from(response.body, { signal: AbortSignal.timeout(30_000) }));
    } catch (cause) {
        throw new Error(`Failed to read JSON metadata response body: ${url}: ${cause}`, { cause });
    }
    if (!isRecord(result)) {
        throw new Error(`Expected an object from ${url}`);
    }
    return result;
}

/**
 * @param {string} cache
 * @param {(name: string, options: { cache: string; fullMetadata: true; offline?: boolean; preferOnline?: boolean }) => Promise<unknown>} readPackument
 * @returns {TypesMetadataReader}
 */
export function createCachedTypesMetadata(cache, readPackument = pacote.packument) {
    return async name => {
        const metadata = await readPackument(name, { cache, fullMetadata: true, offline: true }).catch(error => {
            if (!isRecord(error) || error.code !== "ENOTCACHED") {
                throw error;
            }
            logPackage(`Fetching uncached npm metadata for ${name}`);
            return readPackument(name, { cache, fullMetadata: true, preferOnline: true });
        }).catch(error => {
            if (!isRecord(error) || error.code !== "E404") {
                throw error;
            }
            logPackage(`Skipping unavailable npm metadata: ${name}`);
            return undefined;
        });
        if (metadata !== undefined && !isRecord(metadata)) {
            throw new Error(`Invalid cached npm metadata for ${name}`);
        }
        return metadata;
    };
}

/**
 * @param {string} libraryName
 * @param {string} version
 * @param {typeof fetch} fetcher
 */
async function getPackageFiles(libraryName, version, fetcher) {
    const metadata = await fetchJson(`https://unpkg.com/${libraryName}@${version}/?meta`, fetcher, true);
    if (!metadata) {
        return undefined;
    }
    if (
        metadata.package !== libraryName || metadata.version !== version || metadata.prefix !== "/"
        || !Array.isArray(metadata.files)
        || !metadata.files.every(file => isRecord(file) && typeof file.path === "string" && file.path.startsWith("/"))
    ) {
        throw new Error(`Invalid UNPKG metadata for ${libraryName}@${version}`);
    }
    return metadata.files.map(file => file.path.slice(1));
}

/**
 * @param {string} typingsPackageName
 * @param {typeof fetch} fetcher
 * @param {TypesMetadataReader | undefined} readTypesMetadata
 * @returns {Promise<Removal | undefined>}
 */
async function findRemoval(typingsPackageName, fetcher, readTypesMetadata) {
    const libraryName = libraryNameFor(typingsPackageName);
    const manifest = await fetchJson(`https://registry.npmjs.org/${encodeURIComponent(libraryName)}/latest`, fetcher);
    if (!manifest) {
        return undefined;
    }
    const asOfVersion = manifest.version;
    if (typeof asOfVersion !== "string" || !valid(asOfVersion)) {
        throw new Error(`Invalid npm version for ${libraryName}: ${asOfVersion}`);
    }
    if (prerelease(asOfVersion)) {
        logPackage(`Skipping ${libraryName}: latest is a prerelease (${asOfVersion})`);
        return undefined;
    }

    const typesName = `@types/${typingsPackageName}`;
    if (
        [manifest.dependencies, manifest.optionalDependencies, manifest.peerDependencies].some(dependencies =>
            isRecord(dependencies) && Object.hasOwn(dependencies, typesName)
        )
    ) {
        logPackage(`Skipping ${libraryName}: its bundled types still depend on ${typesName}`);
        return undefined;
    }

    const downloads = await fetchJson(`https://api.npmjs.org/downloads/point/last-month/${typesName}`, fetcher);
    if (!downloads) {
        return undefined;
    }
    if (
        typeof downloads.downloads !== "number" || !Number.isSafeInteger(downloads.downloads)
        || downloads.downloads < 0
    ) {
        throw new Error(`Invalid monthly download count for ${typesName}`);
    }
    if (downloads.downloads > maxMonthlyDownloads) {
        logPackage(`Skipping Popular or Critical package ${typesName} (${downloads.downloads} monthly downloads)`);
        return undefined;
    }

    const typings = readTypesMetadata
        ? await readTypesMetadata(typesName)
        : await fetchJson(`https://registry.npmjs.org/${encodeURIComponent(typesName)}`, fetcher);
    if (!typings) {
        return undefined;
    }
    const versions = publishedVersions(typings, typesName);
    if (versions.some(version => !gt(asOfVersion, version))) {
        logPackage(`Skipping ${libraryName}@${asOfVersion}: not newer than every published ${typesName} version`);
        return undefined;
    }
    const files = await getPackageFiles(libraryName, asOfVersion, fetcher);
    if (!files || !hasBundledTypes(libraryName, manifest, files)) {
        return undefined;
    }

    return { typingsPackageName, libraryName, asOfVersion };
}

/**
 * @param {string} repoRoot
 * @param {typeof fetch} fetcher
 * @param {ScanOptions} options
 */
export async function findRemovals(
    repoRoot,
    fetcher = npmFetch,
    { shardIndex = 0, shardCount = 1, packageNames: includedNames, readTypesMetadata, wait = ms => setTimeout(ms) } =
        {},
) {
    if (
        !Number.isSafeInteger(shardCount) || shardCount < 1
        || !Number.isSafeInteger(shardIndex) || shardIndex < 0 || shardIndex >= shardCount
    ) {
        throw new Error("Expected 0 <= shardIndex < shardCount with a positive integer shardCount");
    }
    const packageNames = readdirSync(join(repoRoot, "types"), { withFileTypes: true })
        .filter(entry => entry.isDirectory() && existsSync(join(repoRoot, "types", entry.name, "package.json")))
        .map(entry => entry.name)
        .sort()
        .filter(name => {
            const metadata = JSON.parse(readFileSync(join(repoRoot, "types", name, "package.json"), "utf8"));
            return !metadata.nonNpm && (!includedNames || includedNames.includes(name));
        })
        .filter(name => createHash("sha256").update(name).digest().readUInt32BE(0) % shardCount === shardIndex);

    console.error(
        `Checking ${packageNames.length} npm-backed packages for bundled types (shard ${
            shardIndex + 1
        }/${shardCount})...`,
    );
    /** @type {Removal[]} */
    const removals = [];
    try {
        for (const [index, name] of packageNames.entries()) {
            packageProgress = `[${index + 1}/${packageNames.length}] `;
            logPackage(`Checking @types/${name}`);
            let removal;
            for (let attempt = 0;; attempt++) {
                try {
                    removal = await findRemoval(name, fetcher, readTypesMetadata);
                    break;
                } catch (error) {
                    if (!isTimeout(error)) {
                        throw error;
                    }
                    if (attempt === 5) {
                        throw new Error(`Timed out checking @types/${name} after 6 attempts`, { cause: error });
                    }
                    const delay = retryDelay(attempt);
                    logPackage(
                        `Retrying @types/${name} in ${delay}ms (retry ${attempt + 1}/5, timeout): ${error}`,
                    );
                    await wait(delay);
                }
            }
            if (removal) {
                removals.push(removal);
            }
        }
    } finally {
        packageProgress = "";
    }
    return removals;
}

/**
 * @param {Removal} removal
 */
function notNeededArgs({ typingsPackageName, asOfVersion, libraryName }) {
    return [
        "run",
        "not-needed",
        typingsPackageName,
        asOfVersion,
        ...(libraryName === typingsPackageName ? [] : [libraryName]),
    ];
}

/**
 * @param {string} repoRoot
 * @param {string} pnpmPath
 * @param {string[]} args
 * @param {boolean} allowFailure
 */
function runPnpm(repoRoot, pnpmPath, args, allowFailure = false) {
    const isJavaScript = /\.[cm]?js$/i.test(pnpmPath);
    console.error(`Running: pnpm ${args.join(" ")}`);
    // `pnpm --silent run` passes npm_config_loglevel=silent to nested pnpm commands, hiding their errors.
    const env = Object.fromEntries(
        Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "npm_config_loglevel"),
    );
    const result = spawnSync(
        isJavaScript ? process.execPath : pnpmPath,
        [...(isJavaScript ? [pnpmPath] : []), ...args],
        { cwd: repoRoot, env, stdio: ["ignore", 2, 2] },
    );
    if (result.error) {
        throw result.error;
    }
    if (result.status === null) {
        throw new Error(`pnpm ${args.join(" ")} terminated with signal ${result.signal}`);
    }
    if (result.status !== 0) {
        const message = `Command failed (${result.status}): pnpm ${args.join(" ")} (${freeSpace(repoRoot)})`;
        if (!allowFailure) {
            throw new Error(message);
        }
        console.error(message);
    }
    return result.status === 0;
}

/** @param {string} path */
function freeSpace(path) {
    try {
        const { bavail, bsize } = statfsSync(path);
        return `${(bavail * bsize / 2 ** 30).toFixed(1)} GiB free`;
    } catch {
        return "free disk space unknown";
    }
}

/**
 * @param {string} repoRoot
 * @param {string} pnpmPath
 * @param {string} reportPath
 * @param {string} diffBase
 */
function runAffectedTests(repoRoot, pnpmPath, reportPath, diffBase) {
    rmSync(reportPath, { force: true });
    const args = ["run", "test-all", "--selection", "affected", "--diffBase", diffBase, "--writeFailures", reportPath];
    const passed = runPnpm(repoRoot, pnpmPath, args, true);
    const command = ["pnpm", ...args].map(arg => /\s/.test(arg) ? JSON.stringify(arg) : arg).join(" ");
    if (!existsSync(reportPath)) {
        if (passed) {
            // dtslint-runner exits 0 without writing its report when no packages are affected.
            console.error("DT tests exited successfully without a failure report; treating as no failures");
            return { passed: true, failures: [], command };
        }
        console.error("DT validation failed before reporting individual package failures");
        return { passed: false, failures: [], command };
    }
    /** @type {unknown} */
    const failures = JSON.parse(readFileSync(reportPath, "utf8"));
    if (
        !Array.isArray(failures)
        || !failures.every(failure =>
            isRecord(failure) && typeof failure.path === "string" && typeof failure.error === "string"
        )
    ) {
        throw new Error("Invalid DT test failure report");
    }
    if (passed && failures.length) {
        console.error("DT tests reported failures despite exiting successfully");
    }
    return { passed: passed && failures.length === 0, failures, command };
}

/**
 * @param {string} repoRoot
 * @param {TestFailure[]} failures
 * @param {Removal} removal
 * @param {typeof fetch} fetcher
 */
async function dependencyPins(repoRoot, failures, removal, fetcher) {
    const typesRoot = resolve(repoRoot, "types");
    const typesName = `@types/${removal.typingsPackageName}`;
    const groups = dependencyGroups;
    const manifests = [...new Set(failures.map(failure => failure.path))].map(path => {
        const file = resolve(typesRoot, path, "package.json");
        const fromTypes = relative(typesRoot, file);
        if (fromTypes === ".." || fromTypes.startsWith(`..${sep}`) || isAbsolute(fromTypes)) {
            throw new Error(`DT test failure path is outside types: ${path}`);
        }
        const metadata = JSON.parse(readFileSync(file, "utf8"));
        if (!isRecord(metadata)) {
            throw new Error(`Invalid package metadata for failing package ${path}`);
        }
        return { file: relative(repoRoot, file), metadata };
    }).filter(({ metadata }) =>
        groups.some(group => isRecord(metadata[group]) && Object.hasOwn(metadata[group], typesName))
    );
    if (!manifests.length) {
        console.error(`No failing packages have a dependency on ${typesName} that can be pinned`);
        return [];
    }
    const typings = await fetchJson(`https://registry.npmjs.org/${encodeURIComponent(typesName)}`, fetcher);
    if (!typings) {
        throw new Error(`Cannot determine published versions to pin ${typesName}`);
    }
    const versions = publishedVersions(typings, typesName).filter(version => lt(version, removal.asOfVersion));
    const tags = typings["dist-tags"];
    /** @type {{ file: string; content: string; pins: Pin[] }[]} */
    const pins = [];
    for (const { file, metadata } of manifests) {
        /** @type {Pin[]} */
        const changes = [];
        for (const group of groups) {
            const dependencies = metadata[group];
            if (!isRecord(dependencies) || !Object.hasOwn(dependencies, typesName)) {
                continue;
            }
            const range = dependencies[typesName];
            if (typeof range !== "string" || !range.trim()) {
                throw new Error(`Invalid ${typesName} dependency in ${file}`);
            }
            const spec = range.trim();
            const tag = isRecord(tags) ? tags[spec] : undefined;
            const version = validRange(spec) !== null
                ? maxSatisfying(versions, spec)
                : typeof tag === "string" && versions.includes(tag)
                ? tag
                : null;
            if (!version) {
                console.error(`No published ${typesName} version satisfies ${JSON.stringify(range)} in ${file}`);
                continue;
            }
            if (version !== range) {
                dependencies[typesName] = version;
                changes.push({ file: file.split(sep).join("/"), group, version });
                console.error(`Pinning ${typesName} to ${version} in ${file} (${group})`);
            }
        }
        if (changes.length) {
            pins.push({ file, content: JSON.stringify(metadata, undefined, 4) + "\n", pins: changes });
        }
    }
    return pins;
}

/**
 * @param {(Removal & { testCommand: string })[]} removals
 * @param {{ sharded?: boolean; incomplete?: boolean }} options
 */
export function pullRequestBody(removals, { sharded = false, incomplete = false } = {}) {
    const lines = [
        "Automated removal of declarations now bundled by their npm packages.",
        "Generated by [.github/workflows/remove-bundled-types.yml](https://github.com/DefinitelyTyped/DefinitelyTyped/blob/master/.github/workflows/remove-bundled-types.yml).",
        "",
        `This run removes **${removals.length}** declaration packages.`,
        "",
        "Each package's latest stable npm release ships resolvable TypeScript types and is newer than every published version of its corresponding `@types` package. This includes implicit declarations found by inspecting the published package's file names.",
        "Popular and Critical packages (more than 200,000 monthly `@types` downloads) are excluded.",
        "",
    ];
    let length = lines.join("\n").length;
    for (const [index, removal] of removals.entries()) {
        const line =
            `- \`@types/${removal.typingsPackageName}\`: [\`${removal.libraryName}@${removal.asOfVersion}\`](https://www.npmjs.com/package/${removal.libraryName}/v/${removal.asOfVersion}); \`pnpm ${
                notNeededArgs(removal).join(" ")
            }\` - passed; \`${removal.testCommand}\` - passed.`;
        // Leave room under GitHub's 65,536-character PR body limit without limiting removals.
        if (length + line.length > 60_000) {
            lines.push(
                `- ${
                    removals.length - index
                } additional removals are included in individual commits. See the workflow logs for all executed commands.`,
            );
            break;
        }
        lines.push(line);
        length += line.length + 1;
    }
    return [
        ...lines,
        "",
        sharded
            ? "Each removal passed DT's affected-package tests on its own commit, including any downstream dependency pins. Removals were validated in parallel shards and were not tested together, so this PR's CI checks the combined change."
            : "Each removal commit passed DT's affected-package tests against its parent, including any downstream dependency pins.",
        ...(incomplete
            ? [
                "",
                "Some validation shards did not finish, so their remaining candidates are not included; a later run will retry them.",
            ]
            : []),
        "",
    ].join("\n");
}

/** @param {string} repoRoot */
function assertCleanWorkingTree(repoRoot) {
    const status = execFileSync("git", ["status", "--porcelain"], { cwd: repoRoot, encoding: "utf8" });
    if (status.trim()) {
        throw new Error("Removing bundled types requires a clean working tree");
    }
}

/**
 * Commits each removal that passes DT's affected-package tests and rolls back the rest.
 * @param {string} repoRoot
 * @param {typeof fetch} fetcher
 * @param {string | undefined} pnpmPath
 * @param {readonly string[] | undefined} packageNames
 * @param {(removals: TestedRemoval[]) => void} onValidated Called after each successful removal.
 */
export async function validateRemovals(
    repoRoot = root,
    fetcher = npmFetch,
    pnpmPath = process.env.npm_execpath,
    packageNames = undefined,
    onValidated = () => {},
) {
    assertCleanWorkingTree(repoRoot);

    // Finish all registry checks before changing the checkout.
    const removals = await findRemovals(repoRoot, fetcher, { packageNames });
    if (!removals.length) {
        console.error("No packages to remove");
        return [];
    }
    if (!pnpmPath) {
        throw new Error("Run this script with pnpm run remove-bundled-types");
    }
    /** @type {TestedRemoval[]} */
    const testedRemovals = [];
    let installFailures = 0;
    /** @param {Removal} removal */
    const install = removal => {
        if (runPnpm(repoRoot, pnpmPath, ["install"], true)) {
            installFailures = 0;
            return true;
        }
        // A removal can make dependents resolve uninstallable npm versions, but repeated failures are environmental.
        if (++installFailures >= 3) {
            throw new Error(`pnpm install failed for ${installFailures} consecutive removals`);
        }
        console.error(`Skipping @types/${removal.typingsPackageName}: pnpm install failed`);
        return false;
    };
    for (const removal of removals) {
        console.error(
            `Removing @types/${removal.typingsPackageName}: ${removal.libraryName}@${removal.asOfVersion} bundles types (${
                freeSpace(repoRoot)
            })`,
        );
        /** @type {import("node:child_process").ExecFileSyncOptions} */
        const options = { cwd: repoRoot, stdio: ["ignore", 2, 2] };
        const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
        const changedFiles = new Set([
            join("types", removal.typingsPackageName),
            "notNeededPackages.json",
            "attw.json",
        ]);
        const reportDirectory = mkdtempSync(join(tmpdir(), "dt-removal-tests-"));
        const reportPath = join(reportDirectory, "failures.json");
        let committed = false;
        let validated = false;
        try {
            runPnpm(repoRoot, pnpmPath, notNeededArgs(removal));
            if (!install(removal)) {
                continue;
            }
            execFileSync("git", ["add", "--", ...changedFiles], options);
            execFileSync("git", ["commit", "-m", commitMessage(removal)], options);
            committed = true;
            let tests = runAffectedTests(repoRoot, pnpmPath, reportPath, base);
            /** @type {Pin[]} */
            let pins = [];
            if (!tests.passed) {
                const pinnedFiles = await dependencyPins(repoRoot, tests.failures, removal, fetcher);
                for (const pinned of pinnedFiles) {
                    changedFiles.add(pinned.file);
                    writeFileSync(join(repoRoot, pinned.file), pinned.content, "utf8");
                }
                if (pinnedFiles.length) {
                    if (!install(removal)) {
                        continue;
                    }
                    execFileSync("git", ["add", "--", ...pinnedFiles.map(pinned => pinned.file)], options);
                    execFileSync("git", ["commit", "--amend", "--no-edit"], options);
                }
                pins = pinnedFiles.flatMap(pinned => pinned.pins);
                tests = runAffectedTests(repoRoot, pnpmPath, reportPath, base);
            }
            if (!tests.passed) {
                console.error(
                    `Skipping @types/${removal.typingsPackageName}: DT tests still fail after dependency pins`,
                );
                continue;
            }
            validated = true;
            testedRemovals.push({ ...removal, testCommand: tests.command, pins });
            onValidated(testedRemovals);
        } finally {
            try {
                if (!validated) {
                    if (committed) {
                        execFileSync("git", ["reset", "--soft", base], options);
                    }
                    execFileSync(
                        "git",
                        ["restore", `--source=${base}`, "--staged", "--worktree", "--", ...changedFiles],
                        options,
                    );
                }
            } finally {
                rmSync(reportDirectory, { recursive: true, force: true, maxRetries: 10 });
            }
        }
    }
    if (!testedRemovals.length) {
        console.error("No removals passed DT validation");
    }
    return testedRemovals;
}

/**
 * @param {string} repoRoot
 * @param {typeof fetch} fetcher
 * @param {string | undefined} pnpmPath
 * @param {readonly string[] | undefined} packageNames
 */
export async function main(
    repoRoot = root,
    fetcher = npmFetch,
    pnpmPath = process.env.npm_execpath,
    packageNames = undefined,
) {
    const removals = await validateRemovals(repoRoot, fetcher, pnpmPath, packageNames);
    return removals.length ? pullRequestBody(removals) : undefined;
}

/** @param {Removal} removal */
function commitMessage({ typingsPackageName, libraryName }) {
    return `Remove @types/${typingsPackageName}; ${libraryName} now bundles types`;
}

/**
 * Recreates removals validated in separate shards as one commit per removal, without retesting.
 * Regenerating each removal with not-needed avoids conflicts in notNeededPackages.json and attw.json.
 * @param {string} repoRoot
 * @param {string | undefined} pnpmPath
 * @param {TestedRemoval[]} removals
 */
export function applyRemovals(repoRoot, pnpmPath, removals) {
    assertCleanWorkingTree(repoRoot);
    if (!removals.length) {
        console.error("No validated removals to apply");
        return;
    }
    if (!pnpmPath) {
        throw new Error("Run this script with pnpm run remove-bundled-types");
    }
    /** @type {import("node:child_process").ExecFileSyncOptions} */
    const options = { cwd: repoRoot, stdio: ["ignore", 2, 2] };
    for (const removal of removals) {
        console.error(`Applying validated removal of @types/${removal.typingsPackageName}`);
        runPnpm(repoRoot, pnpmPath, notNeededArgs(removal));
        const changedFiles = [join("types", removal.typingsPackageName), "notNeededPackages.json", "attw.json"];
        const typesName = `@types/${removal.typingsPackageName}`;
        for (const pin of removal.pins) {
            const file = join(...pin.file.split("/"));
            if (!existsSync(join(repoRoot, file))) {
                console.error(`Skipping ${typesName} pin in ${pin.file}: the package was removed`);
                continue;
            }
            const metadata = JSON.parse(readFileSync(join(repoRoot, file), "utf8"));
            const dependencies = isRecord(metadata) ? metadata[pin.group] : undefined;
            if (!isRecord(dependencies) || !Object.hasOwn(dependencies, typesName)) {
                throw new Error(`Cannot pin ${typesName}: ${pin.file} has no ${pin.group} entry for it`);
            }
            dependencies[typesName] = pin.version;
            writeFileSync(join(repoRoot, file), JSON.stringify(metadata, undefined, 4) + "\n", "utf8");
            console.error(`Pinning ${typesName} to ${pin.version} in ${pin.file} (${pin.group})`);
            changedFiles.push(file);
        }
        execFileSync("git", ["add", "--", ...changedFiles], options);
        execFileSync("git", ["commit", "-m", commitMessage(removal)], options);
    }
}

/**
 * @param {string} directory
 * @param {string} commit
 * @param {boolean} allowPartial
 */
function readCandidates(directory, commit, allowPartial = false) {
    const files = readdirSync(directory, { withFileTypes: true })
        .filter(entry => entry.isFile() && entry.name.endsWith(".json"));
    const indices = new Set();
    /** @type {Set<string>} */
    const packages = new Set();
    let shardCount;
    for (const file of files) {
        const scan = JSON.parse(readFileSync(join(directory, file.name), "utf8"));
        if (
            !isRecord(scan) || scan.commit !== commit
            || typeof scan.shardCount !== "number" || !Number.isSafeInteger(scan.shardCount) || scan.shardCount < 1
            || typeof scan.shardIndex !== "number" || !Number.isSafeInteger(scan.shardIndex)
            || scan.shardIndex < 0 || scan.shardIndex >= scan.shardCount
            || !Array.isArray(scan.packages)
            || !scan.packages.every(name => typeof name === "string" && /^[a-z0-9][a-z0-9._-]*$/.test(name))
        ) {
            throw new Error(`Invalid scan result or mismatched checkout: ${file.name}`);
        }
        shardCount ??= scan.shardCount;
        if (scan.shardCount !== shardCount || indices.has(scan.shardIndex)) {
            throw new Error(`Inconsistent or duplicate scan shard: ${file.name}`);
        }
        indices.add(scan.shardIndex);
        for (const name of scan.packages) {
            if (packages.has(name)) {
                throw new Error(`Duplicate package in scan results: ${name}`);
            }
            packages.add(name);
        }
    }
    if (shardCount === undefined || (!allowPartial && indices.size !== shardCount)) {
        throw new Error("Missing scan shard results");
    }
    return [...packages].sort();
}

/**
 * @param {unknown} value
 * @returns {value is TestedRemoval}
 */
function isTestedRemoval(value) {
    return isRecord(value)
        && typeof value.typingsPackageName === "string" && /^[a-z0-9][a-z0-9._-]*$/.test(value.typingsPackageName)
        && value.libraryName === libraryNameFor(value.typingsPackageName)
        && typeof value.asOfVersion === "string" && valid(value.asOfVersion) !== null
        && typeof value.testCommand === "string"
        && Array.isArray(value.pins)
        && value.pins.every(pin =>
            isRecord(pin)
            && typeof pin.file === "string" && /^types\/(?:[a-z0-9][a-z0-9._-]*\/)+package\.json$/.test(pin.file)
            && typeof pin.group === "string" && dependencyGroups.includes(pin.group)
            && typeof pin.version === "string" && valid(pin.version) !== null
        );
}

/**
 * @param {string} directory
 * @param {string} commit
 * @param {boolean} allowPartial
 */
function readValidated(directory, commit, allowPartial = false) {
    const files = readdirSync(directory, { withFileTypes: true })
        .filter(entry => entry.isFile() && entry.name.endsWith(".json"));
    const indices = new Set();
    /** @type {Map<string, TestedRemoval>} */
    const removals = new Map();
    let shardCount;
    let incomplete = false;
    for (const file of files) {
        const result = JSON.parse(readFileSync(join(directory, file.name), "utf8"));
        if (
            !isRecord(result) || result.commit !== commit
            || typeof result.shardCount !== "number" || !Number.isSafeInteger(result.shardCount)
            || result.shardCount < 1
            || typeof result.shardIndex !== "number" || !Number.isSafeInteger(result.shardIndex)
            || result.shardIndex < 0 || result.shardIndex >= result.shardCount
            || typeof result.complete !== "boolean"
            || !Array.isArray(result.removals) || !result.removals.every(isTestedRemoval)
        ) {
            throw new Error(`Invalid validation result or mismatched checkout: ${file.name}`);
        }
        shardCount ??= result.shardCount;
        if (result.shardCount !== shardCount || indices.has(result.shardIndex)) {
            throw new Error(`Inconsistent or duplicate validation shard: ${file.name}`);
        }
        indices.add(result.shardIndex);
        if (!result.complete) {
            console.error(
                `Validation shard ${
                    result.shardIndex + 1
                }/${shardCount} did not finish; using its ${result.removals.length} validated removals`,
            );
            incomplete = true;
        }
        for (const removal of result.removals) {
            if (removals.has(removal.typingsPackageName)) {
                throw new Error(`Duplicate package in validation results: ${removal.typingsPackageName}`);
            }
            removals.set(removal.typingsPackageName, removal);
        }
    }
    if (shardCount === undefined) {
        throw new Error("Missing validation shard results");
    }
    if (indices.size !== shardCount) {
        console.error(`Missing results from ${shardCount - indices.size} of ${shardCount} validation shards`);
        incomplete = true;
    }
    if (incomplete && !allowPartial) {
        throw new Error("Missing or incomplete validation shard results");
    }
    return {
        removals: [...removals.values()].sort((a, b) =>
            a.typingsPackageName < b.typingsPackageName ? -1 : a.typingsPackageName > b.typingsPackageName ? 1 : 0
        ),
        incomplete,
    };
}

/**
 * @param {string | undefined} index
 * @param {string | undefined} count
 */
function parseShard(index, count) {
    const shardIndex = Number(index ?? 0);
    const shardCount = Number(count ?? 1);
    if (
        !Number.isSafeInteger(shardCount) || shardCount < 1
        || !Number.isSafeInteger(shardIndex) || shardIndex < 0 || shardIndex >= shardCount
    ) {
        throw new Error("Expected 0 <= shardIndex < shardCount with a positive integer shardCount");
    }
    return { shardIndex, shardCount };
}

/**
 * @param {string[]} args
 * @param {string} repoRoot
 * @param {typeof fetch} fetcher
 * @param {string | undefined} pnpmPath
 */
export async function runCli(
    args = process.argv.slice(2),
    repoRoot = root,
    fetcher = npmFetch,
    pnpmPath = process.env.npm_execpath,
) {
    const { values } = parseArgs({
        args,
        options: {
            scan: { type: "boolean" },
            "shard-index": { type: "string" },
            "shard-count": { type: "string" },
            candidates: { type: "string" },
            results: { type: "string" },
            apply: { type: "string" },
            "allow-partial": { type: "boolean" },
            cache: { type: "string" },
        },
    });
    if (values.candidates !== undefined && !values.candidates.trim()) {
        throw new Error("--candidates requires a non-empty directory path");
    }
    if (values.apply !== undefined && !values.apply.trim()) {
        throw new Error("--apply requires a non-empty directory path");
    }
    if (values.results !== undefined && !values.results.trim()) {
        throw new Error("--results requires a non-empty file path");
    }
    if ([values.scan, values.candidates !== undefined, values.apply !== undefined].filter(Boolean).length > 1) {
        throw new Error("--scan, --candidates and --apply cannot be combined");
    }
    if (values["allow-partial"] && values.candidates === undefined && values.apply === undefined) {
        throw new Error("--allow-partial requires --candidates or --apply");
    }
    if (values.results !== undefined && values.candidates === undefined) {
        throw new Error("--results requires --candidates");
    }
    if (values.cache !== undefined && !values.scan) {
        throw new Error("--cache requires --scan");
    }
    if (
        !values.scan && values.results === undefined
        && (values["shard-index"] !== undefined || values["shard-count"] !== undefined)
    ) {
        throw new Error("Shard options require --scan or --results");
    }
    if (values.scan || values.candidates !== undefined || values.apply !== undefined) {
        const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
        if (values.scan) {
            const shardIndex = Number(values["shard-index"] ?? 0);
            const shardCount = Number(values["shard-count"] ?? 1);
            const readTypesMetadata = values.cache === undefined ? undefined : createCachedTypesMetadata(values.cache);
            const removals = await findRemovals(repoRoot, fetcher, { shardIndex, shardCount, readTypesMetadata });
            return JSON.stringify({
                commit,
                shardIndex,
                shardCount,
                packages: removals.map(removal => removal.typingsPackageName),
            });
        }
        if (values.apply !== undefined) {
            const { removals, incomplete } = readValidated(values.apply, commit, values["allow-partial"]);
            applyRemovals(repoRoot, pnpmPath, removals);
            return removals.length ? pullRequestBody(removals, { sharded: true, incomplete }) : undefined;
        }
        if (values.candidates !== undefined) {
            const candidates = readCandidates(values.candidates, commit, values["allow-partial"]);
            if (values.results === undefined) {
                return main(repoRoot, fetcher, pnpmPath, candidates);
            }
            const results = values.results;
            const { shardIndex, shardCount } = parseShard(values["shard-index"], values["shard-count"]);
            const shardCandidates = candidates.filter((_, index) => index % shardCount === shardIndex);
            // Rewrite the results after every validated removal so a failed shard still contributes its progress.
            /**
             * @param {TestedRemoval[]} removals
             * @param {boolean} complete
             */
            const write = (removals, complete) => {
                writeFileSync(
                    `${results}.tmp`,
                    JSON.stringify({ commit, shardIndex, shardCount, complete, removals }, undefined, 4) + "\n",
                );
                renameSync(`${results}.tmp`, results);
            };
            write([], false);
            console.error(
                `Validating ${shardCandidates.length} of ${candidates.length} candidates (shard ${
                    shardIndex + 1
                }/${shardCount})`,
            );
            const removals = await validateRemovals(
                repoRoot,
                fetcher,
                pnpmPath,
                shardCandidates,
                validated => write(validated, false),
            );
            write(removals, true);
            return undefined;
        }
    }
    return main(repoRoot, fetcher, pnpmPath);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    runCli().then(body => {
        if (body) {
            console.log(body);
        }
    }).catch(error => {
        console.error(error);
        process.exitCode = 1;
    });
}
