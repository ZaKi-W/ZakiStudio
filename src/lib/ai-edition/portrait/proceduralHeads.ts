// High-personality TRUE 3D head rigs driven by ARKit 52 blendshapes:
// - Intentionally ugly-cute / meme 3D: Cardboard Box, Goofy Potato, Voxel Bro
// - High-craft stylized 3D: Mech Visor Helmet, Low-Poly Origami Fox, Google 3D Raccoon
// - Custom .glb / .vrm loader with smart head-region framing + custom 2D image loader.

import * as THREE from "three";
import type { HeadMaskPresetId } from "./headMaskConfig";

export interface HeadMaskRig {
	object: THREE.Object3D;
	applyBlendshapes: (blendshapes: Record<string, number>) => void;
	dispose: () => void;
}

function disposeObject3D(root: THREE.Object3D): void {
	root.traverse((node) => {
		if (node instanceof THREE.Mesh) {
			node.geometry?.dispose();
			const mats = Array.isArray(node.material) ? node.material : [node.material];
			for (const m of mats) {
				if (m) {
					const matWithMap = m as THREE.MeshStandardMaterial;
					matWithMap.map?.dispose();
					m.dispose();
				}
			}
		}
	});
}

function bs(map: Record<string, number>, key: string): number {
	return map[key] ?? 0;
}

function mat(
	color: number,
	roughness = 0.72,
	metalness = 0.04,
	flatShading = false,
): THREE.MeshStandardMaterial {
	return new THREE.MeshStandardMaterial({ color, roughness, metalness, flatShading });
}

// ─── 1. CARDBOARD BOX (纸箱套头 — 极致丑萌瓦楞纸箱 + 胶带 + 马克笔涂鸦五官) ────
function buildCardboardBoxRig(): HeadMaskRig {
	const root = new THREE.Group();

	const kraftMat = mat(0xc69663, 0.92, 0.0);
	const kraftDarkMat = mat(0xa87a4a, 0.94, 0.0);
	const tapeMat = new THREE.MeshStandardMaterial({
		color: 0xe6d29e,
		roughness: 0.42,
		metalness: 0.02,
		transparent: true,
		opacity: 0.88,
	});
	const markerMat = mat(0x18181b, 0.85, 0.0);

	// Slightly asymmetric cardboard box body
	const box = new THREE.Mesh(new THREE.BoxGeometry(1.08, 1.0, 0.98), kraftMat);
	box.rotation.z = 0.025; // Deliberately slightly crooked on the head!
	root.add(box);

	// Top flaps (slightly popped up at goofy angles)
	const flapGeo = new THREE.BoxGeometry(0.54, 0.03, 0.98);
	const leftFlap = new THREE.Mesh(flapGeo, kraftDarkMat);
	leftFlap.position.set(-0.27, 0.515, 0);
	leftFlap.rotation.z = 0.06;
	const rightFlap = new THREE.Mesh(flapGeo, kraftDarkMat);
	rightFlap.position.set(0.27, 0.515, 0);
	rightFlap.rotation.z = -0.04;
	root.add(leftFlap, rightFlap);

	// Packing tape strip across the top & front edge
	const topTape = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.018, 1.02), tapeMat);
	topTape.position.set(0.01, 0.528, 0);
	const frontTape = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.22, 0.015), tapeMat);
	frontTape.position.set(0.01, 0.41, 0.495);
	root.add(topTape, frontTape);

	// Side shipping label sticker (authentic delivery box detail!)
	const label = new THREE.Mesh(new THREE.BoxGeometry(0.012, 0.24, 0.34), mat(0xf8fafc, 0.85));
	label.position.set(0.545, 0.12, 0.08);
	const barcode = new THREE.Mesh(new THREE.BoxGeometry(0.016, 0.06, 0.24), markerMat);
	barcode.position.set(0.547, 0.07, 0.08);
	root.add(label, barcode);

	// Crude marker-drawn eyes (one slightly bigger than the other!)
	const leftEye = new THREE.Group();
	leftEye.position.set(-0.23, 0.11, 0.496);
	const leftRing = new THREE.Mesh(new THREE.TorusGeometry(0.1, 0.024, 10, 20), markerMat);
	const leftDot = new THREE.Mesh(new THREE.CylinderGeometry(0.036, 0.036, 0.02, 16), markerMat);
	leftDot.rotation.x = Math.PI / 2;
	leftEye.add(leftRing, leftDot);
	root.add(leftEye);

	const rightEye = new THREE.Group();
	rightEye.position.set(0.22, 0.13, 0.496);
	const rightRing = new THREE.Mesh(new THREE.TorusGeometry(0.085, 0.024, 10, 20), markerMat);
	const rightDot = new THREE.Mesh(new THREE.CylinderGeometry(0.034, 0.034, 0.02, 16), markerMat);
	rightDot.rotation.x = Math.PI / 2;
	rightEye.add(rightRing, rightDot);
	root.add(rightEye);

	// Wiggly thick marker eyebrows
	const leftBrow = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.042, 0.02), markerMat);
	leftBrow.position.set(-0.23, 0.28, 0.498);
	leftBrow.rotation.z = 0.12;
	const rightBrow = new THREE.Mesh(new THREE.BoxGeometry(0.21, 0.042, 0.02), markerMat);
	rightBrow.position.set(0.22, 0.29, 0.498);
	rightBrow.rotation.z = -0.15;
	root.add(leftBrow, rightBrow);

	// Red marker scribble blush
	const blushMat = mat(0xf43f5e, 0.8);
	const blushL = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.028, 0.015), blushMat);
	blushL.position.set(-0.34, -0.04, 0.495);
	blushL.rotation.z = -0.2;
	const blushR = blushL.clone();
	blushR.position.x = 0.34;
	blushR.rotation.z = 0.2;
	root.add(blushL, blushR);

	// Cut-out dark triangle/trapezoid mouth that opens wide!
	const mouthGroup = new THREE.Group();
	mouthGroup.position.set(0, -0.18, 0.495);
	const mouthHole = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.18, 0.02), mat(0x1c1410, 0.95));
	const teeth = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.04, 0.024), mat(0xfef9c3, 0.6));
	teeth.position.set(0, 0.06, 0.004);
	mouthGroup.add(mouthHole, teeth);
	root.add(mouthGroup);

	return {
		object: root,
		applyBlendshapes(blendshapes) {
			const blinkL = bs(blendshapes, "eyeBlinkLeft");
			const blinkR = bs(blendshapes, "eyeBlinkRight");
			leftEye.scale.y = Math.max(0.1, 1 - blinkL * 0.9);
			rightEye.scale.y = Math.max(0.1, 1 - blinkR * 0.9);

			const lookX =
				(bs(blendshapes, "eyeLookOutLeft") +
					bs(blendshapes, "eyeLookInRight") -
					bs(blendshapes, "eyeLookInLeft") -
					bs(blendshapes, "eyeLookOutRight")) *
				0.045;
			const lookY =
				(bs(blendshapes, "eyeLookUpLeft") +
					bs(blendshapes, "eyeLookUpRight") -
					bs(blendshapes, "eyeLookDownLeft") -
					bs(blendshapes, "eyeLookDownRight")) *
				0.035;
			leftDot.position.set(lookX, lookY, 0);
			rightDot.position.set(lookX, lookY, 0);

			const browUp = bs(blendshapes, "browInnerUp");
			const browL = bs(blendshapes, "browOuterUpLeft") - bs(blendshapes, "browDownLeft");
			const browR = bs(blendshapes, "browOuterUpRight") - bs(blendshapes, "browDownRight");
			leftBrow.position.y = 0.28 + browUp * 0.06 + browL * 0.05;
			rightBrow.position.y = 0.29 + browUp * 0.06 + browR * 0.05;
			leftBrow.rotation.z = 0.12 - browUp * 0.25 + browL * 0.25;
			rightBrow.rotation.z = -0.15 + browUp * 0.25 - browR * 0.25;

			const jaw = bs(blendshapes, "jawOpen");
			const smile = (bs(blendshapes, "mouthSmileLeft") + bs(blendshapes, "mouthSmileRight")) * 0.5;
			mouthGroup.scale.set(0.9 + smile * 0.35, Math.max(0.18, 0.2 + jaw * 1.4), 1);
			// Top flaps bounce slightly when talking loudly!
			leftFlap.rotation.z = 0.06 + jaw * 0.12;
			rightFlap.rotation.z = -0.04 - jaw * 0.1;
		},
		dispose() {
			disposeObject3D(root);
		},
	};
}

// ─── 2. GOOFY POTATO HEAD (丑萌土豆 — 凹凸不规则土豆 + 大小眼乱转 + 龅牙 + 头顶嫩芽) ─
function buildPotatoHeadRig(): HeadMaskRig {
	const root = new THREE.Group();

	// Lumpy asymmetric potato geometry (deterministic organic displacement!)
	const potatoGeo = new THREE.IcosahedronGeometry(0.56, 3);
	const pos = potatoGeo.attributes.position;
	for (let i = 0; i < pos.count; i++) {
		const x = pos.getX(i);
		const y = pos.getY(i);
		const z = pos.getZ(i);
		const lump =
			1 +
			0.09 * Math.sin(x * 5.2 + y * 3.1) +
			0.07 * Math.cos(y * 4.7 - z * 4.3) +
			0.05 * Math.sin(z * 6.0 + x * 2.5);
		// Slightly pear-shaped lumpy potato
		const pear = y < 0 ? 1.07 : 0.94;
		pos.setXYZ(i, x * lump * pear * 0.98, y * lump * 1.12, z * lump * 0.9);
	}
	potatoGeo.computeVertexNormals();
	const potato = new THREE.Mesh(potatoGeo, mat(0xc89a5b, 0.88, 0.02, true));
	root.add(potato);

	// Random potato freckles / spots
	const spotMat = mat(0x8c6239, 0.9);
	const spotCoords: Array<[number, number, number, number]> = [
		[-0.36, 0.24, 0.34, 0.045],
		[0.39, -0.18, 0.32, 0.055],
		[-0.28, -0.35, 0.38, 0.04],
		[0.32, 0.32, 0.31, 0.038],
	];
	for (const [sx, sy, sz, sr] of spotCoords) {
		const spot = new THREE.Mesh(new THREE.SphereGeometry(sr, 10, 10), spotMat);
		spot.position.set(sx, sy, sz);
		spot.scale.set(1, 0.8, 0.3);
		root.add(spot);
	}

	// Tiny green sprout leaf popping out the top!
	const sprout = new THREE.Group();
	sprout.position.set(0.06, 0.61, 0);
	const stem = new THREE.Mesh(
		new THREE.CylinderGeometry(0.018, 0.026, 0.18, 8),
		mat(0x4d7c0f, 0.7),
	);
	stem.position.y = 0.09;
	stem.rotation.z = -0.18;
	const leafL = new THREE.Mesh(
		new THREE.SphereGeometry(0.09, 12, 10),
		mat(0x65a30d, 0.65, 0, true),
	);
	leafL.scale.set(1.5, 0.45, 0.7);
	leafL.position.set(-0.08, 0.19, 0);
	leafL.rotation.z = 0.45;
	const leafR = leafL.clone();
	leafR.position.set(0.11, 0.21, 0);
	leafR.rotation.z = -0.5;
	sprout.add(stem, leafL, leafR);
	root.add(sprout);

	// Googly asymmetrical eyes (ONE HUGE, ONE TINY!)
	const makeGooglyEye = (x: number, y: number, r: number) => {
		const group = new THREE.Group();
		group.position.set(x, y, 0.49);
		const sclera = new THREE.Mesh(new THREE.SphereGeometry(r, 20, 18), mat(0xfefce8, 0.25));
		sclera.scale.set(1, 1.05, 0.65);
		const pupil = new THREE.Mesh(new THREE.SphereGeometry(r * 0.48, 16, 16), mat(0x09090b, 0.1));
		pupil.position.set(0, 0, r * 0.52);
		const shine = new THREE.Mesh(
			new THREE.SphereGeometry(r * 0.16, 10, 10),
			new THREE.MeshBasicMaterial({ color: 0xffffff }),
		);
		shine.position.set(r * 0.16, r * 0.18, r * 0.76);
		group.add(sclera, pupil, shine);
		return { group, pupil };
	};
	const leftEye = makeGooglyEye(-0.18, 0.13, 0.135); // HUGE left eye
	const rightEye = makeGooglyEye(0.2, 0.17, 0.082); // TINY right eye
	root.add(leftEye.group, rightEye.group);

	// Thick unibrow-ish crooked brows
	const browMat = mat(0x451a03, 0.85);
	const leftBrow = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.055, 0.05), browMat);
	leftBrow.position.set(-0.18, 0.31, 0.48);
	leftBrow.rotation.z = -0.18;
	const rightBrow = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.048, 0.05), browMat);
	rightBrow.position.set(0.2, 0.29, 0.48);
	rightBrow.rotation.z = 0.22;
	root.add(leftBrow, rightBrow);

	// Goofy lumpy nose
	const nose = new THREE.Mesh(new THREE.SphereGeometry(0.08, 12, 10), mat(0xb45309, 0.75, 0, true));
	nose.scale.set(1.3, 0.9, 1.1);
	nose.position.set(0.02, -0.02, 0.56);
	root.add(nose);

	// Giant goofy buck-tooth mouth!
	const mouthGroup = new THREE.Group();
	mouthGroup.position.set(0, -0.22, 0.49);
	mouthGroup.rotation.z = -0.06;
	const mouthBg = new THREE.Mesh(new THREE.SphereGeometry(0.19, 18, 14), mat(0x4c0519, 0.6));
	mouthBg.scale.set(1.45, 0.72, 0.42);
	const tooth1 = new THREE.Mesh(new THREE.BoxGeometry(0.075, 0.095, 0.04), mat(0xfef9c3, 0.35));
	tooth1.position.set(-0.045, 0.06, 0.07);
	tooth1.rotation.z = 0.08;
	const tooth2 = new THREE.Mesh(new THREE.BoxGeometry(0.065, 0.08, 0.04), mat(0xfef9c3, 0.35));
	tooth2.position.set(0.04, 0.065, 0.07);
	tooth2.rotation.z = -0.1;
	const tongue = new THREE.Mesh(new THREE.SphereGeometry(0.09, 14, 12), mat(0xf43f5e, 0.5));
	tongue.position.set(0.02, -0.055, 0.06);
	tongue.scale.set(1.2, 0.55, 0.5);
	mouthGroup.add(mouthBg, tooth1, tooth2, tongue);
	root.add(mouthGroup);

	return {
		object: root,
		applyBlendshapes(blendshapes) {
			const blinkL = bs(blendshapes, "eyeBlinkLeft");
			const blinkR = bs(blendshapes, "eyeBlinkRight");
			leftEye.group.scale.y = Math.max(0.08, 1 - blinkL * 0.92);
			rightEye.group.scale.y = Math.max(0.08, 1 - blinkR * 0.92);

			const lookX =
				(bs(blendshapes, "eyeLookOutLeft") +
					bs(blendshapes, "eyeLookInRight") -
					bs(blendshapes, "eyeLookInLeft") -
					bs(blendshapes, "eyeLookOutRight")) *
				0.06;
			const lookY =
				(bs(blendshapes, "eyeLookUpLeft") +
					bs(blendshapes, "eyeLookUpRight") -
					bs(blendshapes, "eyeLookDownLeft") -
					bs(blendshapes, "eyeLookDownRight")) *
				0.05;
			leftEye.pupil.position.set(lookX, lookY, 0.135 * 0.52);
			// Googly slight cross-eye offset on the tiny eye!
			rightEye.pupil.position.set(-lookX * 0.6, lookY * 1.1, 0.082 * 0.52);

			const browUp = bs(blendshapes, "browInnerUp");
			leftBrow.position.y = 0.31 + browUp * 0.07;
			rightBrow.position.y = 0.29 + browUp * 0.07;

			const jaw = bs(blendshapes, "jawOpen");
			const smile = (bs(blendshapes, "mouthSmileLeft") + bs(blendshapes, "mouthSmileRight")) * 0.5;
			mouthGroup.scale.set(0.9 + smile * 0.35, Math.max(0.25, 0.28 + jaw * 1.5), 1);
			// Sprout wiggles with jaw/brows!
			sprout.rotation.z = -0.05 + (jaw - browUp) * 0.35;
		},
		dispose() {
			disposeObject3D(root);
		},
	};
}

// ─── 3. VOXEL BRO (像素方块头 — Minecraft 极简体素风 + 翻盖大嘴) ─────────────
function buildVoxelBroRig(): HeadMaskRig {
	const root = new THREE.Group();

	const skinMat = mat(0xf5cba7, 0.78, 0.0);
	const hairMat = mat(0x1e293b, 0.85, 0.0);
	const glassesMat = mat(0x0f172a, 0.25, 0.3);
	const lensMat = new THREE.MeshStandardMaterial({
		color: 0x38bdf8,
		emissive: 0x0284c7,
		emissiveIntensity: 0.35,
		roughness: 0.15,
		metalness: 0.6,
	});

	// Upper head block (splits at jaw for hilarious flapping voxel talk!)
	const upperHead = new THREE.Group();
	const cranium = new THREE.Mesh(new THREE.BoxGeometry(0.98, 0.76, 0.96), skinMat);
	cranium.position.y = 0.12;
	upperHead.add(cranium);

	// Blocky pixel hair cap + stylish front tuft
	const hairTop = new THREE.Mesh(new THREE.BoxGeometry(1.04, 0.22, 1.02), hairMat);
	hairTop.position.set(0, 0.52, -0.01);
	const hairBack = new THREE.Mesh(new THREE.BoxGeometry(1.04, 0.62, 0.24), hairMat);
	hairBack.position.set(0, 0.18, -0.4);
	const tuft1 = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.14, 0.18), hairMat);
	tuft1.position.set(-0.22, 0.42, 0.48);
	const tuft2 = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.18, 0.18), hairMat);
	tuft2.position.set(0.18, 0.44, 0.48);
	upperHead.add(hairTop, hairBack, tuft1, tuft2);

	// Blocky ears
	const earGeo = new THREE.BoxGeometry(0.14, 0.22, 0.16);
	const earL = new THREE.Mesh(earGeo, skinMat);
	earL.position.set(-0.54, 0.06, 0);
	const earR = earL.clone();
	earR.position.x = 0.54;
	upperHead.add(earL, earR);

	// Pixel eyes behind cool blocky shades
	const eyeWhiteMat = mat(0xffffff, 0.4);
	const pupilMat = mat(0x09090b, 0.2);
	const leftEye = new THREE.Group();
	leftEye.position.set(-0.21, 0.1, 0.49);
	leftEye.add(new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.14, 0.02), eyeWhiteMat));
	const leftPupil = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.11, 0.03), pupilMat);
	leftEye.add(leftPupil);

	const rightEye = new THREE.Group();
	rightEye.position.set(0.21, 0.1, 0.49);
	rightEye.add(new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.14, 0.02), eyeWhiteMat));
	const rightPupil = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.11, 0.03), pupilMat);
	rightEye.add(rightPupil);
	upperHead.add(leftEye, rightEye);

	// Pixel eyebrows
	const leftBrow = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.06, 0.04), hairMat);
	leftBrow.position.set(-0.21, 0.24, 0.495);
	const rightBrow = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.06, 0.04), hairMat);
	rightBrow.position.set(0.21, 0.24, 0.495);
	upperHead.add(leftBrow, rightBrow);

	// Optional cool pixel glasses frame perched slightly low so eyes peek over!
	const frameBridge = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.05, 0.05), glassesMat);
	frameBridge.position.set(0, 0.08, 0.52);
	const lensL = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.13, 0.03), lensMat);
	lensL.position.set(-0.21, 0.05, 0.52);
	const lensR = lensL.clone();
	lensR.position.x = 0.21;
	upperHead.add(frameBridge, lensL, lensR);

	// Blocky nose
	const nose = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.14, 0.12), mat(0xe5b18a, 0.8));
	nose.position.set(0, -0.06, 0.5);
	upperHead.add(nose);

	root.add(upperHead);

	// Hinged lower jaw (flaps open like South Park / blocky puppet when speaking!)
	const jawPivot = new THREE.Group();
	jawPivot.position.set(0, -0.26, -0.35);
	const lowerJaw = new THREE.Mesh(new THREE.BoxGeometry(0.98, 0.24, 0.96), skinMat);
	lowerJaw.position.set(0, -0.12, 0.35);
	const mouthInterior = new THREE.Mesh(new THREE.BoxGeometry(0.86, 0.16, 0.84), mat(0x7f1d1d, 0.8));
	mouthInterior.position.set(0, -0.02, 0.35);
	jawPivot.add(lowerJaw, mouthInterior);
	root.add(jawPivot);

	return {
		object: root,
		applyBlendshapes(blendshapes) {
			const blinkL = bs(blendshapes, "eyeBlinkLeft");
			const blinkR = bs(blendshapes, "eyeBlinkRight");
			leftEye.scale.y = Math.max(0.1, 1 - blinkL * 0.9);
			rightEye.scale.y = Math.max(0.1, 1 - blinkR * 0.9);

			const lookX =
				(bs(blendshapes, "eyeLookOutLeft") +
					bs(blendshapes, "eyeLookInRight") -
					bs(blendshapes, "eyeLookInLeft") -
					bs(blendshapes, "eyeLookOutRight")) *
				0.04;
			leftPupil.position.x = lookX;
			rightPupil.position.x = lookX;

			const browUp = bs(blendshapes, "browInnerUp");
			leftBrow.position.y = 0.24 + browUp * 0.06;
			rightBrow.position.y = 0.24 + browUp * 0.06;

			const jaw = bs(blendshapes, "jawOpen");
			jawPivot.rotation.x = jaw * 0.55;
			upperHead.position.y = jaw * 0.04;
		},
		dispose() {
			disposeObject3D(root);
		},
	};
}

export async function createHeadMaskRig(
	preset: HeadMaskPresetId,
	_customSrc = "",
): Promise<HeadMaskRig> {
	switch (preset) {
		case "potato-head":
			return buildPotatoHeadRig();
		case "voxel-bro":
			return buildVoxelBroRig();
		default:
			return buildCardboardBoxRig();
	}
}
