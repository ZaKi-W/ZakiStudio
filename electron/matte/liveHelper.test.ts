import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APPLE_VISION_ENGINE_VERSION } from "./appleVision";
import * as helperProtocol from "./helperProtocol";
import { type LiveMatte, startLiveMatte } from "./liveHelper";
import { MATTE_DEFAULT_LONG_EDGE_PX, MATTE_MAX_GOP_FRAMES } from "./spec";

let dir: string;
let output: string;
let live: LiveMatte | null;

async function start(body: string) {
	const file = path.join(dir, "fake-helper.mjs");
	await fs.writeFile(
		file,
		`#!/usr/bin/env node
import fs from "node:fs";
import { Socket } from "node:net";
const request = JSON.parse(process.argv[2]);
const done = () => console.log(JSON.stringify({ type: "done", frames: 12, width: 640, height: 360 }));
${body}
`,
		{ mode: 0o755 },
	);
	vi.stubEnv("OPENSCREEN_VISION_MATTE_HELPER_EXE", file);
	live = startLiveMatte(output);
	if (!live) throw new Error("No fake helper");
	return live;
}

// The fixture uses an executable shebang, supported on macOS and Linux.
describe.skipIf(process.platform === "win32")("live matte helper", () => {
	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "live-matte-test-"));
		output = path.join(dir, "out.partial");
	});
	afterEach(async () => {
		live?.cancel();
		await live?.end();
		live = null;
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		await fs.rm(dir, { recursive: true, force: true });
	});

	it("delivers all camera bytes on fd 3 with the offline engine settings", async () => {
		const job = await start(`
const bytes = [];
for await (const chunk of new Socket({ fd: 3, readable: true, writable: false })) bytes.push(chunk);
fs.writeFileSync(request.outputPath, JSON.stringify({request, bytes: Buffer.concat(bytes).toString("hex")}));
done();`);
		job.append(Buffer.from([0, 255]));
		job.append(Buffer.from([127, 5]));
		expect(await job.end()).toBe(12);
		expect(await job.end()).toBe(12);
		expect(JSON.parse(await fs.readFile(output, "utf8"))).toEqual({
			request: {
				inputPath: "pipe:3",
				outputPath: output,
				longEdgePx: MATTE_DEFAULT_LONG_EDGE_PX,
				maxGopFrames: MATTE_MAX_GOP_FRAMES,
				expectedEngineVersion: APPLE_VISION_ENGINE_VERSION,
			},
			bytes: "00ff7f05",
		});
	});

	it.each([
		"process.exit(0)",
		"done(); process.exitCode=1;",
		"console.log(JSON.stringify({type:'error'})); done();",
	])("discards a failed job (%s)", async (body) => {
		const job = await start(body);
		job.append(Buffer.from("test"));
		expect(await job.end()).toBe(0);
	});

	it("discards a premature done even with a clean exit", async () => {
		// Receiving done can kill the helper before it writes a marker file.
		const parse = vi.spyOn(helperProtocol, "parseMatteHelperEvent");
		const job = await start("done();");
		await vi.waitFor(
			() => expect(parse).toHaveReturnedWith(expect.objectContaining({ type: "done" })),
			{ timeout: 5000 },
		);
		job.append(Buffer.alloc(1024));
		expect(await job.end()).toBe(0);
	});

	it("abandons a blocked writer instead of queuing over 16 MiB", async () => {
		const job = await start("setInterval(()=>{}, 500)");
		const chunk = Buffer.alloc(1024 * 1024);
		for (let i = 0; i < 18; i++) job.append(chunk);
		expect(await job.end()).toBe(0);
	});

	it("handles early reader shutdown without leaking an EPIPE to the recorder", async () => {
		const job = await start(`
fs.closeSync(3);
fs.writeFileSync(request.outputPath,"");
setInterval(()=>{}, 500);
`);
		await vi.waitFor(() => fs.access(output), { timeout: 5000 });
		job.append(Buffer.alloc(1024 * 1024));
		expect(await job.end()).toBe(0);
	});

	it("cancels a running or draining helper immediately and idempotently", async () => {
		const job = await start("setInterval(()=>{}, 500)");
		job.append(Buffer.alloc(1024));
		const result = job.end();
		job.cancel();
		job.cancel();
		expect(await result).toBe(0);
	});
});
