import * as THREE from "three";
import { type HeadMaskRig, type HeadPose, makeRig, mat, oval } from "./headRigUtils";

// Cross section from the base of the rubber bill, over its rolled edge and
// down into the throat. The dark end cap hides the shell at every jaw angle.
const BILL_PROFILE = [
	[0.83, 0.08, 0xff9a18],
	[1.04, 0.45, 0xff8013],
	[1.05, 0.52, 0xff7514],
	[1, 0.57, 0xff9031],
	[0.89, 0.603, 0xffae48],
	[0.78, 0.595, 0xff7020],
	[0.72, 0.575, 0xea4217],
	[0.69, 0.556, 0x881623],
	[0.58, 0.516, 0x3b0b20],
	[0.38, 0.5, 0x230e1b],
	[0, 0.495, 0x170b1a],
] as const;

function makeBill(root: THREE.Group) {
	const segments = 48;
	const geometry = new THREE.PlaneGeometry(1, 1, segments, BILL_PROFILE.length - 1);
	const positions = geometry.attributes.position;
	const colors = new THREE.BufferAttribute(new Float32Array(positions.count * 3), 3);
	const angles = Array.from({ length: segments + 1 }, (_, i) => {
		const theta = -(i / segments) * Math.PI * 2;
		return { x: Math.cos(theta), y: Math.sin(theta) };
	});
	for (const [row, [, , hex]] of BILL_PROFILE.entries()) {
		const color = new THREE.Color(hex);
		for (let j = 0; j <= segments; j++) {
			colors.setXYZ(row * (segments + 1) + j, color.r, color.g, color.b);
		}
	}
	geometry.setAttribute("color", colors);
	geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, -0.22, 0.45), 0.5);
	const rubber = mat(0xffffff, 0.39);
	rubber.vertexColors = true;
	const bill = new THREE.Mesh(geometry, rubber);
	const tongue = oval(0.092, 0.045, 0.028, mat(0xff5a62, 0.36));
	const nostril = mat(0x7c2f12);
	const nostrils = [-1, 1].map((side) => {
		const slit = oval(0.013, 0.024, 0.008, nostril);
		slit.rotation.z = side * 0.4;
		bill.add(slit);
		return slit;
	});
	bill.add(tongue);
	root.add(bill);

	return ({ jaw, pucker, smile, smileL, smileR, frownL, frownR, mouthX }: HeadPose) => {
		const width = 0.224 + 0.071 * smile - 0.078 * pucker - 0.023 * jaw;
		const height = 0.077 + 0.164 * jaw + 0.037 * pucker;
		const center = -0.151 - 0.103 * jaw;
		const protrusion = 0.057 * pucker;
		bill.position.x = 0.042 * mouthX;
		for (const [row, [radius, z]] of BILL_PROFILE.entries()) {
			for (let j = 0; j <= segments; j++) {
				const { x, y } = angles[j];
				const corner = x < 0 ? smileL - frownL : smileR - frownR;
				const lift = 0.073 * corner * x * x * radius;
				const aperture = row >= 6 ? 0.19 + 0.81 * Math.max(jaw, pucker, smile) : 1;
				positions.setXYZ(
					row * (segments + 1) + j,
					x * radius * width,
					center + y * radius * height * aperture + lift,
					z + (row === 0 ? 0 : protrusion) + 0.013 * y * radius,
				);
			}
		}
		positions.needsUpdate = true;
		geometry.computeVertexNormals();
		nostrils.forEach((slit, i) => {
			const side = i ? 1 : -1;
			const lift = i ? smileR - frownR : smileL - frownL;
			slit.position.set(
				side * 0.31 * width,
				center + 0.85 * height + lift * 0.008,
				0.616 + protrusion,
			);
			slit.scale.y = 0.42 + 0.45 * jaw;
		});
		tongue.visible = jaw > 0.17;
		tongue.scale.set(width * 4, jaw * 0.84, 1);
		tongue.position.set(0, center - height * (0.08 + 0.32 * jaw), 0.552 + protrusion);
	};
}

export function buildChickenRig(): HeadMaskRig {
	const root = new THREE.Group();
	const yellow = mat(0xffcf23, 0.48);
	const red = mat(0xde2029, 0.41);
	const ochre = mat(0xf69613, 0.55);
	const ink = mat(0x29182a, 0.26);
	const white = mat(0xfff9e8, 0.31);
	const shine = new THREE.MeshBasicMaterial({ color: 0xffffff });
	root.add(oval(0.556, 0.601, 0.468, yellow));

	const comb = new THREE.Group();
	comb.position.y = 0.485;
	for (const [x, y, z, tilt, h] of [
		[-0.131, 0.123, -0.03, 0.45, 0.165],
		[0, 0.177, 0, 0.12, 0.212],
		[0.134, 0.119, 0.012, -0.57, 0.152],
	]) {
		const crest = oval(0.093, h, 0.096, red);
		crest.rotation.z = tilt;
		crest.position.set(x, y, z);
		comb.add(crest);
	}
	root.add(comb);

	const sides = [-1, 1].map((side) => {
		const wattle = new THREE.Group();
		wattle.position.set(side * 0.114, -0.382, 0.249);
		const lobe = oval(0.111, 0.192, 0.083, red);
		lobe.position.y = -0.105;
		wattle.add(lobe);
		root.add(wattle);

		const eye = new THREE.Group();
		eye.position.set(side * 0.234, side < 0 ? 0.151 : 0.178, 0.379);
		const socket = oval(0.21, 0.21, 0.153, ochre);
		const globe = oval(0.181, 0.181, 0.181, white);
		globe.position.z = 0.043;
		const gaze = new THREE.Group();
		gaze.position.z = globe.position.z;
		const pupil = oval(0.055, 0.055, 0.017, ink);
		pupil.position.z = 0.176;
		const glint = oval(0.011, 0.011, 0.005, shine);
		glint.position.set(-0.014, 0.016, 0.191);
		gaze.add(pupil, glint);
		eye.add(socket, globe, gaze);
		const brow = oval(0.106, 0.024, 0.038, ink);
		root.add(eye, brow);
		const cheek = oval(0.122, 0.092, 0.082, yellow);
		cheek.position.set(side * 0.396, -0.112, 0.273);
		root.add(cheek);
		for (const [dx, dy] of [
			[0, 0.028],
			[-0.034, -0.013],
			[0.032, -0.021],
		]) {
			const dot = oval(0.011, 0.012, 0.008, ochre);
			dot.position.set(dx, dy, 0.075);
			cheek.add(dot);
		}
		return { eye, gaze, pupil, brow, wattle, side };
	});

	const animateBill = makeBill(root);
	return makeRig(root, (pose) => {
		const { jaw, browUp, lookX, lookY } = pose;
		comb.rotation.z = -0.12 - 0.27 * jaw + 0.15 * browUp;
		for (const { eye, gaze, pupil, brow, wattle, side } of sides) {
			const left = side < 0;
			const blink = left ? pose.blinkL : pose.blinkR;
			const squint = left ? pose.squintL : pose.squintR;
			const wide = left ? pose.wideL : pose.wideR;
			const lift = left ? pose.browL : pose.browR;
			const stretch = 1 + 0.105 * wide + 0.046 * jaw - 0.47 * squint;
			eye.scale.y = (1 - 0.94 * blink) * stretch;
			gaze.rotation.set(-lookY * 0.63, lookX * 0.7 - side * 0.125, 0, "YXZ");
			pupil.scale.setScalar(1 - 0.27 * jaw - 0.13 * wide);
			brow.position.set(
				eye.position.x,
				eye.position.y + Math.max(0.126, eye.scale.y * (0.186 + 0.016 * browUp + 0.017 * lift)),
				0.399 - 0.1 * blink,
			);
			brow.rotation.z = side * (0.23 + lift * 0.34 - 0.52 * browUp);
			wattle.rotation.z = side * (0.18 + 0.44 * jaw) + 0.11 * pose.mouthX;
			wattle.scale.y = 1 + 0.2 * jaw;
		}
		animateBill(pose);
	});
}
