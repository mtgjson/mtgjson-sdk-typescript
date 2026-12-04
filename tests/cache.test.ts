import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CacheManager } from "../src/cache.js";
import { PARQUET_FILES } from "../src/config.js";

const VIEWS = ["cards", "card_identifiers", "sets"];

/**
 * In-process CDN: answers the Meta.json fetch and stamps every downloaded
 * file with the version that was current when it was served.
 */
class FakeCDN {
	version: string;
	hits = new Map<string, number>();
	fail = new Set<string>();

	constructor(version: string) {
		this.version = version;
		vi.stubGlobal("fetch", async () => {
			this.hit("Meta.json");
			return new Response(JSON.stringify({ data: { version: this.version } }));
		});
	}

	hit(path: string): void {
		this.hits.set(path, (this.hits.get(path) ?? 0) + 1);
	}

	count(view: string): number {
		return this.hits.get(PARQUET_FILES[view]) ?? 0;
	}

	async cache(
		cacheDir: string,
		options?: { offline?: boolean },
	): Promise<CacheManager> {
		const cache = new CacheManager({ cacheDir, ...options });
		await cache.init();
		// Replace the HTTPS download with one served by this fake.
		(
			cache as unknown as {
				_downloadFile: (filename: string, dest: string) => Promise<void>;
			}
		)._downloadFile = async (filename, dest) => {
			this.hit(filename);
			await new Promise((resolve) => setTimeout(resolve, 1));
			if (this.fail.has(filename)) {
				throw new Error(`HTTP 500 downloading ${filename}`);
			}
			await mkdir(dirname(dest), { recursive: true });
			await writeFile(dest, `${filename}@${this.version}`, "utf-8");
		};
		return cache;
	}
}

function content(cache: CacheManager, view: string): Promise<string> {
	return readFile(join(cache.cacheDir, PARQUET_FILES[view]), "utf-8");
}

function expected(view: string, version: string): string {
	return `${PARQUET_FILES[view]}@${version}`;
}

async function ensureAll(cache: CacheManager, views = VIEWS): Promise<void> {
	for (const view of views) await cache.ensureParquet(view);
}

describe("CacheManager per-file versioning", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "mtgjson-cache-test-"));
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		rmSync(dir, { recursive: true, force: true });
	});

	it("re-downloads every file of a stale cache, not just the first", async () => {
		const cdn = new FakeCDN("5.2.0+20260101");
		await ensureAll(await cdn.cache(dir));

		cdn.version = "5.2.0+20260102";
		const cache = await cdn.cache(dir); // new process: no cached remote version
		expect(await cache.isStale()).toBe(true);
		await ensureAll(cache);

		for (const view of VIEWS) {
			expect(await content(cache, view)).toBe(expected(view, "5.2.0+20260102"));
			expect(cdn.count(view)).toBe(2);
		}
		expect(await cache.isStale()).toBe(false);
	});

	it("re-checks each file after the remote version is reset", async () => {
		const cdn = new FakeCDN("v1");
		const cache = await cdn.cache(dir);
		await ensureAll(cache);

		cdn.version = "v2";
		expect(await cache.isStale()).toBe(false); // still comparing against "v1"
		cache.resetRemoteVersion();
		expect(await cache.isStale()).toBe(true);

		// Refreshing one file must leave the others stale.
		await cache.ensureParquet("cards");
		expect(await cache.isStale()).toBe(true);
		expect(await content(cache, "cards")).toBe(expected("cards", "v2"));
		expect(await content(cache, "sets")).toBe(expected("sets", "v1"));

		await ensureAll(cache);
		await ensureAll(cache); // already current: no extra downloads
		for (const view of VIEWS) {
			expect(await content(cache, view)).toBe(expected(view, "v2"));
			expect(cdn.count(view)).toBe(2);
		}
		expect(await cache.isStale()).toBe(false);
	});

	it("does not trust a legacy version.txt", async () => {
		const cdn = new FakeCDN("v2");
		await mkdir(join(dir, "parquet"), { recursive: true });
		for (const view of VIEWS) {
			await writeFile(join(dir, PARQUET_FILES[view]), expected(view, "v1"));
		}
		await writeFile(join(dir, "version.txt"), "v2");

		const cache = await cdn.cache(dir);
		await ensureAll(cache);
		for (const view of VIEWS) {
			expect(await content(cache, view)).toBe(expected(view, "v2"));
		}
		// Left untouched for older SDKs sharing the directory.
		expect(await readFile(join(dir, "version.txt"), "utf-8")).toBe("v2");
	});

	it("treats an empty cache as not stale", async () => {
		const cache = await new FakeCDN("v1").cache(dir);
		expect(await cache.isStale()).toBe(false);
	});

	it("treats a corrupt manifest as empty", async () => {
		const cdn = new FakeCDN("v1");
		const cache = await cdn.cache(dir);
		await cache.ensureParquet("cards");
		await writeFile(join(dir, "versions.json"), "{not json");

		expect(await cache.isStale()).toBe(true);
		await cache.ensureParquet("cards");
		expect(cdn.count("cards")).toBe(2);
		expect(await cache.isStale()).toBe(false);
	});

	it("keeps a file stale when its refresh fails", async () => {
		const cdn = new FakeCDN("v1");
		const cache = await cdn.cache(dir);
		await cache.ensureParquet("cards");

		cdn.version = "v2";
		cache.resetRemoteVersion();
		cdn.fail.add(PARQUET_FILES.cards);

		await expect(cache.ensureParquet("cards")).rejects.toThrow("HTTP 500");
		expect(await cache.isStale()).toBe(true);
		expect(await content(cache, "cards")).toBe(expected("cards", "v1"));
	});

	it("uses cached files offline without contacting the CDN", async () => {
		const cdn = new FakeCDN("v1");
		await (await cdn.cache(dir)).ensureParquet("cards");
		cdn.version = "v2";

		const cache = await cdn.cache(dir, { offline: true });
		await cache.ensureParquet("cards");
		expect(await content(cache, "cards")).toBe(expected("cards", "v1"));
		await expect(cache.ensureParquet("sets")).rejects.toThrow("offline");
		expect(await cache.isStale()).toBe(false);
		expect(cdn.hits.get("Meta.json")).toBe(1); // none while offline
	});

	it("downloads each file once under concurrent requests", async () => {
		const cdn = new FakeCDN("v1");
		const cache = await cdn.cache(dir);

		const requests = Array.from({ length: 8 }, () => VIEWS).flat();
		await Promise.all(requests.map((view) => cache.ensureParquet(view)));

		for (const view of VIEWS) {
			expect(await content(cache, view)).toBe(expected(view, "v1"));
			expect(cdn.count(view)).toBe(1);
		}
		// Every concurrent download recorded its version in the manifest.
		expect(await cache.isStale()).toBe(false);
		expect(existsSync(join(dir, "versions.json.tmp"))).toBe(false);
	});
});
