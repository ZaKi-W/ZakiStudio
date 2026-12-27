import * as THREE from "three";
import { box, type HeadMaskRig, type HeadPose, makeRig, mat, oval } from "./headRigUtils";

// A pale belly and staggered scallops wrap all the way around the fish.
function makeScales() {
	const geometry = new THREE.SphereGeometry(1, 128, 80);
	const points = geometry.attributes.position;
	const colors = new THREE.BufferAttribute(new Float32Array(points.count * 3), 3);
	const belly = new THREE.Color(0xffecbb);
	const back = new THREE.Color(0x106477);
	const side = new THREE.Color(0x65c5ac);
	const tint = new THREE.Color();
	for (let i = 0; i < points.count; ++i) {
		const x = points.getX(i);
		const y = points.getY(i);
		const z = points.getZ(i);
		const row = (1 + y) * 4;
		const column = Math.atan2(z, x) * (8 / Math.PI) + (Math.floor(row) % 2) * 0.5;
		const arc = (row % 1) - 2.3 * (column - Math.round(column)) ** 2;
		tint.lerpColors(side, back, THREE.MathUtils.smoothstep(y, 0, 0.98));
		tint.lerp(belly, 1 - THREE.MathUtils.smoothstep(y, -0.71, -0.02));
		const strength = THREE.MathUtils.smoothstep(Math.abs(x), 0.46, 0.82);
		tint.multiplyScalar(1 + 0.36 * strength * Math.exp(-90 * (arc - 0.25) ** 2));
		colors.setXYZ(i, tint.r, tint.g, tint.b);
	}
	geometry.setAttribute("color", colors);
	geometry.scale(0.578, 0.605, 0.52);
	const skin = mat(0xffffff, 0.42, 0.08);
	skin.vertexColors = true;
	return new THREE.Mesh(geometry, skin);
}

function addEye(root: THREE.Group, side: number) {
	const socket = new THREE.Group();
	socket.position.set(side * 0.238, 0.15, 0.425);
	socket.rotation.y = side * 0.16;
	root.add(socket);
	const bag = oval(0.207, 0.198, 0.142, mat(0x36636b));
	bag.position.y = -0.026;
	const eye = new THREE.Group();
	const white = oval(0.189, 0.187, 0.158, mat(0xfff3cc, 0.32));
	const iris = oval(0.067, 0.072, 0.028, mat(0xdf9634, 0.3));
	const pupil = oval(0.043, 0.051, 0.017, mat(0x180f22, 0.16));
	pupil.position.z = 0.022;
	const glint = oval(0.012, 0.014, 0.006, new THREE.MeshBasicMaterial({ color: 0xffffff }));
	glint.position.set(-0.014, 0.016, 0.037);
	iris.add(pupil, glint);
	// The upper lid is a rotating hemisphere, independent of the blink squeeze.
	const lid = new THREE.Mesh(
		new THREE.SphereGeometry(1, 32, 16, 0, Math.PI * 2, 0, Math.PI / 2).scale(0.198, 0.196, 0.201),
		mat(0x27868a, 0.51),
	);
	lid.material.side = THREE.DoubleSide;
	const brow = box(0.245, 0.038, 0.048, 0.017, mat(0x133c47));
	eye.add(white, iris, lid);
	socket.add(bag, eye, brow);
	return (pose: HeadPose) => {
		const left = side < 0;
		const blink = left ? pose.blinkL : pose.blinkR;
		const squint = left ? pose.squintL : pose.squintR;
		const wide = left ? pose.wideL : pose.wideR;
		const lift = left ? pose.browL : pose.browR;
		const x = pose.lookX * 0.093 + side * 0.009;
		const y = pose.lookY * 0.07 - 0.024;
		iris.position.set(x, y, 0.149 - 2.2 * (x * x + y * y));
		iris.rotation.set(-4 * y, 4 * x, 0);
		eye.scale.y = (1 - 0.93 * blink) * (1 - 0.31 * squint + 0.075 * wide);
		iris.visible = blink < 0.9;
		lid.rotation.x = -0.34 + 0.29 * squint - 0.78 * wide - 0.22 * pose.browUp - 0.14 * pose.lookY;
		brow.position.set(0, 0.177 + lift * 0.035 + pose.browUp * 0.04, 0.073);
		brow.rotation.z = side * (-0.16 + lift * 0.23 - pose.browUp * 0.31);
	};
}

function makeTie() {
	const tie = new THREE.Group();
	tie.position.set(0, -0.545, 0.283);
	const shirt = mat(0xfff8e6);
	for (const side of [-1, 1]) {
		const collar = box(0.255, 0.12, 0.11, 0.019, shirt);
		collar.position.set(0.125 * side, 0.017, 0);
		collar.rotation.z = side * 0.44;
		tie.add(collar);
	}
	const silk = mat(0xb52444, 0.38);
	const knot = box(0.115, 0.115, 0.085, 0.02, silk);
	knot.rotation.z = Math.PI / 4;
	knot.position.z = 0.081;
	const tail = box(0.119, 0.207, 0.042, 0.015, silk);
	tail.position.set(0, -0.129, 0.055);
	tie.add(knot, tail);
	const gold = mat(0xffc44d, 0.36, 0.22);
	for (const y of [-0.106, -0.172]) {
		const stripe = box(0.119, 0.022, 0.008, 0.003, gold);
		stripe.position.set(0, y, 0.076);
		stripe.rotation.z = 0.32;
		tie.add(stripe);
	}
	return tie;
}

export function buildFishRig(): HeadMaskRig {
	const root = new THREE.Group();
	const tie = makeTie();
	root.add(makeScales(), tie);
	const amber = mat(0xf7913b, 0.48);
	const orange = mat(0xd24f28, 0.52);
	const fins = [-1, 1].map((side) => {
		const fin = new THREE.Group();
		fin.position.set(side * 0.49, -0.017, 0);
		for (let i = 0; i < 3; ++i) {
			const ray = oval(0.19 - i * 0.024, 0.061, 0.054, i === 1 ? orange : amber);
			ray.position.set(side * (0.135 - i * 0.021), -0.057 * i, 0);
			ray.rotation.z = side * (0.17 - i * 0.31);
			fin.add(ray);
		}
		root.add(fin);
		return fin;
	});
	for (let i = 0; i < 3; ++i) {
		const crest = oval(0.056, 0.163, 0.128, i === 1 ? orange : amber);
		crest.rotation.z = -0.31 - i * 0.19;
		crest.position.set(0.031, 0.578 - i * 0.025, 0.092 - i * 0.155);
		root.add(crest);
	}
	const left = addEye(root, -1);
	const right = addEye(root, 1);
	const mouth = new THREE.Group();
	root.add(mouth);
	const inside = oval(0.205, 0.113, 0.061, mat(0x44152a));
	const tongue = oval(0.114, 0.033, 0.019, mat(0xff7480, 0.39));
	const lip = mat(0xf16844, 0.31);
	const top = oval(0.241, 0.048, 0.081, lip);
	const bottom = oval(0.248, 0.058, 0.086, lip);
	mouth.add(inside, tongue, top, bottom);
	return makeRig(root, (pose) => {
		left(pose);
		right(pose);
		const { jaw, pucker, smile, mouthX } = pose;
		const l = pose.smileL - pose.frownL;
		const r = pose.smileR - pose.frownR;
		const opening = jaw * 0.147 + pucker * 0.046;
		mouth.position.set(0.047 * mouthX, -0.161 + 0.019 * (l + r), 0.492 + 0.044 * pucker);
		mouth.rotation.z = (r - l) * 0.17;
		mouth.scale.x = 1 + 0.21 * smile - 0.48 * pucker;
		top.position.set(0, 0.039 + opening * 0.15, 0.027);
		bottom.position.set(0, -0.043 - opening * 0.85, 0.029 - 0.046 * jaw);
		inside.position.set(0, -opening * 0.35, -0.008);
		inside.scale.y = (0.03 + opening * 0.52) / 0.113;
		tongue.position.set(0, -0.012 - opening * 0.63, 0.044);
		tongue.scale.y = jaw;
		tongue.visible = jaw > 0.18;
		tie.rotation.z = -0.18 + jaw * 0.22 + mouthX * 0.09;
		fins[0].rotation.z = 0.2 - jaw * 0.44 - pose.browL * 0.25;
		fins[1].rotation.z = -0.2 + jaw * 0.44 + pose.browR * 0.25;
	});
}
