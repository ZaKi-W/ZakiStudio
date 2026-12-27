import * as THREE from "three";
import { type HeadMaskRig, type HeadPose, makeRig, mat } from "./headRigUtils";
import { addLiddedEye } from "./liddedEye";

const SKIN = 0xada742;
const HEIGHT = 0.59;
const bell = (t: number) => Math.exp(-t * t);
const section = (y: number) => Math.sqrt(Math.max(0, 1 - (y / HEIGHT) ** 2));
const widthAt = (y: number) =>
	section(y) * (0.514 + 0.089 * bell((y + 0.263) / 0.19) + 0.031 * bell((y - 0.36) / 0.2));
const centerAt = (y: number) => -0.025 + 0.34 * (Math.max(0, -y) / HEIGHT) ** 4;

function socket(x: number, y: number) {
	return bell((Math.abs(x) - 0.295) / 0.151) * bell((y - 0.007) / 0.129);
}

// The bridge rolls forward into the beak while the jaw tucks back underneath.
function profile(x: number, y: number, facing: number) {
	const base = centerAt(y) + facing * section(y) * 0.535;
	if (facing <= 0) return base;
	const snout = 0.187 * bell(x / 0.276) * bell((y + 0.296) / 0.207);
	const cheek = 0.038 * bell((Math.abs(x) - 0.33) / 0.14) * bell((y + 0.207) / 0.15);
	const taper = THREE.MathUtils.smoothstep(section(y), 0, 0.5);
	return base + taper * facing * (snout + cheek - 0.041 * socket(x, y));
}

function depthAt(x: number, y: number) {
	return profile(x, y, Math.sqrt(Math.max(0, 1 - (x / widthAt(y)) ** 2)));
}

function surface(geometry: THREE.PlaneGeometry, colors: Float32Array, roughness: number) {
	geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
	geometry.computeVertexNormals();
	const material = mat(0xffffff, roughness);
	material.vertexColors = true;
	return new THREE.Mesh(geometry, material);
}

// A tilted dome with a rolled edge. Spherical Voronoi cells give the plates
// rounded bevels that remain part of the shell when the head turns.
function addShell(root: THREE.Group) {
	const rim = Math.acos(0.38);
	const poles = [new THREE.Vector3(0, 0, 1)];
	for (let i = 0; i < 6; i++) {
		const a = (i * Math.PI) / 3 + 0.15;
		poles.push(new THREE.Vector3(Math.cos(a), Math.sin(a), 0.81).normalize());
	}
	const geometry = new THREE.PlaneGeometry(1, 1, 112, 45);
	const vertices = geometry.attributes.position;
	const colors = new Float32Array(vertices.count * 3);
	const direction = new THREE.Vector3();
	const tilt = new THREE.Quaternion().setFromUnitVectors(
		new THREE.Vector3(0, 0, 1),
		new THREE.Vector3(0.43, 0.46, -0.8).normalize(),
	);
	const color = new THREE.Color(0x587520);
	for (let i = 0; i < vertices.count; i++) {
		const a = geometry.attributes.uv.getX(i) * Math.PI * 2;
		const row = Math.floor(i / 113);
		const b = rim * Math.min(row / 36, 1);
		direction.set(Math.sin(b) * Math.cos(a), Math.sin(b) * Math.sin(a), Math.cos(b));
		let first = -1;
		let second = -1;
		for (const pole of poles) {
			const distance = pole.dot(direction);
			second = Math.max(second, Math.min(first, distance));
			first = Math.max(first, distance);
		}
		const seam = bell((first - second) / 0.03);
		const edge = Math.min(1, Math.max(0, row - 36) / 8);
		const roll = Math.PI * edge;
		const radius =
			row === 45 ? 0.45 : edge > 0 ? 0.592 + 0.038 * Math.sin(roll) : 0.604 - 0.011 * seam;
		if (edge > 0) {
			const angle = rim + 0.067 * (1 - Math.cos(roll));
			direction.set(Math.sin(angle) * Math.cos(a), Math.sin(angle) * Math.sin(a), Math.cos(angle));
		}
		direction.applyQuaternion(tilt);
		vertices.setXYZ(i, radius * direction.x, radius * direction.y, radius * direction.z - 0.025);
		const shade = edge > 0 ? 0.77 + 0.27 * Math.sin(roll) : 1 - 0.29 * seam;
		colors.set([color.r * shade, color.g * shade, color.b * shade], i * 3);
	}
	root.add(surface(geometry, colors, 0.52));
}

// The lips share vertices with the cheeks and chin. Reserve closely spaced rows
// for the crease so the resting smirk opens into a recessed mouth without a decal.
function addFace(root: THREE.Group) {
	const columns = 128;
	const lip = 46;
	const rows = 73;
	const geometry = new THREE.PlaneGeometry(1, 1, columns, rows);
	const p = geometry.attributes.position;
	const colors = new Float32Array(p.count * 3);
	const skin = new THREE.Color(SKIN);
	const chin = new THREE.Color(0xf4da85);
	const inside = new THREE.Color(0x371d1c);
	const shade = new THREE.Color();
	const controls: {
		index: number;
		x: number;
		y: number;
		z: number;
		u: number;
		weight: number;
		lower: number;
		chinDrop: number;
	}[] = [];
	for (let col = 0; col <= columns; col++) {
		const theta = (col / columns - 0.5) * Math.PI * 2;
		const facing = Math.cos(theta);
		const u = Math.sin(theta) / 0.577;
		const t = THREE.MathUtils.clamp(u, -1, 1);
		const mask = Math.max(0, facing);
		const edge = facing > 0 ? THREE.MathUtils.smoothstep(1 - Math.abs(u), 0, 0.16) : 0;
		const arc = -0.384 - 0.032 * bell(t / 0.24) + 0.047 * t + 0.054 * t * t + 0.027 * t ** 5;
		const crease = -0.34 + (arc + 0.34) * THREE.MathUtils.smoothstep(mask, 0, 0.74);
		for (let row = 0; row <= rows; row++) {
			const index = row * (columns + 1) + col;
			const band = row - lip;
			let y: number;
			if (band < -3) {
				const angle = Math.acos((crease + 0.052) / HEIGHT);
				y = HEIGHT * Math.cos((angle * row) / (lip - 3));
			} else if (band > 3) {
				const angle = Math.acos(-(crease - 0.052) / HEIGHT);
				y = -HEIGHT * Math.cos((angle * (rows - row)) / (rows - lip - 3));
			} else {
				y = crease - Math.sign(band) * [0, 0.005, 0.021, 0.052][Math.abs(band)];
			}
			const x = widthAt(y) * Math.sin(theta);
			const pinch = edge * bell(band / 1.12);
			const dimple = mask * bell((Math.abs(u) - 1) / 0.089) * bell((y - crease) / 0.031);
			const z = profile(x, y, facing) - 0.025 * pinch - 0.031 * dimple;
			p.setXYZ(index, x, y, z);
			const boundary = -0.193 + 0.107 * bell(x / 0.214) + 0.057 * x;
			const cream =
				THREE.MathUtils.smoothstep(boundary - y, -0.014, 0.014) *
				THREE.MathUtils.smoothstep(
					mask + 0.43 * (-y - 0.2) + THREE.MathUtils.smoothstep(-y, 0.544, HEIGHT),
					0.38,
					0.47,
				);
			shade
				.copy(skin)
				.lerp(chin, cream)
				.multiplyScalar(1 - 0.23 * socket(x, y) - 0.28 * dimple);
			shade.lerp(inside, edge * (band === 0 ? 1 : Math.abs(band) === 1 ? 0.66 : 0));
			shade.toArray(colors, index * 3);
			const weight =
				THREE.MathUtils.smoothstep(mask, 0.39, 0.78) *
				(band > 0
					? 1 - THREE.MathUtils.smoothstep((crease - y) / (crease + HEIGHT), 0, 1)
					: THREE.MathUtils.smoothstep(0.188 - Math.abs(y - crease), 0, 0.17));
			const chinDrop = THREE.MathUtils.smoothstep(-y, 0.399, HEIGHT) * (1 - weight);
			if (weight > 0 || chinDrop > 0)
				controls.push({ index, x, y, z, u: t, weight, lower: Math.sign(band), chinDrop });
		}
	}
	const mesh = surface(geometry, colors, 0.73);
	geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 0.94);
	root.add(mesh);
	return (pose: HeadPose) => {
		for (const { index, x, y, z, u, weight, lower, chinDrop } of controls) {
			const corner = u < 0 ? pose.smileL - pose.frownL : pose.smileR - pose.frownR;
			const center = Math.max(0, 1 - u * u);
			const gap = (0.17 * pose.jaw + 0.063 * pose.pucker) * Math.sqrt(center);
			const dy = 0.078 * corner * u * u - gap * (0.26 + 0.5 * lower);
			p.setXYZ(
				index,
				x + weight * (pose.mouthX * 0.055 + x * (0.12 * pose.smile - 0.32 * pose.pucker)),
				y + weight * dy - chinDrop * (0.084 * pose.jaw + 0.033 * pose.pucker),
				z + weight * (0.047 * pose.pucker * center - (lower === 0 ? 0.42 * gap : 0)),
			);
		}
		p.needsUpdate = true;
		geometry.computeVertexNormals();
	};
}

export function buildTurtleRig(): HeadMaskRig {
	const root = new THREE.Group();
	const animateFace = addFace(root);
	addShell(root);
	const eyes = [-1, 1].map((side) =>
		addLiddedEye(root, {
			side,
			x: side * 0.292,
			y: side * 0.012 - 0.001,
			radius: 0.126,
			depthAt,
			color: SKIN,
			openness: 0.29,
			tilt: -0.041,
			gazeX: 0.225,
			irisRatio: 0.53,
		}),
	);
	const nostril = mat(0x4e4716, 0.89);
	for (const side of [-1, 1]) {
		const slit = new THREE.Mesh(
			new THREE.SphereGeometry(1, 16, 10).scale(0.009, 0.016, 0.009),
			nostril,
		);
		const x = side * 0.088;
		const y = -0.189 + side * 0.005;
		slit.name = "nostril";
		slit.position.set(x, y, depthAt(x, y) - 0.003);
		slit.rotation.set(0.48, side * 0.48, -side * 0.61, "YXZ");
		root.add(slit);
	}
	return makeRig(root, (pose) => {
		for (const eye of eyes) eye(pose);
		animateFace(pose);
	});
}
