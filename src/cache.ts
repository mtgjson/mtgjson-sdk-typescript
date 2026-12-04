import {
	createWriteStream,
	existsSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { mkdir, readFile, rename, rm, unlink } from "node:fs/promises";
import { get as httpsGet } from "node:https";
import { join } from "node:path";
import { createGunzip } from "node:zlib";
import {
	CDN_BASE,
	defaultCacheDir,
	JSON_FILES,
	META_URL,
	PARQUET_FILES,
} from "./config.js";

export type ProgressCallback = (
	filename: string,
	bytesDownloaded: number,
	totalBytes: number | null,
) => void;

/**
 * Per-file version manifest kept in the cache directory. Maps each cached
 * CDN filename to the MTGJSON version it was downloaded at.
 */
const VERSIONS_FILE = "versions.json";

/**
 * Downloads and caches MTGJSON data files from the CDN.
 *
 * Checks Meta.json for version changes and re-downloads each file whose
 * recorded version no longer matches the CDN.
 */
export class CacheManager {
	readonly cacheDir: string;
	readonly offline: boolean;
	readonly timeout: number;
	private _remoteVersion: string | null = null;
	private _onProgress: ProgressCallback | null;
	private _inFlight = new Map<string, Promise<string>>();

	constructor(options?: {
		cacheDir?: string;
		offline?: boolean;
		timeout?: number;
		onProgress?: ProgressCallback;
	}) {
		this.cacheDir = options?.cacheDir ?? defaultCacheDir();
		this.offline = options?.offline ?? false;
		this.timeout = options?.timeout ?? 120_000;
		this._onProgress = options?.onProgress ?? null;
	}

	async init(): Promise<void> {
		await mkdir(this.cacheDir, { recursive: true });
	}

	close(): void {
		// No persistent HTTP client to close in Node
	}

	/**
	 * Read the per-file version manifest. A missing or unreadable manifest
	 * yields an empty map, so every file is treated as unversioned.
	 *
	 * The manifest is read and written synchronously so that concurrent
	 * downloads cannot interleave a read-modify-write and drop an entry.
	 */
	private _loadVersions(): Record<string, string> {
		try {
			const data: unknown = JSON.parse(
				readFileSync(join(this.cacheDir, VERSIONS_FILE), "utf-8"),
			);
			if (data && typeof data === "object" && !Array.isArray(data)) {
				return data as Record<string, string>;
			}
		} catch {
			// missing or corrupt manifest
		}
		return {};
	}

	/**
	 * Record the version a file was downloaded at. The manifest is re-read
	 * first so entries written by other processes are preserved, and
	 * replaced atomically.
	 */
	private _saveFileVersion(filename: string, version: string): void {
		const path = join(this.cacheDir, VERSIONS_FILE);
		const tmp = `${path}.tmp`;
		const versions = this._loadVersions();
		versions[filename] = version;
		try {
			writeFileSync(tmp, JSON.stringify(versions, null, 2), "utf-8");
			renameSync(tmp, path);
		} catch {
			rmSync(tmp, { force: true });
		}
	}

	/**
	 * Fetch the current MTGJSON version from Meta.json on the CDN. The result
	 * is cached until {@link resetRemoteVersion} is called. Returns null if
	 * offline or the CDN is unreachable.
	 */
	async remoteVersion(): Promise<string | null> {
		if (this._remoteVersion) return this._remoteVersion;
		if (this.offline) return null;
		try {
			const resp = await fetch(META_URL, {
				signal: AbortSignal.timeout(this.timeout),
			});
			if (!resp.ok) return null;
			const data = (await resp.json()) as Record<
				string,
				Record<string, string>
			>;
			this._remoteVersion = data?.data?.version ?? data?.meta?.version ?? null;
			return this._remoteVersion;
		} catch {
			return null;
		}
	}

	/** Forget the cached CDN version so the next check re-fetches it. */
	resetRemoteVersion(): void {
		this._remoteVersion = null;
	}

	/**
	 * Whether any cached data file is out of date compared to the CDN.
	 *
	 * Files that are not cached are ignored (they are downloaded on demand),
	 * so an empty cache is never stale. Returns false if the CDN version
	 * cannot be determined.
	 */
	async isStale(): Promise<boolean> {
		const remote = await this.remoteVersion();
		// If we can't reach remote (offline), not stale
		if (remote === null) return false;
		const versions = this._loadVersions();
		return [...Object.values(PARQUET_FILES), ...Object.values(JSON_FILES)].some(
			(filename) =>
				versions[filename] !== remote &&
				existsSync(join(this.cacheDir, filename)),
		);
	}

	private async _downloadFile(filename: string, dest: string): Promise<void> {
		const url = `${CDN_BASE}/${filename}`;
		const dir = join(dest, "..");
		await mkdir(dir, { recursive: true });
		const tmpDest = `${dest}.tmp`;

		try {
			await new Promise<void>((resolve, reject) => {
				httpsGet(url, { timeout: this.timeout }, (res) => {
					// Follow redirects
					if (
						res.statusCode &&
						res.statusCode >= 300 &&
						res.statusCode < 400 &&
						res.headers.location
					) {
						httpsGet(
							res.headers.location,
							{ timeout: this.timeout },
							(res2) => {
								this._handleDownloadResponse(
									res2,
									tmpDest,
									filename,
									resolve,
									reject,
								);
							},
						).on("error", reject);
						return;
					}
					this._handleDownloadResponse(res, tmpDest, filename, resolve, reject);
				}).on("error", reject);
			});
			await rename(tmpDest, dest);
		} catch (err) {
			try {
				await unlink(tmpDest);
			} catch {
				// ignore cleanup errors
			}
			throw err;
		}
	}

	private _handleDownloadResponse(
		res: import("node:http").IncomingMessage,
		tmpDest: string,
		filename: string,
		resolve: () => void,
		reject: (err: Error) => void,
	): void {
		if (res.statusCode && res.statusCode >= 400) {
			reject(new Error(`HTTP ${res.statusCode} downloading ${filename}`));
			res.resume();
			return;
		}
		const total = res.headers["content-length"]
			? Number.parseInt(res.headers["content-length"], 10)
			: null;
		let downloaded = 0;
		const ws = createWriteStream(tmpDest);

		res.on("data", (chunk: Buffer) => {
			downloaded += chunk.length;
			if (this._onProgress) {
				this._onProgress(filename, downloaded, total);
			}
		});

		res.pipe(ws);
		ws.on("finish", resolve);
		ws.on("error", reject);
		res.on("error", reject);
	}

	/**
	 * Return the local path of a CDN file, downloading it when it is missing
	 * or when its recorded version differs from the CDN's. Staleness is
	 * tracked per file, so refreshing one file never marks the others as
	 * current.
	 */
	private async _ensure(kind: string, filename: string): Promise<string> {
		const localPath = join(this.cacheDir, filename);

		if (this.offline) {
			if (existsSync(localPath)) return localPath;
			throw new Error(
				`${kind} file ${filename} not cached and offline mode is enabled`,
			);
		}

		// The version is captured before downloading: if the CDN publishes a
		// new build mid-download the file is recorded at the older version and
		// simply re-fetched on the next check, never mislabelled as newer.
		const remote = await this.remoteVersion();
		const stale = remote !== null && this._loadVersions()[filename] !== remote;
		if (existsSync(localPath) && !stale) return localPath;

		// Deduplicate: share a download already in flight for this file.
		const existing = this._inFlight.get(filename);
		if (existing) return existing;

		const promise = (async () => {
			await this._downloadFile(filename, localPath);
			if (remote) this._saveFileVersion(filename, remote);
			return localPath;
		})();
		this._inFlight.set(filename, promise);
		try {
			return await promise;
		} finally {
			this._inFlight.delete(filename);
		}
	}

	async ensureParquet(viewName: string): Promise<string> {
		const filename = PARQUET_FILES[viewName];
		if (!filename) throw new Error(`Unknown parquet view: ${viewName}`);
		return this._ensure("Parquet", filename);
	}

	async ensureJson(name: string): Promise<string> {
		const filename = JSON_FILES[name];
		if (!filename) throw new Error(`Unknown JSON file: ${name}`);
		return this._ensure("JSON", filename);
	}

	async loadJson(name: string): Promise<Record<string, unknown>> {
		const path = await this.ensureJson(name);
		try {
			if (path.endsWith(".gz")) {
				const compressed = await readFile(path);
				const decompressed = await new Promise<Buffer>((resolve, reject) => {
					const gunzip = createGunzip();
					const chunks: Buffer[] = [];
					gunzip.on("data", (chunk: Buffer) => chunks.push(chunk));
					gunzip.on("end", () => resolve(Buffer.concat(chunks)));
					gunzip.on("error", reject);
					gunzip.end(compressed);
				});
				return JSON.parse(decompressed.toString("utf-8"));
			}
			const text = await readFile(path, "utf-8");
			return JSON.parse(text);
		} catch (err) {
			try {
				await unlink(path);
			} catch {
				// ignore
			}
			throw new Error(
				`Cache file '${path}' was corrupt and has been removed. Retry to re-download. Original error: ${err}`,
			);
		}
	}

	async clear(): Promise<void> {
		try {
			await rm(this.cacheDir, { recursive: true, force: true });
		} catch {
			// ignore
		}
		await mkdir(this.cacheDir, { recursive: true });
	}
}
