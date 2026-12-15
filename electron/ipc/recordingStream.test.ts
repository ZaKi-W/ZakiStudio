import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RecordingStreamRegistry } from "./recordingStream";

describe("RecordingStreamRegistry", () => {
	let dir: string;
	const pathFor = (name: string) => path.join(dir, name);
	const cameraHooks = () => ({
		open: vi.fn(),
		append: vi.fn(),
		end: vi.fn(),
		discard: vi.fn(),
	});

	beforeEach(async () => {
		dir = await mkdtemp(path.join(tmpdir(), "openscreen-stream-"));
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await rm(dir, { recursive: true, force: true });
	});

	it("forwards only webcam sidecars and explicitly marked camera takes, in disk order", async () => {
		const hooks = cameraHooks();
		const registry = new RecordingStreamRegistry(hooks);
		for (const name of ["screen.webm", "rec-webcam.webm", "camera.webm"]) {
			await registry.open(name, pathFor(name), name === "camera.webm" ? "camera-only" : undefined);
			await registry.append(name, Buffer.from("abc"));
			await registry.append(name, Buffer.from("def"));
			await registry.finalize(name);
		}
		const cameraFiles = [pathFor("rec-webcam.webm"), pathFor("camera.webm")];
		expect(hooks.open.mock.calls).toEqual(cameraFiles.map((path) => [path]));
		expect(hooks.append.mock.calls).toEqual(
			cameraFiles.flatMap((path) => [
				[path, Buffer.from("abc")],
				[path, Buffer.from("def")],
			]),
		);
		expect(hooks.end.mock.calls).toEqual(cameraFiles.map((path) => [path]));
		expect(hooks.discard).not.toHaveBeenCalled();
	});

	it("drops camera jobs when reopening and discarding a stream", async () => {
		const hooks = cameraHooks();
		const registry = new RecordingStreamRegistry(hooks);
		const name = "rec-webcam.webm";
		await registry.open(name, pathFor(name));
		await registry.open(name, pathFor(name));
		await registry.discard(name, pathFor(name));
		expect(hooks.discard.mock.calls).toEqual([[pathFor(name)], [pathFor(name)]]);
		expect(hooks.end).not.toHaveBeenCalled();
	});

	it("keeps recording after a camera processing failure", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const hooks = cameraHooks();
		hooks.append.mockImplementation(() => {
			throw new Error("matte helper exited");
		});
		const registry = new RecordingStreamRegistry(hooks);
		const name = "rec-webcam.webm";
		await registry.open(name, pathFor(name));
		await registry.append(name, Buffer.from("one"));
		await registry.append(name, Buffer.from("two"));
		expect(await registry.finalize(name)).toBe(true);
		expect(await readFile(pathFor(name), "utf8")).toBe("onetwo");
		expect(hooks.discard).toHaveBeenCalledWith(pathFor(name));
		expect(hooks.append).toHaveBeenCalledTimes(1);
		expect(hooks.end).not.toHaveBeenCalled();
	});

	it("streams chunks to disk in order and reports streamed on finalize", async () => {
		const registry = new RecordingStreamRegistry();
		await registry.open("rec.webm", pathFor("rec.webm"));
		await registry.append("rec.webm", Buffer.from("hello "));
		await registry.append("rec.webm", Buffer.from("world"));

		const streamed = await registry.finalize("rec.webm");

		expect(streamed).toBe(true);
		expect(await readFile(pathFor("rec.webm"), "utf8")).toBe("hello world");
		// A second finalize has nothing to close.
		expect(await registry.finalize("rec.webm")).toBe(false);
	});

	it("reports not-streamed when no stream was opened", async () => {
		const registry = new RecordingStreamRegistry();
		expect(await registry.finalize("missing.webm")).toBe(false);
		expect(registry.has("missing.webm")).toBe(false);
	});

	it("rejects open when the target path is not writable (open is awaited, not assumed)", async () => {
		const registry = new RecordingStreamRegistry();
		// Parent directory does not exist, so createWriteStream emits 'error' on open.
		await expect(
			registry.open("rec.webm", path.join(dir, "does-not-exist", "rec.webm")),
		).rejects.toThrow();
		// A failed open must not register a stream the renderer would treat as live.
		expect(registry.has("rec.webm")).toBe(false);
	});

	it("rejects append when no stream is open", async () => {
		const registry = new RecordingStreamRegistry();
		await expect(registry.append("rec.webm", Buffer.from("x"))).rejects.toThrow(
			/No active recording stream/,
		);
	});

	it("discard closes the stream and removes the partial file", async () => {
		const registry = new RecordingStreamRegistry();
		await registry.open("rec.webm", pathFor("rec.webm"));
		await registry.append("rec.webm", Buffer.from("partial"));

		await registry.discard("rec.webm", pathFor("rec.webm"));

		expect(registry.has("rec.webm")).toBe(false);
		await expect(stat(pathFor("rec.webm"))).rejects.toThrow();
		// Nothing left to finalize after a discard.
		expect(await registry.finalize("rec.webm")).toBe(false);
	});

	it("discard tolerates a missing file", async () => {
		const registry = new RecordingStreamRegistry();
		await expect(registry.discard("never.webm", pathFor("never.webm"))).resolves.toBeUndefined();
	});

	it("opening the same file twice replaces the prior stream", async () => {
		const registry = new RecordingStreamRegistry();
		await registry.open("rec.webm", pathFor("rec.webm"));
		await registry.append("rec.webm", Buffer.from("first"));
		await registry.open("rec.webm", pathFor("rec.webm"));
		await registry.append("rec.webm", Buffer.from("second"));
		await registry.finalize("rec.webm");

		expect(await readFile(pathFor("rec.webm"), "utf8")).toBe("second");
	});
});
