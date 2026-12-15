import { randomUUID } from "node:crypto";
import { rename, stat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { computeFingerprint } from "../media/mediaLinksRegistry";
import { APPLE_VISION_ENGINE_VERSION } from "./appleVision";
import { buildMatteCacheKey } from "./cacheKey";
import { type LiveMatte, startLiveMatte } from "./liveHelper";

interface Take {
	worker: LiveMatte;
	output: string;
	completed?: Promise<number>;
	key?: Promise<string | null>;
	expiry?: NodeJS.Timeout;
}

// Speculative output is temporary. Only an explicit editor request may move it
// to the persistent cache, after the WebM duration/header repair has finished.
export class LiveMattes {
	private readonly takes = new Map<string, Take>();
	constructor(private readonly start: (output: string) => LiveMatte | null) {}

	open(source: string) {
		this.discard(source);
		const output = path.join(tmpdir(), `openscreen-${randomUUID()}.mp4.partial`);
		const worker = this.start(output);
		if (worker) this.takes.set(source, { worker, output });
	}

	append(source: string, chunk: Buffer) {
		this.takes.get(source)?.worker.append(chunk);
	}

	end(source: string) {
		const take = this.takes.get(source);
		if (!take || take.completed) return;
		take.completed = take.worker.end().catch(() => 0);
		take.expiry = setTimeout(() => this.discard(source), 10 * 60_000);
		take.expiry.unref();
		void take.completed.then((frames) => {
			if (!frames && this.takes.get(source) === take) this.discard(source);
		});
	}

	seal(source: string) {
		const take = this.takes.get(source);
		if (!take?.completed || take.key) return;
		take.key = computeFingerprint(source)
			.then((fingerprint) =>
				buildMatteCacheKey({
					fingerprint,
					engine: "apple-vision",
					engineVersion: APPLE_VISION_ENGINE_VERSION,
				}),
			)
			.catch(() => null);
	}

	async claim(
		source: string,
		key: string,
		destination: string,
		signal: AbortSignal,
		onWait: () => void,
	): Promise<boolean> {
		const take = this.takes.get(source);
		if (!take?.completed || !take.key || signal.aborted) return false;
		if ((await take.key) !== key || this.takes.get(source) !== take) return false;
		const abort = () => take.worker.cancel();
		signal.addEventListener("abort", abort, { once: true });
		try {
			onWait();
			if (signal.aborted || !(await take.completed) || this.takes.get(source) !== take)
				return false;
			if (!(await stat(take.output)).size || signal.aborted || this.takes.get(source) !== take)
				return false;
			await rename(take.output, destination);
			return true;
		} catch {
			return false;
		} finally {
			signal.removeEventListener("abort", abort);
			if (this.takes.get(source) === take) this.discard(source);
		}
	}

	discard(source: string) {
		const take = this.takes.get(source);
		if (!take) return;
		this.takes.delete(source);
		clearTimeout(take.expiry);
		take.worker.cancel();
		// A spawned helper can still be opening its output when cancellation arrives.
		void (take.completed ?? take.worker.end())
			.finally(() => unlink(take.output))
			.catch(() => undefined);
	}

	close() {
		for (const source of this.takes.keys()) this.discard(source);
	}
}

export const liveMattes = new LiveMattes(
	process.platform === "darwin" ? startLiveMatte : () => null,
);
