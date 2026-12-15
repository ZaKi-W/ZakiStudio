import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isMatteGenerationCancelled } from "./engine";
import { runMatteHelper } from "./helperProcess";
import type { MatteHelperRequest } from "./helperProtocol";

/**
 * These drive a REAL child process rather than a stub, because the behaviour under
 * test is the conversation with one: what counts as success, what a cancel does, and
 * what happens when a helper lies by exiting cleanly without ever saying it finished.
 *
 * The fake helper is a generated `.mjs` whose behaviour is chosen by its own argv, so
 * each case is a one-line script rather than a fixture file per scenario.
 */

const REQUEST: MatteHelperRequest = {
	inputPath: "/recordings/cam.webm",
	outputPath: "/cache/key.mp4.partial",
	longEdgePx: 1280,
	maxGopFrames: 12,
	expectedEngineVersion: "vision-person-segmentation/accurate/1",
};

let dir: string;
let helperPath: string;

/**
 * Writes an executable fake helper.
 *
 * `runMatteHelper` spawns the path directly, so the file needs a shebang and the
 * execute bit — a `.mjs` without them fails with EACCES and every case would fail
 * for the wrong reason.
 */
async function writeHelper(body: string): Promise<string> {
	const file = path.join(dir, "fake-helper.mjs");
	await fs.writeFile(file, `#!/usr/bin/env node\n${body}`, "utf8");
	await fs.chmod(file, 0o755);
	return file;
}

/** A helper that echoes its argv[1] back so the test can assert what it received. */
const ECHO_REQUEST = `
const req = JSON.parse(process.argv[2]);
process.stdout.write(JSON.stringify({ type: "ready", engine: "fake", version: req.expectedEngineVersion }) + "\\n");
`;

beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "matte-helper-"));
	helperPath = await writeHelper("");
});

afterEach(async () => {
	await fs.rm(dir, { recursive: true, force: true });
});

describe("runMatteHelper", () => {
	it("passes the request as argv[1] and resolves on done + exit 0", async () => {
		helperPath = await writeHelper(`
${ECHO_REQUEST}
process.stdout.write(JSON.stringify({ type: "progress", phase: "processing", processedFrames: 1, totalFrames: 2 }) + "\\n");
process.stdout.write(JSON.stringify({ type: "done", frames: 2, width: 1280, height: 720 }) + "\\n");
process.exit(0);
`);
		const progress: number[] = [];
		await runMatteHelper({
			helperPath,
			request: REQUEST,
			onProgress: (p) => progress.push(p.processedFrames),
			signal: new AbortController().signal,
		});
		expect(progress).toEqual([1]);
	});

	it("refuses a helper that exits 0 without ever reporting done", async () => {
		// A clean exit is not proof the file was finalised. Publishing it would turn a
		// truncated matte into a permanent cache hit.
		helperPath = await writeHelper(`
${ECHO_REQUEST}
process.exit(0);
`);
		await expect(
			runMatteHelper({
				helperPath,
				request: REQUEST,
				onProgress: () => undefined,
				signal: new AbortController().signal,
			}),
		).rejects.toThrow(/without reporting completion/);
	});

	it("rejects on a non-zero exit and keeps the helper's stderr", async () => {
		helperPath = await writeHelper(`
process.stderr.write("decode blew up\\n");
process.exit(3);
`);
		await expect(
			runMatteHelper({
				helperPath,
				request: REQUEST,
				onProgress: () => undefined,
				signal: new AbortController().signal,
			}),
		).rejects.toThrow(/decode blew up/);
	});

	it("prefers the helper's own error event over its exit code", async () => {
		helperPath = await writeHelper(`
process.stdout.write(JSON.stringify({ type: "error", message: "no video track" }) + "\\n");
process.exit(0);
`);
		await expect(
			runMatteHelper({
				helperPath,
				request: REQUEST,
				onProgress: () => undefined,
				signal: new AbortController().signal,
			}),
		).rejects.toThrow("no video track");
	});

	it("ignores stdout lines that carry no event", async () => {
		// A helper's own diagnostic `print()` must not fail the run.
		helperPath = await writeHelper(`
console.log("warming up the model");
console.log("");
console.log("{ not json");
${ECHO_REQUEST}
process.stdout.write(JSON.stringify({ type: "done", frames: 1, width: 2, height: 2 }) + "\\n");
process.exit(0);
`);
		await expect(
			runMatteHelper({
				helperPath,
				request: REQUEST,
				onProgress: () => undefined,
				signal: new AbortController().signal,
			}),
		).resolves.toBeUndefined();
	});

	it("rejects as cancelled when the signal aborts mid-run", async () => {
		helperPath = await writeHelper(`
${ECHO_REQUEST}
// Stay alive until the parent gives up; a real helper would be mid-encode here.
setInterval(() => {}, 1000);
`);
		const controller = new AbortController();
		const pending = runMatteHelper({
			helperPath,
			request: REQUEST,
			onProgress: () => undefined,
			signal: controller.signal,
		});
		// The helper must have started before a cancel means anything.
		await new Promise((resolve) => setTimeout(resolve, 120));
		controller.abort();

		await expect(pending).rejects.toSatisfy((error: unknown) => isMatteGenerationCancelled(error));
	});

	it("rejects immediately when the signal is already aborted", async () => {
		helperPath = await writeHelper(ECHO_REQUEST);
		const controller = new AbortController();
		controller.abort();
		await expect(
			runMatteHelper({
				helperPath,
				request: REQUEST,
				onProgress: () => undefined,
				signal: controller.signal,
			}),
		).rejects.toSatisfy((error: unknown) => isMatteGenerationCancelled(error));
	});

	it("rejects when the helper binary does not exist", async () => {
		await expect(
			runMatteHelper({
				helperPath: path.join(dir, "not-there"),
				request: REQUEST,
				onProgress: () => undefined,
				signal: new AbortController().signal,
			}),
		).rejects.toThrow();
	});

	it("actually delivers the request the caller built", async () => {
		// The engine-version guard in the real helper only works if the field survives
		// the trip, so this asserts the wire, not just the parse.
		helperPath = await writeHelper(`
const req = JSON.parse(process.argv[2]);
if (req.expectedEngineVersion !== "vision-person-segmentation/accurate/1") {
  process.stdout.write(JSON.stringify({ type: "error", message: "request was not delivered intact" }) + "\\n");
  process.exit(0);
}
process.stdout.write(JSON.stringify({ type: "ready", engine: "fake", version: req.expectedEngineVersion }) + "\\n");
process.stdout.write(JSON.stringify({ type: "done", frames: 0, width: 2, height: 2 }) + "\\n");
process.exit(0);
`);
		await expect(
			runMatteHelper({
				helperPath,
				request: REQUEST,
				onProgress: () => undefined,
				signal: new AbortController().signal,
			}),
		).resolves.toBeUndefined();
	});
});
