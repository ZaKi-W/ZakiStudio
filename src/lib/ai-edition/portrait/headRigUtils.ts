import * as THREE from "three";
import { RoundedBoxGeometry } from "three/examples/jsm/geometries/RoundedBoxGeometry.js";

export interface HeadMaskRig {
	object: THREE.Object3D;
	applyBlendshapes: (blendshapes: Record<string, number>) => void;
	dispose: () => void;
}

export function mat(color: number, roughness = 0.68, metalness = 0) {
	return new THREE.MeshStandardMaterial({ color, roughness, metalness });
}

export function box(w: number, h: number, d: number, radius: number, material: THREE.Material) {
	const geometry =
		radius > 0 ? new RoundedBoxGeometry(w, h, d, 2, radius) : new THREE.BoxGeometry(w, h, d);
	return new THREE.Mesh(geometry, material);
}

export function oval(rx: number, ry: number, rz: number, material: THREE.Material) {
	return new THREE.Mesh(new THREE.SphereGeometry(1, 24, 16).scale(rx, ry, rz), material);
}

// Face tracking already smooths samples. Keep this mapping stateless so a seek
// and a sequential export at the same timestamp produce the same expression.
function readPose(weights: Record<string, number>) {
	const value = (key: string) => THREE.MathUtils.clamp(weights[key] || 0, 0, 1);
	const blink = (key: string) => THREE.MathUtils.smoothstep(value(key), 0.06, 0.82);
	const lookX =
		(value("eyeLookOutLeft") +
			value("eyeLookInRight") -
			value("eyeLookInLeft") -
			value("eyeLookOutRight")) /
		2;
	const lookY =
		(value("eyeLookUpLeft") +
			value("eyeLookUpRight") -
			value("eyeLookDownLeft") -
			value("eyeLookDownRight")) /
		2;
	const length = Math.max(1, Math.hypot(lookX, lookY));
	// MediaPipe labels the subject's sides. Rig L/R refer to screen space:
	// the subject's left eye (landmark 263) is on the positive X side.
	const smileL = value("mouthSmileRight");
	const smileR = value("mouthSmileLeft");
	return {
		lookX: lookX / length,
		lookY: lookY / length,
		blinkL: blink("eyeBlinkRight"),
		blinkR: blink("eyeBlinkLeft"),
		browL: value("browOuterUpRight") - value("browDownRight"),
		browR: value("browOuterUpLeft") - value("browDownLeft"),
		browUp: value("browInnerUp"),
		jaw: THREE.MathUtils.clamp((value("jawOpen") - 0.015) * 1.25, 0, 1),
		tongueOut: value("tongueOut"),
		squintL: value("eyeSquintRight"),
		squintR: value("eyeSquintLeft"),
		wideL: value("eyeWideRight"),
		wideR: value("eyeWideLeft"),
		smileL,
		smileR,
		smile: (smileL + smileR) / 2,
		frownL: value("mouthFrownRight"),
		frownR: value("mouthFrownLeft"),
		mouthX: value("mouthLeft") - value("mouthRight"),
		pucker: Math.max(value("mouthPucker"), value("mouthFunnel")),
	};
}

export type HeadPose = ReturnType<typeof readPose>;

export function makeRig(root: THREE.Group, animate: (pose: HeadPose) => void): HeadMaskRig {
	animate(readPose({}));
	return {
		object: root,
		applyBlendshapes(weights) {
			animate(readPose(weights));
		},
		dispose() {
			// Mirrored parts often share geometry, materials and texture maps.
			const resources = new Set<THREE.BufferGeometry | THREE.Material | THREE.Texture>();
			root.traverse((node) => {
				if (!(node instanceof THREE.Mesh)) return;
				if (node instanceof THREE.InstancedMesh) node.dispose();
				resources.add(node.geometry);
				for (const material of Array.isArray(node.material) ? node.material : [node.material]) {
					if (resources.has(material)) continue;
					resources.add(material);
					for (const property of Object.values(material)) {
						if (property instanceof THREE.Texture) resources.add(property);
					}
				}
			});
			for (const resource of resources) resource.dispose();
		},
	};
}
