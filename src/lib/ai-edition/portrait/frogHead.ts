import * as THREE from "three";
import { type HeadMaskRig, type HeadPose, makeRig, mat, oval } from "./headRigUtils";
import { addLiddedEye } from "./liddedEye";

const GREEN = 0x78bd2e;
const WIDTH = 0.637;
const CENTER = -0.052;
const bell = (t: number) => Math.exp(-t * t);
const { smoothstep, lerp } = THREE.MathUtils;
const section = (x: number) => Math.sqrt(Math.max(0, 1 - (x / WIDTH) ** 2));
const crown = (x: number) => 0.505 + 0.165 * bell((Math.abs(x) - 0.355) / 0.151);
const chin = 0.482;

// Sections run from the back of the skull over both eye ridges to the chin.
// The snout and the inset sockets are part of the same surface as the cheeks.
function depth(x: number, y: number, front: number) {
	const side = Math.abs(x);
	const socket = bell((side - 0.332) / 0.156) * bell((y - 0.212) / 0.155);
	const cheek = bell((side - 0.44) / 0.122) * bell((y + 0.055) / 0.126);
	const muzzle = bell((y + 0.107) / 0.192) * bell((x / 0.42) ** 2);
	const ridge = bell((side - 0.335) / 0.211) * bell((y - 0.302) / 0.18);
	const dimple = bell((side - 0.469) / 0.052) * bell((y + 0.106) / 0.052);
	const nostril = bell((side - 0.117) / 0.025) * bell((y + 0.012) / 0.028);
	return (
		0.565 * front +
		Math.max(0, front) *
			(0.146 * muzzle +
				0.073 * cheek +
				0.09 * ridge -
				0.048 * socket -
				0.082 * dimple -
				0.026 * nostril)
	);
}

function depthAt(x: number, y: number) {
	const t = (y - CENTER) / (y > CENTER ? crown(x) : chin);
	return depth(x, y, Math.sqrt(Math.max(0, section(x) ** 2 - t * t)));
}

function sculptHead(root: THREE.Group) {
	const columns = 144;
	const upper = 60;
	const inside = 8;
	const lower = 44;
	const geometry = new THREE.PlaneGeometry(1, 1, columns, upper + inside + lower);
	const p = geometry.attributes.position;
	const colors = new THREE.BufferAttribute(new Float32Array(p.count * 3), 3);
	const green = new THREE.Color(GREEN);
	const cream = new THREE.Color(0xffdf98);
	const throat = new THREE.Color(0x310c14);
	const tint = new THREE.Color();

	// Relative offsets keep the corners attached to the cheeks while the jaw
	// opens. Three blends the same target weights on screen and during export.
	const targets = Array.from(
		{ length: 5 },
		() => new THREE.BufferAttribute(new Float32Array(p.count * 3), 3),
	);
	const [jaw, left, right, purse, shift] = targets;
	for (let j = 0; j <= columns; j++) {
		const x = WIDTH * Math.sin(Math.PI * (j / columns - 0.5));
		const a = section(x);
		const u = Math.min(1, Math.abs(x) / 0.479);
		const arc = Math.sqrt(1 - u * u);
		const line = -0.278 + 0.179 * u * u;
		const lip = Math.acos(THREE.MathUtils.clamp((line - CENTER) / (chin * a || 1), -1, 1));
		const corner = bell((Math.abs(x) - 0.438) / 0.154);
		for (let row = 0; row <= upper + inside + lower; row++) {
			const i = row * (columns + 1) + j;
			const f = THREE.MathUtils.clamp((row - upper) / inside, 0, 1);
			const angle =
				row < upper
					? lerp(-Math.PI / 2, lip, row / upper)
					: lerp(lip, Math.PI * 1.5, Math.max(0, row - upper - inside) / lower);
			const h = Math.cos(angle);
			const y = CENTER + a * h * (h > 0 ? crown(x) : chin);
			const front = a * Math.sin(angle);
			const face = smoothstep(front, 0, 0.33);
			const fold = bell((y - line) / 0.037) * face;
			const cheek = corner * bell((y - line) / 0.115) * face;
			const mouth = arc * bell((y - line) / 0.143) * face;
			const cave = arc * Math.sin(Math.PI * f);
			const z = depth(x, y, front) - fold * arc * 0.035 - cave * 0.052;
			p.setXYZ(i, x, y - 0.011 * mouth * f, z);
			const light = smoothstep(0.502 - Math.abs(x), 0, 0.048) * smoothstep(front, -0.08, 0.08);
			tint.copy(green).lerp(cream, light * f);
			tint.lerp(throat, Math.min(1, arc * 5) * smoothstep(Math.sin(Math.PI * f), 0, 0.38));
			tint.multiplyScalar(1 - 0.28 * fold * arc);
			colors.setXYZ(i, tint.r, tint.g, tint.b);

			const lowerWeight = f * arc * face * bell((y - line) / 0.207);
			jaw.setXYZ(
				i,
				0,
				0.055 * mouth * (1 - f) - 0.161 * lowerWeight,
				-0.049 * lowerWeight - 0.063 * cave,
			);
			(x < 0 ? left : right).setXYZ(i, Math.sign(x) * 0.024 * cheek, 0.065 * cheek, 0.027 * cheek);
			purse.setXYZ(
				i,
				-0.39 * x * (mouth + 0.54 * cheek),
				0.052 * mouth * (1 - 2 * f) - 0.045 * cheek,
				0.064 * mouth,
			);
			shift.setXYZ(i, 0.046 * (mouth + 0.56 * cheek), 0, 0);
		}
	}
	geometry.setAttribute("color", colors);
	geometry.computeVertexNormals();
	// Blend the lighting normals with each sculpt, including the inside of the jaw.
	const restNormals = geometry.attributes.normal;
	const deformed = new THREE.BufferGeometry();
	deformed.setIndex(geometry.index);
	const vertices = p.clone();
	deformed.setAttribute("position", vertices);
	geometry.morphAttributes.normal = targets.map((target) => {
		for (let i = 0; i < p.count; i++) {
			vertices.setXYZ(
				i,
				p.getX(i) + target.getX(i),
				p.getY(i) + target.getY(i),
				p.getZ(i) + target.getZ(i),
			);
		}
		deformed.computeVertexNormals();
		const normals = deformed.attributes.normal.clone();
		for (let i = 0; i < p.count; i++) {
			normals.setXYZ(
				i,
				normals.getX(i) - restNormals.getX(i),
				normals.getY(i) - restNormals.getY(i),
				normals.getZ(i) - restNormals.getZ(i),
			);
		}
		return normals;
	});
	geometry.morphTargetsRelative = true;
	geometry.morphAttributes.position = targets;
	geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 0.95);
	const skin = mat(0xffffff, 0.65);
	skin.vertexColors = true;
	const head = new THREE.Mesh(geometry, skin);
	root.add(head);
	return (pose: HeadPose) => {
		const weights = head.morphTargetInfluences!;
		weights[0] = pose.jaw;
		weights[1] = pose.smileL - pose.frownL;
		weights[2] = pose.smileR - pose.frownR;
		weights[3] = pose.pucker;
		weights[4] = pose.mouthX;
	};
}

export function buildFrogRig(): HeadMaskRig {
	const root = new THREE.Group();
	const face = sculptHead(root);
	const moss = mat(0x304918, 0.92);
	const eyes = [-1, 1].map((side) => {
		const x = side * 0.117;

		const nostril = oval(0.013, 0.021, 0.01, moss);
		nostril.name = "nostril";
		nostril.position.set(x, -0.012, depthAt(x, -0.012) + 0.003);
		nostril.rotation.z = -side * 0.54;
		root.add(nostril);
		return addLiddedEye(root, {
			side,
			x: side * 0.33,
			y: 0.205,
			radius: 0.159,
			depthAt,
			color: GREEN,
			openness: 0.258,
			tilt: -0.04,
			gazeX: 0.04,
			irisRatio: 0.53,
		});
	});
	return makeRig(root, (pose) => {
		face(pose);
		for (const eye of eyes) eye(pose);
	});
}
