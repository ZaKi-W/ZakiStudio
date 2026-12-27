import * as THREE from "three";
import { box, type HeadMaskRig, makeRig, mat, oval } from "./headRigUtils";

// A fixed paper grain keeps preview and export identical. Mipmaps soften the
// fibres when the head is reduced to the size of a webcam overlay.
function kraftPaper() {
	const size = 128;
	const pixels = new Uint8Array(size * size * 4);
	let seed = 42;
	for (let i = 0; i < pixels.length; i += 4) {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		const tone = 223 + (seed >>> 27);
		pixels.set([tone, tone, tone, 255], i);
	}
	const grain = new THREE.DataTexture(pixels, size, size);
	grain.wrapS = grain.wrapT = THREE.RepeatWrapping;
	grain.repeat.set(2, 3);
	grain.generateMipmaps = true;
	grain.minFilter = THREE.LinearMipmapLinearFilter;
	grain.magFilter = THREE.LinearFilter;
	grain.needsUpdate = true;
	const paper = mat(0xe3ac72, 0.92);
	paper.map = grain;
	return paper;
}

// Follow the rounded edges of the carton with a single strip.
// The first and last rows form the serrated edges left by the dispenser.
function packingTape() {
	const rows: [number, number][] = [[0.34, -0.474]];
	for (const side of [-1, 1]) {
		for (let i = 0; i <= 8; i++) {
			const angle = ((side < 0 ? i : 8 - i) * Math.PI) / 16;
			rows.push([0.44 + Math.sin(angle) * 0.064, side * (0.41 + Math.cos(angle) * 0.064)]);
		}
	}
	rows.push([0.322, 0.474]);
	const geometry = new THREE.PlaneGeometry(0.19, 1, 16, rows.length - 1);
	const positions = geometry.attributes.position;
	for (let i = 0; i < positions.count; i++) {
		const row = Math.floor(i / 17);
		const [y, z] = rows[row];
		const cut = (row === 0 || row === rows.length - 1) && (i % 17) % 2 === 1;
		positions.setXYZ(i, positions.getX(i), y + (cut ? 0.011 : 0), z);
	}
	geometry.computeVertexNormals();
	return new THREE.Mesh(geometry, mat(0xffdf9b, 0.38));
}

// Bend a strip into a smile and interpolate its vertices toward an open mouth.
// The corners stay pinned while the lower lip drops.
function smilePatch() {
	const geometry = new THREE.PlaneGeometry(2, 2, 32, 1);
	const rest = geometry.attributes.position;
	const open = rest.clone();
	for (let i = 0; i < rest.count; i++) {
		const x = rest.getX(i);
		const curve = 1 - x * x;
		const y = rest.getY(i) * Math.sqrt(curve);
		rest.setXYZ(i, 0.14 * x, 0.019 * y - 0.048 * curve, 0);
		open.setXYZ(i, 0.14 * x, 0.115 * y - 0.082 * curve, 0);
	}
	geometry.morphAttributes.position = [open];
	return new THREE.Mesh(geometry, mat(0x412432, 0.88));
}

export function buildCardboardBoxRig(): HeadMaskRig {
	const root = new THREE.Group();
	const ink = mat(0x372434, 0.7);
	const button = mat(0x281e2b, 0.26);
	const glint = new THREE.MeshBasicMaterial({ color: 0xfffbef });
	const blush = mat(0xf58267);
	const print = mat(0xa9633b, 0.9);
	root.add(box(1.08, 1, 0.94, 0.06, kraftPaper()), packingTape());

	const crease = box(0.012, 0.003, 0.83, 0.001, mat(0xeabc76));
	crease.position.y = 0.505;
	root.add(crease);

	// Small postal label on one side and a pair of upright arrows on the other.
	const label = new THREE.Group();
	label.position.set(0.542, 0.055, 0.045);
	label.rotation.set(0, Math.PI / 2, -0.075, "YXZ");
	label.add(box(0.41, 0.29, 0.008, 0.004, mat(0xfff2cd)));
	const stamp = box(0.092, 0.078, 0.006, 0.003, blush);
	stamp.position.set(0.12, 0.075, 0.005);
	label.add(stamp);
	for (const [x, w] of [
		[-0.145, 0.03],
		[-0.095, 0.013],
		[-0.058, 0.025],
		[0, 0.045],
		[0.052, 0.012],
		[0.09, 0.025],
		[0.142, 0.035],
	]) {
		const bar = box(w, 0.093, 0.006, 0.002, ink);
		bar.position.set(x, -0.055, 0.005);
		label.add(bar);
	}
	const address = box(0.18, 0.03, 0.006, 0.003, print);
	address.position.set(-0.07, 0.068, 0.005);
	label.add(address);
	root.add(label);

	const arrow = new THREE.Shape();
	arrow.moveTo(-0.02, -0.1);
	arrow.lineTo(0.02, -0.1);
	arrow.lineTo(0.02, 0.03);
	arrow.lineTo(0.068, 0.03);
	arrow.lineTo(0, 0.11);
	arrow.lineTo(-0.068, 0.03);
	arrow.lineTo(-0.02, 0.03);
	const arrowGeometry = new THREE.ShapeGeometry(arrow);

	for (const side of [-1, 1]) {
		const mark = new THREE.Mesh(arrowGeometry, print);
		mark.position.set(-0.542, -0.23, 0.18 + side * 0.082);
		mark.rotation.y = -Math.PI / 2;
		root.add(mark);
	}

	function makeEye(side: number) {
		const eye = new THREE.Group();
		const pupil = oval(0.073, 0.095, 0.03, button);
		const shine = oval(0.019, 0.019, 0.007, glint);
		shine.position.set(-0.023, 0.035, 0.027);
		eye.add(pupil, shine);
		const brow = box(0.127, 0.034, 0.033, 0.016, ink);
		const cheek = oval(0.079, 0.037, 0.009, blush);
		cheek.position.set(side * 0.332, -0.067, 0.47);
		cheek.rotation.z = side * 0.16;
		root.add(eye, brow, cheek);
		return (blink: number, browHeight: number, lookX: number, lookY: number, smile: number) => {
			eye.position.set(side * 0.22 + lookX * 0.029, 0.06 + lookY * 0.02, 0.47);
			eye.scale.y = (1 - blink * 0.89) * (1 - smile * 0.12);
			brow.position.set(side * 0.224, 0.229 + browHeight * 0.045, 0.47);
			brow.rotation.z = side * (-0.12 + 0.32 * browHeight);
			cheek.position.y = -0.067 + smile * 0.018;
		};
	}
	const left = makeEye(-1);
	const right = makeEye(1);
	const mouth = smilePatch();
	const tongue = oval(0.075, 0.038, 0.004, mat(0xff8378));
	mouth.add(tongue);
	root.add(mouth);
	return makeRig(
		root,
		({ jaw, smile, pucker, blinkL, blinkR, browL, browR, browUp, lookX, lookY }) => {
			left(blinkL, browL + browUp, lookX, lookY, smile);
			right(blinkR, browR + browUp, lookX, lookY, smile);
			mouth.position.set(0, -0.098 + 0.024 * smile, 0.473);
			mouth.scale.x = 1 + 0.34 * smile - pucker * 0.56;
			const opening = Math.max(jaw, pucker * 0.42);
			if (mouth.morphTargetInfluences) mouth.morphTargetInfluences[0] = opening;
			tongue.visible = opening > 0.12;
			tongue.scale.set(Math.sqrt(opening), Math.max(opening, 0.01), 1);
			tongue.position.set(0, -0.048 - opening * 0.092, 0.003);
		},
	);
}
