import * as THREE from "three";
import { box, type HeadMaskRig, type HeadPose, makeRig, mat, oval } from "./headRigUtils";

function phosphor(color: number) {
	return new THREE.MeshBasicMaterial({ color });
}

// Keep the raster fixed to the glass. Mipmapping averages the rows at webcam size.
function crtGlass() {
	const pixels = new Uint8Array(64 * 64 * 4);
	for (let y = 0; y < 64; y++) {
		for (let x = 0; x < 64; x++) {
			const glow = Math.max(0, 1 - ((x - 31.5) / 35) ** 2 - ((y - 31.5) / 35) ** 2);
			const level = (y % 2 ? 0.68 : 1) * (0.36 + glow);
			pixels.set([3 + 3 * level, 4 + 16 * level, 6 + 16 * level, 255], (y * 64 + x) * 4);
		}
	}
	const map = new THREE.DataTexture(pixels, 64, 64);
	map.generateMipmaps = true;
	map.minFilter = THREE.LinearMipmapLinearFilter;
	map.magFilter = THREE.LinearFilter;
	map.needsUpdate = true;
	return new THREE.MeshBasicMaterial({ map });
}

function addEye(screen: THREE.Group, side: number, light: THREE.Material, dark: THREE.Material) {
	const eye = new THREE.Group();
	const x = side * 0.19;
	eye.position.set(x, 0.067, 0);
	const pupil = box(0.081, 0.09, 0.008, 0.003, dark);
	eye.add(box(0.236, 0.125, 0.009, 0.004, light), pupil);
	const brow = box(0.246, 0.029, 0.008, 0.004, light);
	screen.add(eye, brow);
	return (pose: HeadPose) => {
		const { lookX, lookY, browUp } = pose;
		const blink = side < 0 ? pose.blinkL : pose.blinkR;
		const squint = side < 0 ? pose.squintL : pose.squintR;
		const wide = side < 0 ? pose.wideL : pose.wideR;
		const lift = side < 0 ? pose.browL : pose.browR;
		const opening = 0.71 + side * 0.1 + wide * 0.54 - squint * 0.4;
		eye.scale.y = 0.09 + (1 - blink) * opening;
		pupil.visible = blink < 0.85;
		pupil.position.set(lookX * 0.07 - side * 0.01, lookY * 0.017, 0.008);
		brow.position.set(x, 0.176 + side * 0.016 + lift * 0.034 + browUp * 0.042, 0.008);
		brow.rotation.z = side * (0.13 + lift * 0.19 - browUp * 0.27);
	};
}

// A single strip folds into a lopsided grin. The signed corner heights follow
// each side of the mouth independently, including a one-sided sneer.
function addMouth(screen: THREE.Group, light: THREE.Material, dark: THREE.Material) {
	const mouth = new THREE.Group();
	const shape = new THREE.PlaneGeometry(2, 2, 24, 1);
	const positions = shape.attributes.position;
	const uv = shape.attributes.uv;
	const slit = new THREE.Mesh(shape, dark);
	slit.position.z = 0.004;
	const border = new THREE.Mesh(shape, light);
	const tongue = oval(0.079, 0.022, 0.003, phosphor(0xff536d));
	tongue.position.z = 0.008;
	mouth.add(border, slit, tongue);
	screen.add(mouth);
	return (pose: HeadPose) => {
		const { jaw, pucker, smile, mouthX } = pose;
		const opening = Math.max(jaw, pucker * 0.51);
		mouth.position.set(0.055 * mouthX, -0.113 - 0.042 * opening, 0);
		mouth.scale.x = 1 + 0.33 * smile - 0.61 * pucker;
		mouth.rotation.z = 0.09 * (pose.smileR - pose.frownR - pose.smileL + pose.frownL);
		for (let i = 0; i < positions.count; i++) {
			const u = uv.getX(i) * 2 - 1;
			const curl = u < 0 ? pose.smileL - pose.frownL : pose.smileR - pose.frownR;
			const half = 0.017 + 0.086 * opening * Math.sqrt(1 - u * u);
			const y = (uv.getY(i) * 2 - 1) * half + (0.067 * curl - 0.012) * u * u;
			positions.setXYZ(i, u * 0.172, y, 0);
		}
		positions.needsUpdate = true;
		slit.scale.set(0.9, opening * 0.81, 1);
		slit.visible = opening > 0.08;
		tongue.visible = opening > 0.32;
		tongue.scale.y = opening;
		tongue.position.y = -0.044 * opening;
	};
}

export function buildTvRig(): HeadMaskRig {
	const root = new THREE.Group();
	const bakelite = mat(0xe35728, 0.41);
	const charcoal = mat(0x282330, 0.47);
	const ivory = mat(0xffdb98, 0.4);
	const chrome = mat(0xb5c7cc, 0.27, 0.68);
	const light = phosphor(0x80ffb7);
	const dark = phosphor(0x081522);
	const red = phosphor(0xff315f);
	const shell = box(1.23, 0.96, 0.83, 0.096, bakelite);
	const bezel = box(0.983, 0.827, 0.15, 0.074, charcoal);
	bezel.position.set(-0.084, 0, 0.394);
	const glass = box(0.907, 0.749, 0.118, 0.058, crtGlass());
	glass.position.set(-0.084, 0, 0.429);
	const screen = new THREE.Group();
	screen.position.set(-0.084, 0, 0.494);
	root.add(shell, bezel, glass, screen);

	const socket = oval(0.12, 0.063, 0.11, charcoal);
	socket.position.y = 0.47;
	root.add(socket);
	const aerials = [-1, 1].map((side) => {
		const pivot = new THREE.Group();
		pivot.position.set(side * 0.036, 0.495, 0);
		const length = side < 0 ? 0.36 : 0.268;
		const rod = new THREE.Mesh(new THREE.CylinderGeometry(0.009, 0.014, length, 10), chrome);
		rod.position.y = length / 2;
		const tip = oval(0.025, 0.025, 0.025, ivory);
		tip.position.y = length;
		pivot.add(rod, tip);
		root.add(pivot);
		return pivot;
	});

	const dialPanel = box(0.155, 0.75, 0.054, 0.025, charcoal);
	dialPanel.position.set(0.495, 0, 0.409);
	root.add(dialPanel);
	const knobs = [0.269, 0.095].map((y) => {
		const knob = new THREE.Group();
		knob.position.set(0.495, y, 0.455);
		const dial = new THREE.Mesh(new THREE.CylinderGeometry(0.061, 0.065, 0.055, 24), ivory);
		dial.rotation.x = Math.PI / 2;
		const notch = box(0.016, 0.069, 0.01, 0.004, charcoal);
		notch.position.set(0, 0.017, 0.028);
		knob.add(dial, notch);
		root.add(knob);
		return knob;
	});
	const speaker = new THREE.InstancedMesh(new THREE.BoxGeometry(0.104, 0.013, 0.009), chrome, 8);
	for (let i = 0; i < 8; i++) {
		speaker.setMatrixAt(i, new THREE.Matrix4().makeTranslation(0.495, -0.041 - 0.03 * i, 0.437));
	}
	const led = oval(0.024, 0.024, 0.014, red);
	led.position.set(0.495, -0.31, 0.441);
	root.add(speaker, led);

	const left = addEye(screen, -1, light, dark);
	const right = addEye(screen, 1, light, dark);
	const mouth = addMouth(screen, light, dark);
	const bars = [red, phosphor(0x2beaff), phosphor(0xffe538)].map((color, i) => {
		const strip = box(0.21 + i * 0.042, 0.013, 0.004, 0, color);
		screen.add(strip);
		return strip;
	});
	return makeRig(root, (pose) => {
		left(pose);
		right(pose);
		mouth(pose);
		const interference = THREE.MathUtils.smoothstep(Math.max(pose.jaw, pose.smile), 0.33, 0.88);
		for (const [i, strip] of bars.entries()) {
			strip.visible = interference > 0;
			strip.scale.x = interference;
			strip.position.set(
				(i === 1 ? -1 : 1) * (0.23 - 0.06 * interference),
				i === 1 ? -0.282 : 0.281 + 0.018 * i,
				0.016,
			);
		}
		aerials[0].rotation.z = 0.68 + pose.browL * 0.19 - 0.15 * pose.jaw;
		aerials[1].rotation.z = -1.06 - pose.browR * 0.22 + 0.31 * pose.jaw;
		knobs[0].rotation.z = 0.65 + pose.lookX;
		knobs[1].rotation.z = -0.8 - pose.jaw * 2.4;
		led.scale.setScalar(0.78 + 0.46 * pose.jaw);
	});
}
