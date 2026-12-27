import * as THREE from "three";
import { type HeadMaskRig, type HeadPose, makeRig, mat } from "./headRigUtils";
import { addLiddedEye } from "./liddedEye";

const { smoothstep, lerp } = THREE.MathUtils;
const GOLD = 0xffb323;
const HEIGHT = 0.565;
const bell = (t: number) => Math.exp(-t * t);
const section = (y: number) => Math.sqrt(Math.max(0, 1 - (y / HEIGHT) ** 2));
const width = (y: number) => section(y) * (0.468 + 0.086 * bell((y + 0.255) / 0.179));

// The lower rings sweep forward to form the chin. The same profile places
// the brows and eyelids on the recessed part of the face.
function profile(x: number, y: number, facing: number) {
	const side = Math.abs(x);
	const latitude = section(y);
	const base = 0.285 * Math.max(0, -y / HEIGHT) ** 6 + 0.51 * latitude * facing;
	if (facing <= 0) return base;
	const socket = bell((side - 0.245) / 0.129) * bell((y - 0.036) / 0.107);
	const ridge = bell((side - 0.241) / 0.148) * bell((y - 0.19) / 0.07);
	const bridge = bell(x / 0.139) * bell((y + 0.118) / 0.124);
	const snout = bell((y + 0.272) / 0.146) * bell((x / 0.295) ** 2);
	const lobes = bell((side - 0.089) / 0.135) * bell((y + 0.326) / 0.089);
	const chin = bell((y + 0.448) / 0.119);
	return (
		base +
		facing ** 2 *
			(-0.039 * socket +
				0.023 * ridge +
				0.055 * bridge +
				0.193 * snout +
				0.051 * lobes +
				0.111 * chin)
	);
}

function depthAt(x: number, y: number) {
	return profile(x, y, Math.sqrt(Math.max(0, 1 - (x / width(y)) ** 2)));
}

function makeHead(root: THREE.Group) {
	const columns = 128;
	const lower = 28;
	const throat = 6;
	const upper = 62;
	const rows = lower + throat + upper;
	const geometry = new THREE.PlaneGeometry(1, 1, columns, rows);
	const points = geometry.attributes.position;
	const colors = new THREE.BufferAttribute(new Float32Array(points.count * 3), 3);
	const gold = new THREE.Color(GOLD);
	const cream = new THREE.Color(0xffdda1);
	const inner = new THREE.Color(0x400f13);
	const tint = new THREE.Color();
	const seam = Math.asin(-0.319 / HEIGHT);
	const weights: Array<{
		i: number;
		side: number;
		lip: number;
		jaw: number;
		corner: number;
		move: number;
		radius: number;
	}> = [];

	// Duplicate the smile contour into upper and lower lip rings. The rings
	// between them recede into the head instead of painting a mouth on top.
	for (let row = 0; row <= rows; row++) {
		const top = (row - lower) / throat;
		const lip = THREE.MathUtils.clamp(top, 0, 1);
		const inside = top > 0 && top < 1;
		const angle =
			row <= lower
				? lerp(-Math.PI / 2, seam, row / lower)
				: lerp(seam, Math.PI / 2, Math.max(0, row - lower - throat) / upper);
		const y0 = HEIGHT * Math.sin(angle);
		const distance = y0 + 0.319;
		for (let col = 0; col <= columns; col++) {
			const i = (rows - row) * (columns + 1) + col;
			const u = (col * 2) / columns - 1;
			const theta = Math.PI * u * (0.5 + 0.5 * u * u);
			const front = Math.cos(theta);
			const side = Math.sin(theta);
			const edge = Math.abs(theta) / 0.77;
			const mask = 1 - smoothstep(edge, 0.98, 1.48);
			const line = -0.056 - 0.028 * bell((edge - 0.41) / 0.31) + 0.112 * Math.min(1, edge) ** 3;
			const bend = mask * bell(distance / 0.159) * smoothstep(y0, -HEIGHT, -0.444);
			const y = y0 + line * bend;
			const x = side * width(y);
			const fade = 1 - smoothstep(edge, 0.88, 1.08);
			const aperture = Math.max(0, 1 - edge ** 2);
			const crease = fade * bell(distance / 0.026);
			const dimple = bell((edge - 0.984) / 0.084) * bell(distance / 0.038);
			const groove = bell(x / 0.014) * bell((y + 0.337) / 0.049) * Math.max(0, front);
			const z =
				profile(x, y, front) -
				0.03 * crease -
				0.021 * dimple -
				0.01 * groove -
				(inside ? 0.115 * Math.sin(Math.PI * lip) * aperture : 0);
			points.setXYZ(i, x, y + (lip - 0.5) * 0.008 * aperture, z);

			const blaze = -0.147 + 0.044 * bell((Math.abs(x) - 0.153) / 0.079) - 0.043 * (x / 0.403) ** 4;
			const bib = smoothstep(blaze - y, -0.017, 0.014) * smoothstep(front, 0.302, 0.52);
			tint.lerpColors(gold, cream, bib);
			tint.multiplyScalar(1 - 0.43 * crease - 0.24 * dimple - 0.18 * groove);
			if (inside) tint.lerp(inner, fade);
			colors.setXYZ(i, tint.r, tint.g, tint.b);
			if ((mask > 0 || y0 <= -0.319) && y0 < -0.084) {
				const move = bend * (1 - smoothstep(y0, -0.19, -0.084));
				const jaw =
					aperture * move * (lip * 0.133 - 0.095) -
					(1 - lip) * 0.056 * smoothstep(-distance, 0, 0.21);
				weights.push({
					i,
					side: side < 0 ? -1 : 1,
					lip,
					jaw,
					corner: move * edge ** 1.7,
					move,
					radius: aperture,
				});
			}
		}
	}
	geometry.setAttribute("color", colors);
	geometry.computeVertexNormals();
	geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 0.86);
	const material = mat(0xffffff, 0.59);
	material.vertexColors = true;
	root.add(new THREE.Mesh(geometry, material));
	const rest = points.clone();
	return (pose: HeadPose, open: number) => {
		for (const { i, side, lip, jaw, corner, move, radius } of weights) {
			const grin = side < 0 ? pose.smileL - pose.frownL : pose.smileR - pose.frownR;
			const x = rest.getX(i);
			points.setXYZ(
				i,
				x + move * (0.045 * pose.mouthX - 0.235 * x * pose.pucker + 0.072 * x * pose.smile),
				rest.getY(i) +
					jaw * open +
					corner * 0.062 * grin +
					(lip - 0.5) * move * radius * 0.047 * pose.pucker,
				rest.getZ(i) + move * radius * (0.047 * pose.pucker - 0.054 * open * (1 - lip)),
			);
		}
		points.needsUpdate = true;
		geometry.computeVertexNormals();
	};
}

function makeEar(folded: boolean) {
	const geometry = new THREE.SphereGeometry(1, 48, 40);
	const p = geometry.attributes.position;
	const colors = new THREE.BufferAttribute(new Float32Array(p.count * 3), 3);
	const gold = new THREE.Color(GOLD);
	const inner = new THREE.Color(0xb95a09);
	const tint = new THREE.Color();
	for (let i = 0; i < p.count; i++) {
		const x = p.getX(i),
			y = p.getY(i),
			z = p.getZ(i);
		const t = (y + 1) / 2;
		const hollow = smoothstep(z, 0.37, 0.95);
		if (folded) {
			// Bend the long axis over the crown and turn the tip forward.
			const arch = Math.PI * t;
			const a = -1.19 + 2.43 * t;
			const span = -x * 0.104;
			p.setXYZ(
				i,
				0.354 * t + span * Math.sin(a),
				0.326 * Math.sin(arch) - 0.149 * t + span * Math.cos(a),
				z * (0.237 - 0.123 * t) + 0.259 * t,
			);
			tint.lerpColors(gold, inner, smoothstep(x, 0.13, 0.95));
		} else {
			p.setXYZ(
				i,
				-0.21 * t + x * (0.309 - 0.19 * t),
				0.504 * t + x * 0.045,
				0.113 * z - 0.139 * hollow,
			);
			tint.lerpColors(gold, inner, 0.72 * hollow);
		}
		colors.setXYZ(i, tint.r, tint.g, tint.b);
	}
	geometry.setAttribute("color", colors);
	geometry.computeVertexNormals();
	const material = mat(0xffffff, 0.62);
	material.vertexColors = true;
	const ear = new THREE.Mesh(geometry, material);
	ear.position.set(folded ? 0.316 : -0.314, folded ? 0.205 : 0.194, -0.052);
	return ear;
}

function makeNose() {
	const geometry = new THREE.SphereGeometry(1, 80, 56);
	const p = geometry.attributes.position;
	const colors = new THREE.BufferAttribute(new Float32Array(p.count * 3), 3);
	for (let i = 0; i < p.count; i++) {
		const x = p.getX(i),
			y = p.getY(i),
			z = p.getZ(i);
		const u = Math.abs(x);
		const cavity = bell((u - 0.45) / 0.173) * bell((y + 0.192) / 0.234);
		const slit = smoothstep(u, 0.42, 0.68) * bell((y + 0.39 - 0.36 * (u - 0.52)) / 0.074);
		const groove = bell(x / 0.023) * smoothstep(-y, 0.12, 0.44);
		const depth = (cavity + 0.54 * slit + 0.12 * groove) * smoothstep(z, 0, 0.39);
		p.setXYZ(i, 0.134 * x * (1 + 0.225 * y), 0.111 * y, 0.086 * z - 0.049 * depth);
		const shade = Math.max(0.04, 1 - 1.27 * depth);
		colors.setXYZ(i, shade, shade, shade);
	}
	geometry.computeVertexNormals();
	geometry.setAttribute("color", colors);
	const material = mat(0x342828, 0.424);
	material.vertexColors = true;
	return new THREE.Mesh(geometry, material);
}

function addSide(root: THREE.Group, side: number) {
	const ear = makeEar(side > 0);
	const eye = addLiddedEye(root, {
		side,
		x: side * 0.25,
		y: 0.026,
		radius: 0.112,
		depthAt,
		color: GOLD,
		openness: 0.368,
		tilt: 0.125,
		gazeX: 0.062,
		irisRatio: 0.59,
	});
	const geometry = new THREE.SphereGeometry(1, 32, 12);
	const brow = new THREE.Mesh(geometry, mat(0xb0620e, 0.69));
	const p = geometry.attributes.position;
	const rest = p.clone();
	root.add(brow, ear);
	return (pose: HeadPose) => {
		eye(pose);
		const lift = side < 0 ? pose.browL : pose.browR;
		ear.rotation.z = side * (0.068 * pose.jaw - 0.087 * lift);
		for (let i = 0; i < p.count; i++) {
			const u = side * rest.getX(i);
			const x = 0.251 * side + 0.121 * rest.getX(i);
			const y =
				0.206 +
				(side > 0 ? 0.049 : 0.021) -
				0.037 * u * u -
				0.012 * u +
				rest.getY(i) * 0.024 * (1 - 0.61 * u) +
				pose.browUp * 0.027 * (1 - u) +
				lift * 0.033 * (1 + u);
			p.setXYZ(i, x, y, depthAt(x, y) + 0.015 * rest.getZ(i));
		}
		p.needsUpdate = true;
		geometry.computeVertexNormals();
	};
}

export function buildDogRig(): HeadMaskRig {
	const root = new THREE.Group();
	const sculpt = makeHead(root);
	const left = addSide(root, -1);
	const right = addSide(root, 1);
	const nose = makeNose();
	nose.name = "nose";
	const geometry = new THREE.SphereGeometry(1, 32, 24);
	const p = geometry.attributes.position;
	for (let i = 0; i < p.count; i++) {
		const x = p.getX(i),
			y = p.getY(i),
			z = p.getZ(i);
		p.setXYZ(
			i,
			0.106 * x,
			0.125 * y,
			0.036 * z - 0.011 * bell(x / 0.113) * Math.max(0, z) - 0.024 * y * y,
		);
	}
	geometry.computeVertexNormals();
	const tongue = new THREE.Mesh(geometry, mat(0xf47d71, 0.42));
	tongue.name = "tongue";
	root.add(nose, tongue);
	return makeRig(root, (pose) => {
		const open = Math.max(pose.jaw, pose.tongueOut * 0.83);
		sculpt(pose, open);
		left(pose);
		right(pose);
		nose.position.set(0.011 * pose.mouthX, -0.211 + open * 0.011, 0.696 + 0.026 * pose.pucker);
		const pant = Math.max(pose.tongueOut, 0.77 * smoothstep(open, 0.21, 0.96));
		tongue.visible = pant > 0.01;
		tongue.scale.set(1 - 0.32 * pose.pucker, 0.2 + 0.8 * pant, 1);
		tongue.position.set(0.04 * pose.mouthX, -0.394 - 0.064 * pant, 0.499 + 0.083 * pant);
		tongue.rotation.set(-0.25, 0, (pose.smileR - pose.smileL) * 0.087);
	});
}
