import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeSubtitles } from "./writeSubtitles";

describe("companion subtitles", () => {
	let dir: string;
	let target: string;
	const data = Buffer.from("新字幕");

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "zaki-srt-"));
		target = path.join(dir, "demo.srt");
	});

	afterEach(async () => {
		await fs.rm(dir, { recursive: true, force: true });
	});

	it("writes a new file without a second prompt", async () => {
		const choose = vi.fn(async () => undefined);
		expect(await writeSubtitles(target, data, choose)).toBe(target);
		expect(choose).not.toHaveBeenCalled();
		expect(await fs.readFile(target)).toEqual(data);
	});

	it("leaves existing subtitles intact on cancel or rename", async () => {
		await fs.writeFile(target, "original");
		expect(await writeSubtitles(target, data, async () => undefined)).toBeUndefined();
		const other = path.join(dir, "other.srt");
		expect(await writeSubtitles(target, data, async () => other)).toBe(other);
		expect(await fs.readFile(other)).toEqual(data);
		expect(await fs.readFile(target, "utf8")).toBe("original");
	});

	it("requires confirmation for replacement and refuses non-SRT destinations", async () => {
		await fs.writeFile(target, "original");
		await expect(
			writeSubtitles(target, data, async () => path.join(dir, "demo.mp4")),
		).rejects.toThrow("Invalid subtitle path");
		expect(await writeSubtitles(target, data, async () => target)).toBe(target);
		expect(await fs.readFile(target)).toEqual(data);
	});
});
