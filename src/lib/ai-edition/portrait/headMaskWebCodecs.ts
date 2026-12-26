import * as THREE from "three";
import type { MaskFrameStream } from "./headMaskExporter";

// Pack premultiplied RGB on the left and alpha on the right.
const PACK_VERTEX_SHADER = `
varying vec2 v_uv;
void main() {
  v_uv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

const PACK_FRAGMENT_SHADER = `
uniform sampler2D u_tex;
varying vec2 v_uv;
void main() {
  if (v_uv.x < 0.5) {
    vec2 uv = vec2(v_uv.x * 2.0, v_uv.y);
    vec4 c = texture2D(u_tex, uv);
    vec3 straight = c.a > 0.001 ? c.rgb / c.a : vec3(0.0);
    gl_FragColor = vec4(straight, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
    gl_FragColor = vec4(gl_FragColor.rgb * c.a, 1.0);
  } else {
    vec2 uv = vec2((v_uv.x - 0.5) * 2.0, v_uv.y);
    float a = texture2D(u_tex, uv).a;
    gl_FragColor = vec4(a, a, a, 1.0);
  }
}
`;

export async function probeWebCodecsH264Config(
	width: number,
	height: number,
	fps: number,
): Promise<VideoEncoderConfig | null> {
	if (typeof VideoEncoder === "undefined" || typeof VideoFrame === "undefined") return null;
	if (width > 1920 || height > 1080) return null;

	for (const codec of ["avc1.64002a", "avc1.640033", "avc1.4d002a"]) {
		const config: VideoEncoderConfig = {
			codec,
			width,
			height,
			framerate: fps,
			bitrate: 24_000_000,
			hardwareAcceleration: "prefer-hardware",
			avc: { format: "annexb" },
		};
		try {
			const support = await VideoEncoder.isConfigSupported(config);
			if (support.supported) return config;
		} catch {
			// Try next codec profile.
		}
	}
	return null;
}

export function renderPackedFrame(
	renderer: Pick<THREE.WebGLRenderer, "setRenderTarget" | "setClearColor" | "clear" | "render">,
	visible: boolean,
	target: THREE.WebGLRenderTarget,
	scene: THREE.Scene,
	camera: THREE.Camera,
	blitScene: THREE.Scene,
	blitCamera: THREE.Camera,
) {
	if (!visible) {
		// Both packed halves are black. Avoid sampling the previous MSAA resolve.
		renderer.setRenderTarget(null);
		renderer.setClearColor(0, 1);
		renderer.clear();
		return;
	}
	renderer.setRenderTarget(target);
	renderer.setClearColor(0, 0);
	renderer.render(scene, camera);
	renderer.setRenderTarget(null);
	renderer.render(blitScene, blitCamera);
}

export async function streamPackedMask(
	{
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
	}: MaskFrameStream,
	encoderConfig: VideoEncoderConfig,
	bakeFps: number,
) {
	const frameDurationUs = Math.round(1_000_000 / bakeFps);

	const msaaTarget = new THREE.WebGLRenderTarget(renderW, renderH, {
		samples: 4,
		type: THREE.UnsignedByteType,
		minFilter: THREE.LinearFilter,
		magFilter: THREE.LinearFilter,
	});

	const blitScene = new THREE.Scene();
	const blitCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
	const blitMat = new THREE.ShaderMaterial({
		vertexShader: PACK_VERTEX_SHADER,
		fragmentShader: PACK_FRAGMENT_SHADER,
		uniforms: { u_tex: { value: msaaTarget.texture } },
		depthTest: false,
		depthWrite: false,
	});
	const blitGeo = new THREE.PlaneGeometry(2, 2);
	blitScene.add(new THREE.Mesh(blitGeo, blitMat));

	let encoder: VideoEncoder | null = null;

	try {
		let encoderError: Error | null = null;
		let writeChain: Promise<void> = Promise.resolve();
		let ffmpegDone = false;
		const chunkQueue: Uint8Array[] = [];
		let queuedBytes = 0;

		const flushEncodedChunks = () => {
			if (chunkQueue.length === 0 || ffmpegDone) return;
			let payload: Uint8Array;
			if (chunkQueue.length === 1) {
				payload = chunkQueue[0];
			} else {
				payload = new Uint8Array(queuedBytes);
				let offset = 0;
				for (const c of chunkQueue) {
					payload.set(c, offset);
					offset += c.byteLength;
				}
			}
			chunkQueue.length = 0;
			queuedBytes = 0;
			writeChain = writeChain
				.then(async () => {
					if (ffmpegDone) return;
					const res = await write(payload);
					if (res?.done) ffmpegDone = true;
				})
				.catch((error: unknown) => {
					encoderError = error instanceof Error ? error : new Error(String(error));
					ffmpegDone = true;
				});
		};

		let dequeueResolve: (() => void) | null = null;
		encoder = new VideoEncoder({
			output(chunk) {
				if (ffmpegDone) return;
				const buf = new Uint8Array(chunk.byteLength);
				chunk.copyTo(buf);
				chunkQueue.push(buf);
				queuedBytes += buf.byteLength;
				if (queuedBytes >= 256 * 1024) {
					flushEncodedChunks();
				}
			},
			error(err) {
				encoderError = err instanceof Error ? err : new Error(String(err));
				dequeueResolve?.();
				dequeueResolve = null;
			},
		});
		encoder.ondequeue = () => {
			if (dequeueResolve) {
				const fn = dequeueResolve;
				dequeueResolve = null;
				fn();
			}
		};
		encoder.configure(encoderConfig);

		for (let frame = 0; frame < totalFrames && !ffmpegDone; frame++) {
			if (encoderError) throw encoderError;
			signal?.throwIfAborted();
			while (encoder.encodeQueueSize > 24 && !encoderError && !ffmpegDone) {
				await new Promise<void>((resolve) => {
					dequeueResolve = resolve;
				});
			}
			if (encoderError) throw encoderError;
			if (ffmpegDone) break;

			renderPackedFrame(
				renderer,
				prepareFrame(frame),
				msaaTarget,
				scene,
				camera,
				blitScene,
				blitCamera,
			);
			const vf = new VideoFrame(renderer.domElement, {
				timestamp: frame * frameDurationUs,
				duration: frameDurationUs,
			});
			try {
				encoder.encode(vf, { keyFrame: frame % bakeFps === 0 });
			} finally {
				vf.close();
			}

			if (frame % 15 === 0) report(frame + 1, totalFrames);
		}

		if (encoderError) throw encoderError;
		await encoder.flush();
		flushEncodedChunks();
		await writeChain;

		if (encoderError) throw encoderError;
	} finally {
		try {
			if (encoder && encoder.state !== "closed") encoder.close();
		} catch {
			// ignore close error
		}
		blitGeo.dispose();
		blitMat.dispose();
		msaaTarget.dispose();
	}
}
