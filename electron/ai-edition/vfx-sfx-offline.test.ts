import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { resolveExportFps, sceneAudioArgs } from "./vfx-scene-runtime";
import { parseSwarmEvents, synthesizeSwarmEvent, writeSwarmWav } from "./vfx-sfx-offline";

vi.mock("electron", () => ({ BrowserWindow: class {} }));
const note = { kind: "glassNote" as const, pitchHz: 440, timeSec: 0.99, volume: 1, pan: -1 };
it("rejects invalid, overlapping and out-of-band events", () => {
	expect(
		parseSwarmEvents([{ ...note, pan: 5 }, note, note, { ...note, timeSec: 2 }, {}], 2),
	).toEqual([note]);
	expect(parseSwarmEvents(null, 2)).toEqual([]);
});
it("writes bounded PCM, including note tails across one-second blocks", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "swarm-test-"));
	try {
		const file = path.join(dir, "event.wav");
		await writeSwarmWav(file, parseSwarmEvents([note], 2), 2);
		const data = await fs.readFile(file);
		expect(data.length).toBe(44 + 2 * 48000 * 4);
		expect(data.toString("ascii", 0, 4)).toBe("RIFF");
		expect(data.readUInt32LE(24)).toBe(48000);
		expect(data.readUInt16LE(22)).toBe(2);
		let peak = 0,
			right = 0,
			tail = 0;
		for (let i = 44; i < data.length; i += 4) {
			const left = Math.abs(data.readInt16LE(i));
			peak = Math.max(peak, left);
			right = Math.max(right, Math.abs(data.readInt16LE(i + 2)));
			if (i >= 44 + 48000 * 4) tail = Math.max(tail, left);
		}
		expect(peak).toBeLessThanOrEqual(6540);
		expect(tail).toBeGreaterThan(0);
		expect(right).toBe(0);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});
it("maps video-only, original, effects-only and mixed exports", () => {
	expect(sceneAudioArgs(null, null)).toEqual(["-map", "0:v:0"]);
	expect(sceneAudioArgs("voice", null)).toContain("1:a:0?");
	expect(sceneAudioArgs(null, "sfx")).toEqual(["-i", "sfx", "-map", "0:v:0", "-map", "1:a:0"]);
	expect(sceneAudioArgs("voice", "sfx").join(" ")).toContain(
		"amix=inputs=2:duration=first:normalize=0",
	);
});

it("synthesizes whoosh/pop events and cleans up aborted wav output", async () => {
	const whoosh = synthesizeSwarmEvent({
		kind: "whoosh",
		pitchHz: 600,
		timeSec: 0.2,
		volume: 0.5,
		pan: 0,
	});
	const pop = synthesizeSwarmEvent({
		kind: "pop",
		pitchHz: 520,
		timeSec: 0.4,
		volume: 0.5,
		pan: 0.2,
	});
	expect(whoosh.length).toBeGreaterThan(1000);
	expect(pop.length).toBeGreaterThan(1000);

	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "swarm-abort-"));
	const file = path.join(dir, "aborted.wav");
	const controller = new AbortController();
	controller.abort();
	try {
		await expect(writeSwarmWav(file, [note], 2, controller.signal)).rejects.toThrow();
		await expect(fs.access(file)).rejects.toThrow();
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

it("resolves export fps policies including fractional NTSC rates and exact ffprobe rationals", () => {
	expect(resolveExportFps(30)).toEqual({ numeric: 30, ffmpegRate: "30" });
	expect(resolveExportFps(29.97)).toEqual({
		numeric: 30000 / 1001,
		ffmpegRate: "30000/1001",
	});
	expect(resolveExportFps(29.97, "source", "30000/1001")).toEqual({
		numeric: 30000 / 1001,
		ffmpegRate: "30000/1001",
	});
	expect(resolveExportFps(59.94, "source", "60000/1001")).toEqual({
		numeric: 60000 / 1001,
		ffmpegRate: "60000/1001",
	});
	expect(resolveExportFps(30, "60", "30000/1001")).toEqual({ numeric: 60, ffmpegRate: "60" });
	expect(resolveExportFps(60, "30")).toEqual({ numeric: 30, ffmpegRate: "30" });
});
