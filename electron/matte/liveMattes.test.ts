import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computeFingerprint } from "../media/mediaLinksRegistry";
import { APPLE_VISION_ENGINE_VERSION } from "./appleVision";
import { buildMatteCacheKey } from "./cacheKey";
import { LiveMattes } from "./liveMattes";

describe("recording matte handoff", () => {
	let root: string, source: string, target: string, output: string;
	const cancel = vi.fn();
	const end = vi.fn(async () => 3);
	const live = new LiveMattes((file) => {
		output = file;
		return { append: vi.fn(), end, cancel };
	});
	const key = async () =>
		buildMatteCacheKey({
			fingerprint: await computeFingerprint(source),
			engine: "apple-vision",
			engineVersion: APPLE_VISION_ENGINE_VERSION,
		});
	beforeEach(async () => {
		cancel.mockClear();
		root = await fs.mkdtemp(path.join(os.tmpdir(), "live-cache-"));
		source = path.join(root, "camera.webm");
		target = path.join(root, "mask.partial");
		live.open(source);
		await fs.writeFile(source, "source");
		await fs.writeFile(output, "mask");
	});
	afterEach(async () => {
		live.close();
		await fs.rm(root, { recursive: true, force: true });
	});
	it("only hands off a complete mask for the repaired source, once", async () => {
		const sig = new AbortController().signal;
		live.end(source);
		const original = await key();
		expect(await live.claim(source, original, target, sig, vi.fn())).toBe(false);
		await fs.appendFile(source, "duration");
		live.seal(source);
		expect(await live.claim(source, original, target, sig, vi.fn())).toBe(false);
		const finalKey = await key();
		expect(await live.claim(source, finalKey, target, sig, vi.fn())).toBe(true);
		expect(await fs.readFile(target, "utf8")).toBe("mask");
		expect(await live.claim(source, finalKey, target, sig, vi.fn())).toBe(false);
	});
	it("does not reuse a partial result after failure", async () => {
		end.mockResolvedValueOnce(0);
		live.end(source);
		live.seal(source);
		expect(
			await live.claim(source, await key(), target, new AbortController().signal, vi.fn()),
		).toBe(false);
		await vi.waitFor(async () => expect(await fs.stat(output).catch(() => null)).toBeNull());
	});
	it("cancels while the last camera frames are still processing", async () => {
		const controller = new AbortController();
		end.mockImplementationOnce(
			() => new Promise((resolve) => controller.signal.addEventListener("abort", () => resolve(0))),
		);
		live.end(source);
		live.seal(source);
		expect(
			await live.claim(source, await key(), target, controller.signal, () => controller.abort()),
		).toBe(false);
		expect(cancel).toHaveBeenCalled();
		await vi.waitFor(async () => expect(await fs.stat(output).catch(() => null)).toBeNull());
	});
	it("removes unused recordings on shutdown", async () => {
		live.close();
		expect(cancel).toHaveBeenCalledOnce();
		await vi.waitFor(async () => expect(await fs.stat(output).catch(() => null)).toBeNull());
	});
});
