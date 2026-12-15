// WebGL2 preview compositor for the portrait (人像抠图) effect.
//
// The camera <video> stays the sync master: WebcamOverlay keeps driving it off
// the shared playback clock, and this component only mirrors that video's
// time/rate/play state onto a second, hidden <video> carrying the matte. No AI
// inference happens here — both inputs are already-decoded video frames.
//
// The pixel math mirrors the export compositor. One deliberate difference: a
// WebGL video upload is RGB, so the browser has already expanded the matte's
// limited-range Y into 0..1 grey. The export shader samples raw decoder luma
// and uses renderParams' scale/offset; doing that here too would double-map it.

import { useEffect, useRef } from "react";
import type { PortraitRenderParams } from "@/lib/ai-edition/portrait/renderParams";

interface PortraitCanvasProps {
	/** The camera's own <video>, kept playing by WebcamOverlay. */
	cameraVideo: HTMLVideoElement | null;
	/** Fully resolved file URL of the cached matte video. */
	matteSrc: string;
	params: PortraitRenderParams;
	className?: string;
	style?: React.CSSProperties;
	onReady?: () => void;
	onError?: () => void;
}

interface GlState {
	gl: WebGL2RenderingContext;
	composite: WebGLProgram;
	blur: WebGLProgram;
	vao: WebGLVertexArrayObject;
	cameraTex: WebGLTexture;
	matteTex: WebGLTexture;
	blurTex: WebGLTexture;
	fbo: WebGLFramebuffer;
	width: number;
	height: number;
}

const VERTEX_SHADER = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

const COMPOSITE_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_camera;
uniform sampler2D u_matte;
uniform sampler2D u_blur;
uniform vec2 u_matteTexel;
uniform vec2 u_outTexel;
uniform int u_mode;
uniform float u_feather;
uniform float u_outlineRadius;
uniform vec3 u_outlineColor;
uniform float u_blurRadius;
out vec4 outColor;

float rawAlpha(vec2 uv) {
  return clamp(texture(u_matte, uv).r, 0.0, 1.0);
}

float softAlpha(vec2 uv) {
  if (u_feather <= 0.001) return rawAlpha(uv);
  vec2 d = u_matteTexel * u_feather;
  float sum = rawAlpha(uv);
  sum += rawAlpha(uv + vec2(d.x, 0.0));
  sum += rawAlpha(uv + vec2(-d.x, 0.0));
  sum += rawAlpha(uv + vec2(0.0, d.y));
  sum += rawAlpha(uv + vec2(0.0, -d.y));
  sum += rawAlpha(uv + d);
  sum += rawAlpha(uv - d);
  return clamp(sum / 7.0, 0.0, 1.0);
}

float silhouette(vec2 uv, float a) {
  if (u_outlineRadius <= 0.001) return 0.0;
  vec2 r = u_matteTexel * u_outlineRadius;
  float mx = a;
  mx = max(mx, rawAlpha(uv + vec2(r.x, 0.0)));
  mx = max(mx, rawAlpha(uv + vec2(-r.x, 0.0)));
  mx = max(mx, rawAlpha(uv + vec2(0.0, r.y)));
  mx = max(mx, rawAlpha(uv + vec2(0.0, -r.y)));
  mx = max(mx, rawAlpha(uv + r));
  mx = max(mx, rawAlpha(uv - r));
  mx = max(mx, rawAlpha(uv + vec2(r.x, -r.y)));
  mx = max(mx, rawAlpha(uv + vec2(-r.x, r.y)));
  return clamp(mx - a, 0.0, 1.0);
}

vec3 blurredBackground(vec2 uv) {
  if (u_blurRadius <= 0.001) return texture(u_camera, uv).rgb;
  // u_blur holds the horizontal pass; this is the vertical half of a
  // separable Gaussian, so the cost stays linear in radius.
  vec2 d = vec2(0.0, u_outTexel.y * u_blurRadius);
  vec3 sum = texture(u_blur, uv).rgb * 0.28;
  sum += texture(u_blur, uv + d).rgb * 0.18;
  sum += texture(u_blur, uv - d).rgb * 0.18;
  sum += texture(u_blur, uv + d * 2.0).rgb * 0.10;
  sum += texture(u_blur, uv - d * 2.0).rgb * 0.10;
  sum += texture(u_blur, uv + d * 3.0).rgb * 0.08;
  sum += texture(u_blur, uv - d * 3.0).rgb * 0.08;
  return sum;
}

void main() {
  float a = softAlpha(v_uv);
  float outline = silhouette(v_uv, a);
  vec3 sharp = texture(u_camera, v_uv).rgb;
  // Dilation covers only the area outside the original silhouette. The
  // browser expects straight alpha, Metal blends this same layer premultiplied.
  float coverage = a + outline;
  vec3 person = sharp * a + u_outlineColor * outline;
  if (u_mode == 2) {
    vec3 background = blurredBackground(v_uv);
    outColor = vec4(person + background * (1.0 - coverage), 1.0);
  } else {
    // cutout and virtual both leave the canvas transparent outside the person;
    // the canvas' own CSS background paints the virtual wallpaper behind it.
    outColor = vec4(person / max(coverage, 1e-6), coverage);
  }
}
`;

const BLUR_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_source;
uniform vec2 u_outTexel;
uniform float u_blurRadius;
out vec4 outColor;
void main() {
  vec3 center = texture(u_source, v_uv).rgb;
  if (u_blurRadius <= 0.001) {
    outColor = vec4(center, 1.0);
    return;
  }
  vec2 d = vec2(u_outTexel.x * u_blurRadius, 0.0);
  vec3 sum = center * 0.28;
  sum += texture(u_source, v_uv + d).rgb * 0.18;
  sum += texture(u_source, v_uv - d).rgb * 0.18;
  sum += texture(u_source, v_uv + d * 2.0).rgb * 0.10;
  sum += texture(u_source, v_uv - d * 2.0).rgb * 0.10;
  sum += texture(u_source, v_uv + d * 3.0).rgb * 0.08;
  sum += texture(u_source, v_uv - d * 3.0).rgb * 0.08;
  outColor = vec4(sum, 1.0);
}
`;

function compile(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
	const shader = gl.createShader(type);
	if (!shader) throw new Error("WebGL2 shader allocation failed");
	gl.shaderSource(shader, source);
	gl.compileShader(shader);
	if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
		const log = gl.getShaderInfoLog(shader) ?? "unknown compile error";
		gl.deleteShader(shader);
		throw new Error(`WebGL2 shader compile failed: ${log}`);
	}
	return shader;
}

function link(gl: WebGL2RenderingContext, fragmentSource: string): WebGLProgram {
	const vs = compile(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
	const fs = compile(gl, gl.FRAGMENT_SHADER, fragmentSource);
	const program = gl.createProgram();
	if (!program) throw new Error("WebGL2 program allocation failed");
	gl.attachShader(program, vs);
	gl.attachShader(program, fs);
	gl.linkProgram(program);
	gl.deleteShader(vs);
	gl.deleteShader(fs);
	if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
		const log = gl.getProgramInfoLog(program) ?? "unknown link error";
		gl.deleteProgram(program);
		throw new Error(`WebGL2 program link failed: ${log}`);
	}
	return program;
}

function createTexture(gl: WebGL2RenderingContext): WebGLTexture {
	const texture = gl.createTexture();
	if (!texture) throw new Error("WebGL2 texture allocation failed");
	gl.bindTexture(gl.TEXTURE_2D, texture);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
	return texture;
}

/** Normalised RGB triple for a canonical `#rrggbb` string. */
function outlineRgb(hex: string): [number, number, number] {
	const r = Number.parseInt(hex.slice(1, 3), 16) / 255;
	const g = Number.parseInt(hex.slice(3, 5), 16) / 255;
	const b = Number.parseInt(hex.slice(5, 7), 16) / 255;
	return [r, g, b];
}

export function PortraitCanvas({
	cameraVideo,
	matteSrc,
	params,
	className,
	style,
	onReady,
	onError,
}: PortraitCanvasProps) {
	const canvasRef = useRef<HTMLCanvasElement | null>(null);
	const matteRef = useRef<HTMLVideoElement | null>(null);
	const stateRef = useRef<GlState | null>(null);
	const paramsRef = useRef(params);
	const readyRef = useRef(onReady);
	readyRef.current = onReady;
	const errorRef = useRef(onError);
	const failedRef = useRef(false);
	paramsRef.current = params;
	errorRef.current = onError;

	// Mirror the camera video's transport onto the matte video. The camera is
	// the only clock; the matte is never allowed to lead it.
	useEffect(() => {
		if (!cameraVideo) return;
		const matte = matteRef.current;
		if (!matte) return;
		let frame = 0;
		let playRejected = false;
		const tick = () => {
			if (matte.readyState >= 2 && cameraVideo.readyState >= 2) {
				if (matte.playbackRate !== cameraVideo.playbackRate) {
					matte.playbackRate = cameraVideo.playbackRate;
				}
				const tolerance = cameraVideo.paused ? 0.05 : 0.15;
				if (!matte.seeking && Math.abs(matte.currentTime - cameraVideo.currentTime) > tolerance) {
					try {
						matte.currentTime = cameraVideo.currentTime;
					} catch {
						// video not seekable yet — the next tick retries
					}
				}
				if (!cameraVideo.paused && matte.paused && !playRejected) {
					void matte.play().catch(() => {
						playRejected = true;
					});
				} else if (cameraVideo.paused && !matte.paused) {
					matte.pause();
					playRejected = false;
				}
			}
			frame = requestAnimationFrame(tick);
		};
		frame = requestAnimationFrame(tick);
		return () => {
			cancelAnimationFrame(frame);
			matte.pause();
		};
	}, [cameraVideo]);

	useEffect(() => {
		const canvas = canvasRef.current;
		if (!canvas) return;
		const gl = canvas.getContext("webgl2", {
			alpha: true,
			antialias: false,
			premultipliedAlpha: false,
			preserveDrawingBuffer: false,
		});
		if (!gl) {
			errorRef.current?.();
			return;
		}

		let state: GlState;
		try {
			const composite = link(gl, COMPOSITE_FRAGMENT);
			const blur = link(gl, BLUR_FRAGMENT);
			const vao = gl.createVertexArray();
			const buffer = gl.createBuffer();
			if (!vao || !buffer) throw new Error("WebGL2 geometry allocation failed");
			gl.bindVertexArray(vao);
			gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
			gl.bufferData(
				gl.ARRAY_BUFFER,
				new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
				gl.STATIC_DRAW,
			);
			for (const program of [composite, blur]) {
				const location = gl.getAttribLocation(program, "a_pos");
				if (location >= 0) {
					gl.enableVertexAttribArray(location);
					gl.vertexAttribPointer(location, 2, gl.FLOAT, false, 0, 0);
				}
			}
			const cameraTex = createTexture(gl);
			const matteTex = createTexture(gl);
			const blurTex = createTexture(gl);
			const fbo = gl.createFramebuffer();
			if (!fbo) throw new Error("WebGL2 framebuffer allocation failed");
			state = {
				gl,
				composite,
				blur,
				vao,
				cameraTex,
				matteTex,
				blurTex,
				fbo,
				width: 0,
				height: 0,
			};
		} catch {
			errorRef.current?.();
			return;
		}
		stateRef.current = state;

		const fail = () => {
			if (!failedRef.current) {
				failedRef.current = true;
				errorRef.current?.();
			}
		};

		const resize = (width: number, height: number) => {
			if (width === state.width && height === state.height) return;
			state.width = width;
			state.height = height;
			canvas.width = width;
			canvas.height = height;
			gl.bindTexture(gl.TEXTURE_2D, state.blurTex);
			gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
		};

		let frame = 0;
		let ready = false;
		const draw = () => {
			const camera = cameraVideo;
			const matte = matteRef.current;
			const p = paramsRef.current;
			if (
				camera &&
				matte &&
				p.modeCode !== 0 &&
				camera.readyState >= 2 &&
				matte.readyState >= 2 &&
				camera.videoWidth > 0 &&
				camera.videoHeight > 0 &&
				matte.videoWidth > 0 &&
				matte.videoHeight > 0
			) {
				try {
					const scale = Math.min(1, 1920 / Math.max(camera.videoWidth, camera.videoHeight));
					const width = Math.max(1, Math.round(camera.videoWidth * scale));
					const height = Math.max(1, Math.round(camera.videoHeight * scale));
					resize(width, height);
					gl.viewport(0, 0, width, height);
					gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);

					gl.activeTexture(gl.TEXTURE0);
					gl.bindTexture(gl.TEXTURE_2D, state.cameraTex);
					gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, camera);
					gl.activeTexture(gl.TEXTURE1);
					gl.bindTexture(gl.TEXTURE_2D, state.matteTex);
					gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, matte);
					gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);

					gl.bindVertexArray(state.vao);
					if (p.modeCode === 2 && p.blurRadiusPx > 0) {
						gl.bindFramebuffer(gl.FRAMEBUFFER, state.fbo);
						gl.framebufferTexture2D(
							gl.FRAMEBUFFER,
							gl.COLOR_ATTACHMENT0,
							gl.TEXTURE_2D,
							state.blurTex,
							0,
						);
						// biome-ignore lint/correctness/useHookAtTopLevel: WebGL useProgram is not a React hook.
						gl.useProgram(state.blur);
						gl.uniform1i(gl.getUniformLocation(state.blur, "u_source"), 0);
						gl.uniform2f(gl.getUniformLocation(state.blur, "u_outTexel"), 1 / width, 1 / height);
						gl.uniform1f(gl.getUniformLocation(state.blur, "u_blurRadius"), p.blurRadiusPx);
						gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
						gl.bindFramebuffer(gl.FRAMEBUFFER, null);
					}

					// biome-ignore lint/correctness/useHookAtTopLevel: WebGL useProgram is not a React hook.
					gl.useProgram(state.composite);
					gl.uniform1i(gl.getUniformLocation(state.composite, "u_camera"), 0);
					gl.uniform1i(gl.getUniformLocation(state.composite, "u_matte"), 1);
					gl.uniform1i(gl.getUniformLocation(state.composite, "u_blur"), 2);
					gl.activeTexture(gl.TEXTURE2);
					gl.bindTexture(gl.TEXTURE_2D, state.blurTex);
					gl.uniform2f(
						gl.getUniformLocation(state.composite, "u_matteTexel"),
						1 / matte.videoWidth,
						1 / matte.videoHeight,
					);
					gl.uniform2f(gl.getUniformLocation(state.composite, "u_outTexel"), 1 / width, 1 / height);
					gl.uniform1i(gl.getUniformLocation(state.composite, "u_mode"), p.modeCode);
					gl.uniform1f(gl.getUniformLocation(state.composite, "u_feather"), p.edgeFeatherTexels);
					gl.uniform1f(
						gl.getUniformLocation(state.composite, "u_outlineRadius"),
						p.outlineRadiusTexels,
					);
					const [r, g, b] = outlineRgb(p.outlineColor);
					gl.uniform3f(gl.getUniformLocation(state.composite, "u_outlineColor"), r, g, b);
					gl.uniform1f(gl.getUniformLocation(state.composite, "u_blurRadius"), p.blurRadiusPx);
					gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
					if (!ready) {
						ready = true;
						readyRef.current?.();
					}
				} catch {
					fail();
				}
			}
			frame = requestAnimationFrame(draw);
		};
		frame = requestAnimationFrame(draw);

		return () => {
			cancelAnimationFrame(frame);
			gl.deleteProgram(state.composite);
			gl.deleteProgram(state.blur);
			gl.deleteVertexArray(state.vao);
			gl.deleteTexture(state.cameraTex);
			gl.deleteTexture(state.matteTex);
			gl.deleteTexture(state.blurTex);
			gl.deleteFramebuffer(state.fbo);
			stateRef.current = null;
		};
	}, [cameraVideo]);

	return (
		<>
			<video
				ref={matteRef}
				src={matteSrc}
				muted
				playsInline
				preload="auto"
				style={{ display: "none" }}
				onError={onError}
			/>
			<canvas ref={canvasRef} className={className} style={style} />
		</>
	);
}
