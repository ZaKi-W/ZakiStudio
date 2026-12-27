import * as THREE from "three";
import { type HeadPose, mat } from "./headRigUtils";

interface EyeOptions {
	side: number;
	x: number;
	y: number;
	radius: number;
	depthAt: (x: number, y: number) => number;
	color: number;
	openness: number;
	tilt: number;
	gazeX: number;
	irisRatio: number;
}

// Paint the iris in eye space. The UVs follow the cornea as the lids move,
// keeping the pupil round even when only a sliver of the eye is exposed.
let irisPixels: Uint8Array | undefined;
function paintIris(size: number) {
	const pixels = new Uint8Array(size * size * 4);
	const white = new THREE.Color(0xfff1d9);
	const edge = new THREE.Color(0x381608);
	const honey = new THREE.Color(0xc17229);
	const pupil = new THREE.Color(0x160e0c);
	const glint = new THREE.Color(0xffffff);
	const c = new THREE.Color();
	const { smoothstep } = THREE.MathUtils;
	for (let i = 0; i < size * size; i++) {
		const u = (((i % size) + 0.5) / size) * 4 - 2;
		const v = ((Math.floor(i / size) + 0.5) / size) * 4 - 2;
		const r = Math.hypot(u, v);
		c.lerpColors(honey, edge, 0.7 * smoothstep(v, -0.7, 0.55) + 0.3 * smoothstep(r, 0.76, 0.95));
		c.lerp(edge, smoothstep(r, 0.88, 0.99)).lerp(white, smoothstep(r, 0.98, 1.02));
		c.lerp(pupil, 1 - smoothstep(r, 0.54, 0.61));
		c.lerp(glint, 1 - smoothstep(Math.hypot(u + 0.19, v - 0.29), 0.135, 0.175));
		c.convertLinearToSRGB();
		pixels[4 * i] = Math.round(c.r * 255);
		pixels[4 * i + 1] = Math.round(c.g * 255);
		pixels[4 * i + 2] = Math.round(c.b * 255);
		pixels[4 * i + 3] = 255;
	}
	return pixels;
}

function irisMap() {
	const size = 192;
	irisPixels ??= paintIris(size);
	const map = new THREE.DataTexture(irisPixels, size, size);
	map.colorSpace = THREE.SRGBColorSpace;
	map.generateMipmaps = true;
	map.minFilter = THREE.LinearMipmapLinearFilter;
	map.magFilter = THREE.LinearFilter;
	map.needsUpdate = true;
	return map;
}

const columns = 36;
const rows = 10;
export function addLiddedEye(root: THREE.Group, options: EyeOptions) {
	const { side, x, y, radius: r, depthAt, color, openness, tilt, gazeX, irisRatio } = options;
	const left = side < 0;
	const eyeMat = mat(0xffffff, 0.29);
	eyeMat.map = irisMap();
	const skin = mat(color, 0.71);
	skin.vertexColors = true;
	const base = new THREE.Color(color);
	const lash = base.clone().multiplyScalar(0.083);
	function patch(material: THREE.Material) {
		const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1, columns, rows), material);
		mesh.geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(x, y, depthAt(x, y)), r * 3);
		root.add(mesh);
		return mesh;
	}
	const eyeball = patch(eyeMat);
	eyeball.name = left ? "eye-left" : "eye-right";
	const eye = eyeball.geometry;
	const lids = [1, -1].map((sign) => {
		const geometry = patch(skin).geometry;
		const colors = new THREE.BufferAttribute(
			new Float32Array(geometry.attributes.position.count * 3),
			3,
		);
		const shade = new THREE.Color();
		for (let row = 0; row <= rows; row++) {
			shade.copy(base);
			if (row === 0) shade.lerp(lash, sign === 1 ? 1 : 0.42);
			if (row === 1 && sign === 1) shade.lerp(lash, 0.85);
			for (let j = 0; j <= columns; j++)
				colors.setXYZ((sign > 0 ? rows - row : row) * (columns + 1) + j, shade.r, shade.g, shade.b);
		}
		geometry.setAttribute("color", colors);
		return { sign, geometry };
	});
	// Cache the underlying face profile at the fixed outer edge of each lid.
	const samples = Array.from({ length: columns + 1 }, (_, j) => {
		const angle = Math.PI * (j / columns - 0.5);
		const u = Math.sin(angle);
		const arc = Math.cos(angle);
		const px = x + r * u;
		const py = y + tilt * side * u * r;
		const z = depthAt(px, py);
		const slope = (depthAt(px, py + 0.2 * r) - depthAt(px, py - 0.2 * r)) / (0.4 * r);
		const outerX = x + 1.24 * r * u;
		const outerY = 1.04 * r * arc;
		return {
			u,
			arc,
			px,
			py,
			z,
			slope,
			outerX,
			outerY,
			upper: depthAt(outerX, py + outerY),
			lower: depthAt(outerX, py - outerY),
		};
	});
	return (pose: HeadPose) => {
		const blink = left ? pose.blinkL : pose.blinkR;
		const wide = left ? pose.wideL : pose.wideR;
		const squint = left ? pose.squintL : pose.squintR;
		const lift = left ? pose.browL : pose.browR;
		const smile = left ? pose.smileL : pose.smileR;
		const gap =
			(1 - blink) *
			THREE.MathUtils.clamp(
				openness + 0.41 * wide - 0.21 * squint - 0.064 * smile + 0.09 * lift + 0.08 * pose.browUp,
				0.052,
				0.74,
			);
		const gaze = gazeX + 0.43 * pose.lookX - side * 0.035;
		const vertical = 0.33 * pose.lookY;
		eyeball.visible = gap > 0.002;
		for (let j = 0; j <= columns; j++) {
			const { u, arc, px, py, z, slope, outerX, outerY, upper, lower } = samples[j];
			const mid =
				arc *
				(0.072 * pose.lookY + 0.055 * lift + 0.05 * smile - 0.065 * blink + 0.03 * pose.browUp);
			const half = gap * arc * (1 - 0.26 * u * u);
			const cornea = (v: number) => z + r * (slope * v + 0.042 + 0.365 * (1 - u * u - v * v));
			for (let row = 0; row <= rows; row++) {
				const i = row * (columns + 1) + j;
				const v = mid + half * (1 - (2 * row) / rows);
				eye.attributes.position.setXYZ(i, px, py + r * v, cornea(v));
				eye.attributes.uv.setXY(
					i,
					0.5 + (u - gaze) / (4 * irisRatio),
					0.5 + (v - vertical) / (4 * irisRatio),
				);
			}
			for (const { sign, geometry } of lids) {
				const v = mid + sign * half;
				const startZ = cornea(v);
				const endZ = (sign > 0 ? upper : lower) - 0.035 * r;
				for (let row = 0; row <= rows; row++) {
					const t = row === 0 ? 0 : row === 1 ? 0.034 : (row - 1) / (rows - 1);
					const index = (sign > 0 ? rows - row : row) * (columns + 1) + j;
					const bulge = arc * Math.sin(Math.PI * t) * (sign > 0 ? 0.15 : 0.078);
					geometry.attributes.position.setXYZ(
						index,
						px + (outerX - px) * t,
						py + v * r * (1 - t) + sign * outerY * t,
						startZ + (endZ - startZ) * t + r * bulge,
					);
				}
			}
		}
		eye.attributes.uv.needsUpdate = true;
		for (const geometry of [eye, lids[0].geometry, lids[1].geometry]) {
			geometry.attributes.position.needsUpdate = true;
			geometry.computeVertexNormals();
		}
	};
}
