import { describe, expect, it } from "vitest";
import { isMatteEngineId, MATTE_ENGINES } from "../../src/lib/ai-edition/portrait/config";
import type { MediaFingerprint } from "../media/mediaLinksRegistry";
import { buildMatteCacheKey, isMatteCacheKey } from "./cacheKey";
import { MATTE_FORMAT_VERSION } from "./spec";

const fingerprint = (overrides: Partial<MediaFingerprint> = {}): MediaFingerprint => ({
	sizeBytes: 1024,
	headSampleBase64: "aGVhZA==",
	tailSampleBase64: "dGFpbA==",
	...overrides,
});

const input = (overrides: Partial<Parameters<typeof buildMatteCacheKey>[0]> = {}) => ({
	fingerprint: fingerprint(),
	engine: "apple-vision" as const,
	engineVersion: "vision-person-segmentation/accurate/1",
	...overrides,
});

describe("buildMatteCacheKey", () => {
	it("is deterministic for identical input", () => {
		expect(buildMatteCacheKey(input())).toBe(buildMatteCacheKey(input()));
	});

	it("produces a value its own validator accepts", () => {
		expect(isMatteCacheKey(buildMatteCacheKey(input()))).toBe(true);
	});

	it("changes when the camera CONTENT changes", () => {
		// The whole point of keying on content: a re-recorded camera must never be
		// served the previous take's matte.
		const base = buildMatteCacheKey(input());
		expect(buildMatteCacheKey(input({ fingerprint: fingerprint({ sizeBytes: 2048 }) }))).not.toBe(
			base,
		);
		expect(
			buildMatteCacheKey(input({ fingerprint: fingerprint({ headSampleBase64: "b3RoZXI=" }) })),
		).not.toBe(base);
		expect(
			buildMatteCacheKey(input({ fingerprint: fingerprint({ tailSampleBase64: "b3RoZXI=" }) })),
		).not.toBe(base);
	});

	it("changes when the engine or its version changes", () => {
		// Shipping a new model must invalidate every matte in the field rather than
		// compositing a file that no longer means what the shader assumes.
		const base = buildMatteCacheKey(input());
		expect(buildMatteCacheKey(input({ engine: "onnx-rvm" }))).not.toBe(base);
		expect(
			buildMatteCacheKey(input({ engineVersion: "vision-person-segmentation/accurate/2" })),
		).not.toBe(base);
	});

	it("changes when the resolution or the output contract changes", () => {
		const base = buildMatteCacheKey(input());
		expect(buildMatteCacheKey(input({ longEdgePx: 720 }))).not.toBe(base);
		expect(buildMatteCacheKey(input({ formatVersion: MATTE_FORMAT_VERSION + 1 }))).not.toBe(base);
	});

	it("is insensitive to the key order of the input object", () => {
		// A serialiser that walked the object's own key order would make the key
		// depend on how the caller happened to build the object.
		const a = buildMatteCacheKey({
			fingerprint: fingerprint(),
			engine: "apple-vision",
			engineVersion: "v1",
		});
		const b = buildMatteCacheKey({
			engineVersion: "v1",
			engine: "apple-vision",
			fingerprint: fingerprint(),
		});
		expect(a).toBe(b);
	});

	it("cannot be re-partitioned by a value containing the field separator", () => {
		// Fields are joined with "\n", which is outside the base64 alphabet, so no
		// combination of values can be re-read as a different set of fields.
		const a = buildMatteCacheKey(input({ engineVersion: "x" }));
		const b = buildMatteCacheKey(
			input({
				engineVersion: "x\nsizeBytes=999",
				fingerprint: fingerprint({ sizeBytes: 1 }),
			}),
		);
		expect(a).not.toBe(b);
	});
});

describe("isMatteCacheKey", () => {
	it("accepts exactly what buildMatteCacheKey produces", () => {
		expect(isMatteCacheKey(buildMatteCacheKey(input()))).toBe(true);
	});

	it("rejects anything that could escape the cache directory", () => {
		// `matteKey` is read back out of an untrusted document; everything that turns
		// a key into a path validates it first.
		for (const value of [
			"",
			"../../etc/passwd",
			"abc",
			"ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789",
			"z".repeat(64),
			"0123456789abcdef",
			`${"0".repeat(63)}/`,
			`${"0".repeat(63)}.`,
			null,
			undefined,
			42,
			{},
		]) {
			expect(isMatteCacheKey(value)).toBe(false);
		}
	});

	it("rejects a 64-char hex string with an embedded separator", () => {
		expect(isMatteCacheKey(`${"0".repeat(31)}/${"0".repeat(32)}`)).toBe(false);
		expect(isMatteCacheKey(`${"0".repeat(31)}\\${"0".repeat(32)}`)).toBe(false);
	});
});

describe("isMatteEngineId", () => {
	it("accepts the declared engines", () => {
		for (const engine of MATTE_ENGINES) {
			expect(isMatteEngineId(engine)).toBe(true);
		}
	});

	it("rejects anything else", () => {
		for (const value of ["rembg", "", null, undefined, 1, {}]) {
			expect(isMatteEngineId(value)).toBe(false);
		}
	});
});
