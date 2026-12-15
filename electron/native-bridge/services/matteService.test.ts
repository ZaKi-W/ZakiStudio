import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type MatteEngine,
	type MatteEngineAvailability,
	type MatteGenerateRequest,
} from "../../matte/engine";
import { matteFilePath, mattePartialPath } from "../../matte/paths";
import type { MediaFingerprint } from "../../media/mediaLinksRegistry";
import { MatteService } from "./matteService";

const FINGERPRINT: MediaFingerprint = {
	sizeBytes: 4096,
	headSampleBase64: "aGVhZA==",
	tailSampleBase64: "dGFpbA==",
};

const SOURCE = "/recordings/cam.mp4";

interface FakeEngine extends MatteEngine {
	calls: MatteGenerateRequest[];
	ensureModelCalls: number;
	setAvailability(next: MatteEngineAvailability): void;
}

/**
 * Engine double. Writes a real (tiny) file to `outputPath` by default so the
 * service's "is the partial usable" check exercises the actual filesystem rather
 * than a mock of it — that check is the one guarding against a zero-byte matte
 * becoming a permanent cache hit.
 */
function fakeEngine(
	behaviour: {
		availability?: MatteEngineAvailability;
		version?: string;
		/** Return without writing anything. */
		writeNothing?: boolean;
		/** Write a zero-byte file. */
		writeEmpty?: boolean;
		/** Throw instead of writing. */
		fail?: Error;
		/** Emit these progress ticks before finishing. */
		progress?: Array<{
			phase: "preparing" | "processing" | "finalizing";
			processed: number;
			total: number;
		}>;
		/** Wait until aborted, then reject. */
		hangUntilAbort?: boolean;
		ensureModel?: () => Promise<void>;
	} = {},
): FakeEngine {
	const engine: FakeEngine = {
		id: "apple-vision",
		version: behaviour.version ?? "vision/1",
		calls: [],
		ensureModelCalls: 0,
		async availability() {
			return availability;
		},
		async generate(request: MatteGenerateRequest) {
			engine.calls.push(request);
			// Always emit at least one tick: a real helper announces itself before it
			// starts, and the tests that need a job id read it off the progress stream
			// (the id is not returned until the job finishes).
			const ticks = behaviour.progress ?? [
				{ phase: "preparing" as const, processed: 0, total: 100 },
			];
			for (const tick of ticks) {
				request.onProgress({
					phase: tick.phase,
					processedFrames: tick.processed,
					totalFrames: tick.total,
				});
			}
			if (behaviour.hangUntilAbort) {
				await new Promise<void>((_resolve, reject) => {
					if (request.signal.aborted) {
						reject(new Error("aborted"));
						return;
					}
					request.signal.addEventListener("abort", () => reject(new Error("aborted")), {
						once: true,
					});
				});
			}
			if (behaviour.fail) throw behaviour.fail;
			if (behaviour.writeNothing) return;
			if (behaviour.writeEmpty) {
				await fs.writeFile(request.outputPath, "");
				return;
			}
			await fs.writeFile(request.outputPath, "matte-bytes");
		},
		setAvailability(next) {
			availability = next;
		},
	};
	let availability: MatteEngineAvailability = behaviour.availability ?? {
		available: true,
		modelReady: true,
	};
	if (behaviour.ensureModel) {
		engine.ensureModel = async () => {
			engine.ensureModelCalls += 1;
			await behaviour.ensureModel?.();
		};
	}
	return engine;
}

let userDataDir: string;

function makeService(engine: MatteEngine | null, fingerprint = FINGERPRINT): MatteService {
	return new MatteService({
		userDataDir,
		platform: "darwin",
		resolveEngine: () => engine,
		fingerprint: async () => fingerprint,
	});
}

beforeEach(async () => {
	userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "matte-service-"));
});

afterEach(async () => {
	await fs.rm(userDataDir, { recursive: true, force: true });
});

describe("capabilities", () => {
	it("reports no engine when the host has none", async () => {
		const caps = await makeService(null).capabilities();
		expect(caps).toMatchObject({ engine: null, available: false, modelReady: false });
		expect(caps.reason).toContain("darwin");
	});

	it("reports the engine and its readiness", async () => {
		const engine = fakeEngine({ availability: { available: true, modelReady: false } });
		expect(await makeService(engine).capabilities()).toEqual({
			engine: "apple-vision",
			available: true,
			modelReady: false,
		});
	});

	it("passes the engine's reason through verbatim", async () => {
		const engine = fakeEngine({
			availability: { available: false, reason: "helper missing", modelReady: true },
		});
		expect(await makeService(engine).capabilities()).toEqual({
			engine: "apple-vision",
			available: false,
			reason: "helper missing",
			modelReady: true,
		});
	});
});

describe("probe", () => {
	it("returns a null key when there is no engine to derive one from", async () => {
		// Inventing a key would make a later engine change look like a cache hit.
		expect(await makeService(null).probe(SOURCE)).toEqual({
			matteKey: null,
			mattePath: null,
			cached: false,
		});
	});

	it("reports a miss without starting a generation", async () => {
		const engine = fakeEngine();
		const result = await makeService(engine).probe(SOURCE);
		expect(result.cached).toBe(false);
		expect(result.mattePath).toBeNull();
		expect(result.matteKey).toMatch(/^[0-9a-f]{64}$/);
		expect(engine.calls).toHaveLength(0);
	});

	it("reports a hit once a matte exists", async () => {
		const service = makeService(fakeEngine());
		const generated = await service.generate(SOURCE, undefined, () => undefined);
		const probed = await service.probe(SOURCE);
		expect(probed.cached).toBe(true);
		expect(probed.mattePath).toBe(generated.mattePath);
		expect(probed.matteKey).toBe(generated.matteKey);
	});

	it("treats a zero-byte file as a miss", async () => {
		// An interrupted write leaves a file that a naive existence check would composite
		// as a fully transparent frame.
		const service = makeService(fakeEngine());
		const key = (await service.probe(SOURCE)).matteKey;
		expect(key).not.toBeNull();
		await fs.mkdir(path.dirname(matteFilePath(userDataDir, key as string)), { recursive: true });
		await fs.writeFile(matteFilePath(userDataDir, key as string), "");

		const probed = await service.probe(SOURCE);
		expect(probed.cached).toBe(false);
		expect(probed.mattePath).toBeNull();
	});
});

describe("generate", () => {
	it("rejects when the host has no engine", async () => {
		await expect(makeService(null).generate(SOURCE, undefined, () => undefined)).rejects.toThrow(
			/not available on darwin/,
		);
	});

	it("rejects when the engine reports itself unavailable", async () => {
		const engine = fakeEngine({
			availability: { available: false, reason: "helper missing", modelReady: true },
		});
		await expect(makeService(engine).generate(SOURCE, undefined, () => undefined)).rejects.toThrow(
			"helper missing",
		);
	});

	it("runs the engine and publishes the matte atomically", async () => {
		const engine = fakeEngine();
		const result = await makeService(engine).generate(SOURCE, undefined, () => undefined);

		expect(result.cached).toBe(false);
		expect(result.engine).toBe("apple-vision");
		expect(result.jobId).toEqual(expect.any(String));
		expect(engine.calls).toHaveLength(1);
		expect(engine.calls[0].sourcePath).toBe(SOURCE);

		// The engine wrote to the `.partial`; the service published it under the final name.
		expect(engine.calls[0].outputPath).toBe(mattePartialPath(userDataDir, result.matteKey));
		expect(result.mattePath).toBe(matteFilePath(userDataDir, result.matteKey));
		await expect(fs.readFile(result.mattePath as string, "utf8")).resolves.toBe("matte-bytes");
		await expect(fs.stat(engine.calls[0].outputPath)).rejects.toThrow();
	});

	it("returns a cache hit without starting a job", async () => {
		const engine = fakeEngine();
		const service = makeService(engine);
		const first = await service.generate(SOURCE, undefined, () => undefined);
		const second = await service.generate(SOURCE, undefined, () => undefined);

		expect(second.cached).toBe(true);
		expect(second.jobId).toBeNull();
		expect(second.mattePath).toBe(first.mattePath);
		expect(engine.calls).toHaveLength(1);
	});

	it("refuses to publish a matte the engine never wrote", async () => {
		const engine = fakeEngine({ writeNothing: true });
		const service = makeService(engine);
		await expect(service.generate(SOURCE, undefined, () => undefined)).rejects.toThrow(
			/produced no usable file/,
		);
		const key = (await service.probe(SOURCE)).matteKey as string;
		await expect(fs.stat(matteFilePath(userDataDir, key))).rejects.toThrow();
	});

	it("refuses to publish a zero-byte matte", async () => {
		const service = makeService(fakeEngine({ writeEmpty: true }));
		await expect(service.generate(SOURCE, undefined, () => undefined)).rejects.toThrow(
			/produced no usable file/,
		);
	});

	it("cleans up the partial file when the engine fails", async () => {
		const engine = fakeEngine({ fail: new Error("decode failed") });
		const service = makeService(engine);
		await expect(service.generate(SOURCE, undefined, () => undefined)).rejects.toThrow(
			"decode failed",
		);
		const key = (await service.probe(SOURCE)).matteKey as string;
		await expect(fs.stat(mattePartialPath(userDataDir, key))).rejects.toThrow();
		await expect(fs.stat(matteFilePath(userDataDir, key))).rejects.toThrow();
	});

	it("removes a stale partial left by a previous crashed run", async () => {
		const engine = fakeEngine();
		const service = makeService(engine);
		const key = (await service.probe(SOURCE)).matteKey as string;
		const partial = mattePartialPath(userDataDir, key);
		await fs.mkdir(path.dirname(partial), { recursive: true });
		await fs.writeFile(partial, "stale");

		await service.generate(SOURCE, undefined, () => undefined);
		// The engine saw a clean output path, and the published file is the new one.
		await expect(fs.readFile(matteFilePath(userDataDir, key), "utf8")).resolves.toBe("matte-bytes");
	});

	it("derives a different key per requested resolution", async () => {
		const service = makeService(fakeEngine());
		const a = await service.generate(SOURCE, 1280, () => undefined);
		const b = await service.generate(SOURCE, 720, () => undefined);
		expect(a.matteKey).not.toBe(b.matteKey);
		expect(a.mattePath).not.toBe(b.mattePath);
	});

	it("derives a different key when the engine version changes", async () => {
		const a = await makeService(fakeEngine({ version: "vision/1" })).probe(SOURCE);
		const b = await makeService(fakeEngine({ version: "vision/2" })).probe(SOURCE);
		expect(a.matteKey).not.toBe(b.matteKey);
	});

	it("derives a different key when the camera content changes", async () => {
		const a = await makeService(fakeEngine()).probe(SOURCE);
		const b = await makeService(fakeEngine(), { ...FINGERPRINT, sizeBytes: 8192 }).probe(SOURCE);
		expect(a.matteKey).not.toBe(b.matteKey);
	});
});

describe("progress", () => {
	it("stamps every event with the job id and a clamped percentage", async () => {
		const engine = fakeEngine({
			progress: [
				{ phase: "preparing", processed: 0, total: 200 },
				{ phase: "processing", processed: 50, total: 200 },
				{ phase: "finalizing", processed: 200, total: 200 },
			],
		});
		const events: Array<{ jobId: string; phase: string; percent: number }> = [];
		const result = await makeService(engine).generate(SOURCE, undefined, (event) =>
			events.push({ jobId: event.jobId, phase: event.phase, percent: event.percent }),
		);

		expect(events).toEqual([
			{ jobId: result.jobId, phase: "preparing", percent: 0 },
			{ jobId: result.jobId, phase: "processing", percent: 25 },
			{ jobId: result.jobId, phase: "finalizing", percent: 100 },
		]);
	});

	it("reports 0% rather than NaN when the total is unknown", async () => {
		const engine = fakeEngine({
			progress: [{ phase: "preparing", processed: 0, total: 0 }],
		});
		const events: number[] = [];
		await makeService(engine).generate(SOURCE, undefined, (event) => events.push(event.percent));
		expect(events).toEqual([0]);
	});

	it("keeps generating when a sink throws", async () => {
		const engine = fakeEngine({
			progress: [{ phase: "processing", processed: 1, total: 2 }],
		});
		const result = await makeService(engine).generate(SOURCE, undefined, () => {
			throw new Error("renderer went away");
		});
		expect(result.mattePath).not.toBeNull();
	});
});

describe("concurrent requests for the same key", () => {
	it("starts one engine run and gives both callers the same result", async () => {
		const engine = fakeEngine();
		const service = makeService(engine);
		const progressA: number[] = [];
		const progressB: number[] = [];

		const [a, b] = await Promise.all([
			service.generate(SOURCE, undefined, (event) => progressA.push(event.percent)),
			service.generate(SOURCE, undefined, (event) => progressB.push(event.percent)),
		]);

		expect(engine.calls).toHaveLength(1);
		expect(a.matteKey).toBe(b.matteKey);
		expect(a.mattePath).toBe(b.mattePath);
		// Both callers saw the progress, not just the one that started the job.
		expect(progressA.length).toBeGreaterThan(0);
		expect(progressB).toEqual(progressA);
	});

	it("lets a second caller start a fresh job once the first finished", async () => {
		const engine = fakeEngine();
		const service = makeService(engine);
		const first = await service.generate(SOURCE, undefined, () => undefined);
		// Delete the published matte so the next call is a miss again.
		await fs.rm(first.mattePath as string);
		const second = await service.generate(SOURCE, undefined, () => undefined);
		expect(engine.calls).toHaveLength(2);
		expect(second.jobId).not.toBe(first.jobId);
	});

	it("propagates a failure to every joined caller", async () => {
		const engine = fakeEngine({ fail: new Error("decode failed") });
		const service = makeService(engine);
		const results = await Promise.allSettled([
			service.generate(SOURCE, undefined, () => undefined),
			service.generate(SOURCE, undefined, () => undefined),
		]);
		expect(results.every((r) => r.status === "rejected")).toBe(true);
		expect(engine.calls).toHaveLength(1);
	});
});

describe("cancel", () => {
	it("reports false for an unknown job", () => {
		expect(makeService(fakeEngine()).cancel("nope")).toEqual({ cancelled: false });
	});

	it("aborts a running job and rejects it as cancelled", async () => {
		const engine = fakeEngine({ hangUntilAbort: true });
		const service = makeService(engine);
		// The job id is not returned until the job finishes, so a cancel has to read it
		// off the progress stream — the same channel the UI uses.
		let jobId: string | null = null;
		const pending = service.generate(SOURCE, undefined, (event) => {
			jobId ??= event.jobId;
		});
		await vi.waitFor(() => expect(jobId).not.toBeNull());

		expect(service.cancel(jobId as unknown as string)).toEqual({ cancelled: true });
		await expect(pending).rejects.toThrow(/cancelled/i);
	});

	it("leaves no partial and no published matte behind after a cancel", async () => {
		const engine = fakeEngine({ hangUntilAbort: true });
		const service = makeService(engine);
		let jobId: string | null = null;
		const pending = service.generate(SOURCE, undefined, (event) => {
			jobId ??= event.jobId;
		});
		await vi.waitFor(() => expect(jobId).not.toBeNull());
		const key = (await service.probe(SOURCE)).matteKey as string;

		service.cancel(jobId as unknown as string);
		await expect(pending).rejects.toThrow(/cancelled/i);
		await expect(fs.stat(mattePartialPath(userDataDir, key))).rejects.toThrow();
		await expect(fs.stat(matteFilePath(userDataDir, key))).rejects.toThrow();
	});

	it("reports false once the job has already finished", async () => {
		const engine = fakeEngine();
		const service = makeService(engine);
		let jobId: string | null = null;
		await service.generate(SOURCE, undefined, (event) => {
			jobId ??= event.jobId;
		});
		expect(jobId).not.toBeNull();
		// A late cancel must not claim to have stopped something.
		expect(service.cancel(jobId as unknown as string)).toEqual({ cancelled: false });
	});
});

describe("ensureModel", () => {
	it("reports not-ready when there is no engine", async () => {
		expect(await makeService(null).ensureModel()).toEqual({ ready: false });
	});

	it("reports ready without downloading when the engine ships with the OS", async () => {
		const engine = fakeEngine();
		expect(await makeService(engine).ensureModel()).toEqual({ ready: true });
		expect(engine.ensureModelCalls).toBe(0);
	});

	it("delegates to the engine when it has a model to fetch", async () => {
		const engine = fakeEngine({ ensureModel: async () => undefined });
		expect(await makeService(engine).ensureModel()).toEqual({ ready: true });
		expect(engine.ensureModelCalls).toBe(1);
	});
});
