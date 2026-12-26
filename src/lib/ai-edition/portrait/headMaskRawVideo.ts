import type { MaskFrameStream } from "./headMaskExporter";

const FRAMES_PER_IPC_BATCH = 16;
const PBO_RING_SIZE = 4;
function isWebGL2(
	gl: WebGLRenderingContext | WebGL2RenderingContext,
): gl is WebGL2RenderingContext {
	return typeof WebGL2RenderingContext !== "undefined" && gl instanceof WebGL2RenderingContext;
}

export async function streamRawMask({
	renderer,
	scene,
	camera,
	renderW,
	renderH,
	totalFrames,
	prepareFrame,
	write,
	report,
	signal,
}: MaskFrameStream) {
	const frameBytes = renderW * renderH * 4;
	const gl = renderer.getContext();
	const gl2 = isWebGL2(gl) ? gl : null;
	const allPbos: WebGLBuffer[] = [];
	const freePbos: WebGLBuffer[] = [];
	const inFlightPbos: WebGLBuffer[] = [];
	if (gl2) {
		for (let p = 0; p < PBO_RING_SIZE; p++) {
			const pbo = gl2.createBuffer();
			if (pbo) {
				gl2.bindBuffer(gl2.PIXEL_PACK_BUFFER, pbo);
				gl2.bufferData(gl2.PIXEL_PACK_BUFFER, frameBytes, gl2.STREAM_READ);
				allPbos.push(pbo);
				freePbos.push(pbo);
			}
		}
		gl2.bindBuffer(gl2.PIXEL_PACK_BUFFER, null);
	}

	try {
		const pingPong = [
			new Uint8Array(FRAMES_PER_IPC_BATCH * frameBytes),
			new Uint8Array(FRAMES_PER_IPC_BATCH * frameBytes),
		];
		let bufIdx = 0;
		let batchCount = 0;
		let emittedFrames = 0;
		let pendingWrite: Promise<{ done: boolean }> | null = null;
		let ffmpegDone = false;

		const flushBatch = async () => {
			if (batchCount === 0 || ffmpegDone) return;
			if (pendingWrite) {
				const prevRes = await pendingWrite;
				pendingWrite = null;
				if (prevRes?.done) {
					ffmpegDone = true;
					batchCount = 0;
					return;
				}
			}
			const currentBuf = pingPong[bufIdx];
			const payload =
				batchCount === FRAMES_PER_IPC_BATCH
					? currentBuf
					: currentBuf.subarray(0, batchCount * frameBytes);
			bufIdx = 1 - bufIdx;
			batchCount = 0;
			pendingWrite = write(payload);

			report(emittedFrames, totalFrames);
		};

		const drainOldestPbo = async () => {
			if (!gl2 || inFlightPbos.length === 0) return;
			const pbo = inFlightPbos.shift()!;
			const frameView = pingPong[bufIdx].subarray(
				batchCount * frameBytes,
				(batchCount + 1) * frameBytes,
			);
			gl2.bindBuffer(gl2.PIXEL_PACK_BUFFER, pbo);
			gl2.getBufferSubData(gl2.PIXEL_PACK_BUFFER, 0, frameView);
			gl2.bindBuffer(gl2.PIXEL_PACK_BUFFER, null);
			freePbos.push(pbo);
			batchCount += 1;
			emittedFrames += 1;
			if (batchCount === FRAMES_PER_IPC_BATCH) {
				await flushBatch();
			}
		};

		const drainAllPbos = async () => {
			while (inFlightPbos.length > 0 && !ffmpegDone) {
				await drainOldestPbo();
			}
		};

		for (let frame = 0; frame < totalFrames && !ffmpegDone; frame++) {
			signal?.throwIfAborted();
			const visible = prepareFrame(frame);
			if (!visible) {
				await drainAllPbos();
				if (ffmpegDone) break;
				pingPong[bufIdx].subarray(batchCount * frameBytes, (batchCount + 1) * frameBytes).fill(0);
				batchCount += 1;
				emittedFrames += 1;
				if (batchCount === FRAMES_PER_IPC_BATCH) {
					await flushBatch();
				}
				continue;
			}

			// Wait for a free buffer before drawing. The canvas is not preserved across yields.
			if (gl2 && allPbos.length && !freePbos.length) {
				await drainOldestPbo();
				if (ffmpegDone) break;
			}
			renderer.render(scene, camera);
			if (gl2 && allPbos.length > 0) {
				const pbo = freePbos.pop()!;
				gl2.bindBuffer(gl2.PIXEL_PACK_BUFFER, pbo);
				gl2.readPixels(0, 0, renderW, renderH, gl2.RGBA, gl2.UNSIGNED_BYTE, 0);
				gl2.bindBuffer(gl2.PIXEL_PACK_BUFFER, null);
				gl2.flush();
				inFlightPbos.push(pbo);
			} else {
				const frameView = pingPong[bufIdx].subarray(
					batchCount * frameBytes,
					(batchCount + 1) * frameBytes,
				);
				gl.readPixels(0, 0, renderW, renderH, gl.RGBA, gl.UNSIGNED_BYTE, frameView);
				batchCount += 1;
				emittedFrames += 1;
				if (batchCount === FRAMES_PER_IPC_BATCH) {
					await flushBatch();
				}
			}
		}

		await drainAllPbos();
		await flushBatch();
		if (pendingWrite) {
			await pendingWrite;
		}
	} finally {
		if (gl2) {
			for (const pbo of allPbos) gl2.deleteBuffer(pbo);
		}
	}
}
