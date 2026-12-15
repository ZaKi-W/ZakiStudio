import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildMatteCacheKey } from "./cacheKey";
import {
	isPathInsideMatteCache,
	MATTE_CACHE_DIR_NAME,
	MATTE_FILE_EXTENSION,
	MATTE_PARTIAL_SUFFIX,
	matteCacheDir,
	matteFilePath,
	mattePartialPath,
	mattePathMatchesKey,
} from "./paths";

const USER_DATA = path.join(
	path.sep === "\\" ? "C:\\Users\\test\\AppData" : "/Users/test/Library",
	"ZakiStudio",
);
const KEY = buildMatteCacheKey({
	fingerprint: { sizeBytes: 1, headSampleBase64: "aA==", tailSampleBase64: "bA==" },
	engine: "apple-vision",
	engineVersion: "v1",
});

describe("matte paths", () => {
	it("puts the cache under userData, never next to the recording", () => {
		// Derived data belongs with the other caches; the recording folder is the
		// user's, may be read-only, and is what the non-destructive promise says we
		// never write to.
		expect(matteCacheDir(USER_DATA)).toBe(path.join(USER_DATA, MATTE_CACHE_DIR_NAME));
	});

	it("derives a file path from the key", () => {
		expect(matteFilePath(USER_DATA, KEY)).toBe(
			path.join(USER_DATA, MATTE_CACHE_DIR_NAME, `${KEY}${MATTE_FILE_EXTENSION}`),
		);
	});

	it("writes to a .partial sibling and renames on success", () => {
		// An interrupted run must never leave a truncated file that a later cache hit
		// would happily composite.
		expect(mattePartialPath(USER_DATA, KEY)).toBe(
			`${matteFilePath(USER_DATA, KEY)}${MATTE_PARTIAL_SUFFIX}`,
		);
		expect(mattePartialPath(USER_DATA, KEY)).not.toBe(matteFilePath(USER_DATA, KEY));
	});

	it("refuses a key it could not have produced", () => {
		for (const bad of ["../../etc/passwd", "abc", "", "A".repeat(64)]) {
			expect(() => matteFilePath(USER_DATA, bad)).toThrow();
		}
	});
});

describe("mattePathMatchesKey", () => {
	it("accepts the path it would derive itself", () => {
		expect(mattePathMatchesKey(USER_DATA, matteFilePath(USER_DATA, KEY), KEY)).toBe(true);
	});

	it("accepts an equivalent path spelled differently", () => {
		const derived = matteFilePath(USER_DATA, KEY);
		expect(mattePathMatchesKey(USER_DATA, path.resolve(derived), KEY)).toBe(true);
	});

	it("rejects a path pointing somewhere else", () => {
		// `mattePath` is persisted in an untrusted document; the service re-derives
		// from `matteKey` and only ever opens what this accepts.
		expect(mattePathMatchesKey(USER_DATA, "/tmp/evil.mp4", KEY)).toBe(false);
		expect(mattePathMatchesKey(USER_DATA, matteFilePath(USER_DATA, KEY) + ".bak", KEY)).toBe(false);
	});

	it("rejects a path that climbs out and back in", () => {
		const derived = matteFilePath(USER_DATA, KEY);
		const climbed = path.join(
			USER_DATA,
			"..",
			path.basename(USER_DATA),
			"matte-cache",
			`${KEY}.mp4`,
		);
		// Same file after normalisation, so it must still match — normalisation is the
		// point, not a rejection of the spelling.
		expect(mattePathMatchesKey(USER_DATA, climbed, KEY)).toBe(
			path.resolve(climbed) === path.resolve(derived),
		);
	});

	it("rejects non-string and empty candidates", () => {
		for (const value of [null, undefined, 42, {}, ""]) {
			expect(mattePathMatchesKey(USER_DATA, value, KEY)).toBe(false);
		}
	});

	it("rejects an invalid key even when the path looks plausible", () => {
		expect(mattePathMatchesKey(USER_DATA, "/tmp/x.mp4", "../../etc/passwd")).toBe(false);
	});
});

describe("isPathInsideMatteCache", () => {
	it("accepts a file inside the cache directory", () => {
		expect(isPathInsideMatteCache(USER_DATA, matteFilePath(USER_DATA, KEY))).toBe(true);
		expect(isPathInsideMatteCache(USER_DATA, mattePartialPath(USER_DATA, KEY))).toBe(true);
	});

	it("rejects the cache directory itself", () => {
		// A directory is not a matte; nothing should read or delete it as one.
		expect(isPathInsideMatteCache(USER_DATA, matteCacheDir(USER_DATA))).toBe(false);
	});

	it("rejects anything outside the cache directory", () => {
		for (const candidate of [
			path.join(USER_DATA, "projects", "p1.openscreen"),
			path.join(USER_DATA, "recordings", "cam.mp4"),
			path.join(USER_DATA, "matte-cache-evil", "x.mp4"),
			path.join(USER_DATA, "..", "elsewhere", "x.mp4"),
			path.sep === "\\" ? "D:\\other\\x.mp4" : "/etc/passwd",
		]) {
			expect(isPathInsideMatteCache(USER_DATA, candidate)).toBe(false);
		}
	});

	it("rejects a sibling directory that merely shares the cache prefix", () => {
		// A naive `startsWith` on the root would accept this.
		const sibling = path.join(USER_DATA, `${MATTE_CACHE_DIR_NAME}-evil`, `${KEY}.mp4`);
		expect(isPathInsideMatteCache(USER_DATA, sibling)).toBe(false);
	});
});
