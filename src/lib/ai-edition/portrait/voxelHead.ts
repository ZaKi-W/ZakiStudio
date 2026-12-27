import * as THREE from "three";
import { box, type HeadMaskRig, makeRig, mat } from "./headRigUtils";

// An open acetate rim keeps the whole eye visible even at a three-quarter angle.
function makeRim() {
	const rim = new THREE.Shape();
	rim.moveTo(-0.184, 0.126);
	rim.lineTo(0.184, 0.126);
	rim.lineTo(0.184, -0.074);
	rim.lineTo(0.132, -0.126);
	rim.lineTo(-0.132, -0.126);
	rim.lineTo(-0.184, -0.074);
	rim.closePath();
	const opening = new THREE.Path();
	opening.moveTo(-0.156, 0.094);
	opening.lineTo(-0.156, -0.066);
	opening.lineTo(-0.122, -0.1);
	opening.lineTo(0.122, -0.1);
	opening.lineTo(0.156, -0.066);
	opening.lineTo(0.156, 0.094);
	opening.closePath();
	rim.holes.push(opening);
	return new THREE.ExtrudeGeometry(rim, {
		depth: 0.032,
		bevelSegments: 2,
		bevelThickness: 0.006,
		bevelSize: 0.006,
	});
}

export function buildVoxelBroRig(): HeadMaskRig {
	const root = new THREE.Group();
	const peach = mat(0xffbf91);
	const apricot = mat(0xe99271);
	const ink = mat(0x19192e, 0.38);
	const hair = mat(0x292844, 0.56);
	const fringe = mat(0x424167, 0.49);
	const frames = mat(0x102332, 0.24, 0.16);
	const mint = mat(0x48e2c2, 0.32, 0.15);
	const cream = mat(0xfff6e7, 0.4);
	const glint = new THREE.MeshBasicMaterial({ color: 0xffffff });
	const plum = mat(0x481f35);

	function block(
		parent: THREE.Group,
		material: THREE.Material,
		size: [number, number, number],
		position: [number, number, number],
		radius = 0.012,
	) {
		const mesh = box(...size, radius, material);
		mesh.position.set(...position);
		parent.add(mesh);
		return mesh;
	}

	// The chin slides inside a solid upper shell; opening the mouth never exposes the video.
	block(root, peach, [0.98, 0.88, 0.92], [0, 0.04, 0], 0.055);
	const chin = block(root, peach, [0.952, 0.32, 0.894], [0, -0.348, 0], 0.056);
	block(root, hair, [1.045, 0.2, 0.978], [0, 0.47, -0.01], 0.038);
	block(root, ink, [1.028, 0.64, 0.285], [0, 0.172, -0.35], 0.032);
	block(root, hair, [0.96, 0.18, 0.16], [0, 0.425, 0.417], 0.022);
	block(root, fringe, [0.33, 0.23, 0.26], [-0.227, 0.472, 0.411], 0.021);
	block(root, hair, [0.37, 0.19, 0.39], [0.107, 0.56, 0.311], 0.025);
	block(root, fringe, [0.152, 0.124, 0.21], [0.349, 0.467, 0.414], 0.018);
	block(root, mint, [0.133, 0.032, 0.02], [-0.252, 0.465, 0.545], 0.006);
	block(root, mint, [0.055, 0.032, 0.02], [-0.353, 0.465, 0.545], 0.006);

	const rim = makeRim();
	block(root, frames, [0.112, 0.046, 0.038], [0, 0.08, 0.532]);
	const eyes = [-1, 1].map((side) => {
		const x = side * 0.217;
		block(root, peach, [0.154, 0.212, 0.163], [side * 0.53, -0.014, 0.01], 0.036);
		block(root, apricot, [0.036, 0.107, 0.082], [side * 0.596, -0.015, 0.022]);
		block(root, hair, [0.105, 0.36, 0.416], [side * 0.464, 0.277, 0.045], 0.019);
		block(root, frames, [0.039, 0.055, 0.586], [side * 0.536, 0.122, 0.242]);
		block(root, frames, [0.172, 0.072, 0.047], [side * 0.468, 0.122, 0.531]);
		block(root, mint, [0.055, 0.029, 0.02], [side * 0.473, 0.122, 0.557], 0.005);
		const frame = new THREE.Mesh(rim, frames);
		frame.position.set(x, 0.063, 0.516);
		root.add(frame);

		const brow = block(root, ink, [0.191, 0.042, 0.028], [x, 0.253, 0.466]);
		const eye = new THREE.Group();
		eye.position.set(x, 0.058, 0.466);
		root.add(eye);
		block(eye, cream, [0.231, 0.147, 0.026], [0, 0, 0], 0.012);
		const iris = new THREE.Group();
		eye.add(iris);
		block(iris, ink, [0.103, 0.122, 0.023], [0, 0, 0.018], 0.009);
		block(iris, glint, [0.037, 0.037, 0.009], [-0.023, 0.029, 0.031], 0.003);
		block(iris, mint, [0.037, 0.016, 0.009], [0.018, -0.038, 0.031], 0.003);
		block(root, apricot, [0.102, 0.038, 0.014], [0.337 * side, -0.134, 0.461], 0.005);
		return { eye, iris, brow, side };
	});
	block(root, apricot, [0.106, 0.099, 0.108], [0, -0.064, 0.482], 0.019);

	const mouth = new THREE.Group();
	root.add(mouth);
	block(mouth, plum, [0.259, 0.18, 0.042], [0, 0, 0], 0.019);
	const corners = [-1, 1].map((side) =>
		block(mouth, plum, [0.053, 0.133, 0.028], [0.148 * side, 0, 0.002], 0.01),
	);
	const teeth = block(mouth, cream, [0.209, 0.043, 0.016], [0, 0.054, 0.024], 0.007);
	const tongue = block(mouth, mat(0xff7381), [0.146, 0.04, 0.02], [0, -0.056, 0.021], 0.009);

	return makeRig(root, (pose) => {
		const { lookX, lookY, jaw, smile, pucker } = pose;
		for (const { eye, iris, brow, side } of eyes) {
			const blink = side < 0 ? pose.blinkL : pose.blinkR;
			const lift = side < 0 ? pose.browL : pose.browR;
			eye.scale.y = 1 - blink * 0.92;
			iris.position.set(lookX * 0.046 - side * 0.009, lookY * 0.012, 0);
			brow.position.y = 0.253 + pose.browUp * 0.032 + lift * 0.024;
			brow.rotation.z = side * (0.036 - pose.browUp * 0.17 + lift * 0.12);
		}
		chin.position.y = -0.348 - jaw * 0.065;
		mouth.position.set(0, -0.227 - jaw * 0.065, 0.46 + pucker * 0.009);
		mouth.scale.set(0.85 + smile * 0.35 - pucker * 0.42, 0.21 + jaw * 0.88 + pucker * 0.13, 1);
		for (const corner of corners) corner.position.y = 0.026 + smile * 0.046;
		teeth.scale.y = Math.min(1, jaw * 4 + smile);
		teeth.visible = teeth.scale.y > 0.15;
		tongue.visible = jaw > 0.18;
	});
}
