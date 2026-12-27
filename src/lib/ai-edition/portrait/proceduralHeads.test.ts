import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";
import {
	DEFAULT_HEAD_MASK_PRESET,
	HEAD_MASK_PRESETS,
	type HeadMaskPresetId,
} from "./headMaskConfig";
import { makeRig, mat } from "./headRigUtils";
import { createHeadMaskRig } from "./proceduralHeads";

function poseState(root: THREE.Object3D) {
	root.updateMatrixWorld(true);
	const state: number[] = [];
	root.traverse((node) => {
		state.push(...node.matrixWorld.elements, Number(node.visible));
		if (!(node instanceof THREE.Mesh)) return;
		state.push(...(node.morphTargetInfluences ?? []));
		// Some rigs deform the mouth vertices directly.
		const { position, uv } = node.geometry.attributes;
		if (node.visible && uv instanceof THREE.BufferAttribute && uv.version > 0) {
			for (const value of uv.array) state.push(value);
		}
		if (node.visible && position instanceof THREE.BufferAttribute && position.version > 0) {
			for (const coordinate of position.array) state.push(coordinate);
		}
	});
	return state;
}

it("falls back to the default rig for unrecognized persisted presets", async () => {
	const fallback = await createHeadMaskRig("unknown" as HeadMaskPresetId);
	const expected = await createHeadMaskRig(DEFAULT_HEAD_MASK_PRESET);
	expect(poseState(fallback.object)).toEqual(poseState(expected.object));
	fallback.dispose();
	expected.dispose();
});

it("keeps one-sided expressions and outward gaze on the same side of a frontal face", () => {
	const animate = vi.fn();
	const rig = makeRig(new THREE.Group(), animate);
	rig.applyBlendshapes({
		eyeLookOutLeft: 1,
		eyeLookInRight: 1,
		eyeBlinkLeft: 1,
		browOuterUpLeft: 1,
		mouthSmileLeft: 1,
		mouthLeft: 1,
		eyeSquintRight: 1,
		mouthFrownRight: 1,
	});
	expect(animate).toHaveBeenLastCalledWith(
		expect.objectContaining({
			lookX: 1,
			blinkR: 1,
			browR: 1,
			smileR: 1,
			mouthX: 1,
			squintL: 1,
			frownL: 1,
		}),
	);
	rig.dispose();
});

describe.each(HEAD_MASK_PRESETS)("%s", (preset) => {
	it("animates the eyes and mouth and restores the initial pose after a seek", async () => {
		const rig = await createHeadMaskRig(preset);
		const neutral = poseState(rig.object);
		for (const channel of [
			"eyeBlinkLeft",
			"eyeBlinkRight",
			"jawOpen",
			"mouthSmileLeft",
			"mouthPucker",
			"eyeLookUpLeft",
		]) {
			rig.applyBlendshapes({ [channel]: 1 });
			expect(poseState(rig.object), channel).not.toEqual(neutral);
		}
		rig.applyBlendshapes({});
		expect(poseState(rig.object)).toEqual(neutral);
		rig.dispose();
	});

	it("fits the export crop even when rotated with an open jaw", async () => {
		const rig = await createHeadMaskRig(preset);
		const point = new THREE.Vector3();
		for (const open of [0, 1]) {
			rig.applyBlendshapes({
				jawOpen: open,
				browInnerUp: 1,
				mouthSmileLeft: 1,
				mouthSmileRight: 1,
			});
			rig.object.updateMatrixWorld(true);
			// A sphere bounds projected coordinates for every rotation about the anchor.
			let radius = 0;
			rig.object.traverseVisible((node) => {
				if (!(node instanceof THREE.Mesh)) return;
				for (let i = 0; i < node.geometry.attributes.position.count; i++) {
					node.getVertexPosition(i, point);
					radius = Math.max(radius, point.applyMatrix4(node.matrixWorld).length());
				}
			});
			expect(radius).toBeGreaterThan(0.5);
			expect(radius).toBeLessThanOrEqual(0.95);
		}
		rig.dispose();
	});
});

it("releases shared textures, materials and geometry once when switching presets", () => {
	const root = new THREE.Group();
	const paper = mat(0xffffff);
	paper.map = new THREE.Texture();
	const mesh = new THREE.Mesh(new THREE.BoxGeometry(), paper);
	const instances = new THREE.InstancedMesh(mesh.geometry, paper, 2);
	const disposeInstances = vi.spyOn(instances, "dispose");
	root.add(mesh, mesh.clone(), instances);
	const spies = [mesh.geometry, paper, paper.map].map((resource) => vi.spyOn(resource, "dispose"));
	makeRig(root, vi.fn()).dispose();
	expect(disposeInstances).toHaveBeenCalledOnce();
	for (const dispose of spies) expect(dispose).toHaveBeenCalledOnce();
});

describe.each([
	"office-fish",
	"no-signal",
	"screaming-chicken",
	"dog",
	"frog",
	"turtle",
	"shark",
] as const)("%s expression tracking", (preset) => {
	it("keeps left and right reactions independent", async () => {
		const rig = await createHeadMaskRig(preset);
		const pose = (channel: string) => {
			rig.applyBlendshapes({ [channel]: 0.75 });
			return poseState(rig.object);
		};
		for (const pair of ["eyeBlink", "eyeSquint", "eyeWide", "mouthSmile", "mouthFrown", "mouth"]) {
			expect(pose(pair + "Left"), pair).not.toEqual(pose(pair + "Right"));
		}
		expect(pose("eyeLookOutLeft")).not.toEqual(pose("eyeLookInLeft"));
		expect(pose("eyeLookUpLeft")).not.toEqual(pose("eyeLookDownLeft"));
		rig.dispose();
	});
});

describe.each(["frog", "dog", "turtle"] as const)("%s eyelids", (preset) => {
	it("opens the lids around the iris and closes just the blinking eye", async () => {
		const rig = await createHeadMaskRig(preset);
		const left = rig.object.getObjectByName("eye-left");
		const right = rig.object.getObjectByName("eye-right");
		if (!(left instanceof THREE.Mesh) || !(right instanceof THREE.Mesh))
			throw new Error("Missing eyes");
		const height = () => {
			left.geometry.computeBoundingBox();
			return left.geometry.boundingBox.getSize(new THREE.Vector3()).y;
		};
		rig.object.updateMatrixWorld(true);
		for (const eye of [left, right]) {
			const points = eye.geometry.attributes.position;
			const center = Math.floor(points.count / 2);
			const ray = new THREE.Raycaster(
				new THREE.Vector3(points.getX(center), points.getY(center), 2),
				new THREE.Vector3(0, 0, -1),
			);
			expect(ray.intersectObject(rig.object)[0]?.object.name).toBe(eye.name);
		}
		const rest = height();
		expect(rest).toBeGreaterThan(0);
		rig.applyBlendshapes({ eyeWideRight: 1 });
		expect(height()).toBeGreaterThan(rest);
		rig.applyBlendshapes({ eyeBlinkRight: 1 });
		expect(left.visible).toBe(false);
		expect(right.visible).toBe(true);
		rig.applyBlendshapes({});
		expect(left.visible).toBe(true);
		expect(height()).toBeCloseTo(rest);
		rig.dispose();
	});
});

function sharkMesh(root: THREE.Object3D, name: string) {
	const part = root.getObjectByName(name);
	if (!(part instanceof THREE.Mesh)) throw new Error(`Missing shark ${name}`);
	return part;
}

// Sample in the part's projected bounds. A single central ray can pass between
// individual teeth or hit a pupil highlight instead of the eye itself.
function sharkPart(root: THREE.Object3D, name: string) {
	const part = sharkMesh(root, name);
	const bounds = new THREE.Box3().setFromObject(part, true);
	const size = bounds.getSize(new THREE.Vector3());
	const surfaces: THREE.Mesh[] = [];
	root.traverseVisible((node) => {
		if (node instanceof THREE.Mesh) surfaces.push(node);
	});
	const ray = new THREE.Raycaster();
	const exposed = () => {
		if (!surfaces.includes(part) || !size.x || !size.y) return false;
		for (const v of [0.5, 0.25, 0.75]) {
			for (let i = 0; i < 17; i++) {
				const x = bounds.min.x + ((i + 0.5) / 17) * size.x;
				ray.ray.origin.set(x, bounds.min.y + v * size.y, bounds.max.z + 1);
				if (ray.intersectObjects(surfaces, false)[0]?.object === part) return true;
			}
		}
		return false;
	};
	return { bounds, visible: exposed() };
}

it("keeps a tall shark silhouette, side-set eyes and a thin chin with the jaw open", async () => {
	const rig = await createHeadMaskRig("shark");
	rig.applyBlendshapes({ jawOpen: 1, eyeWideLeft: 1, eyeWideRight: 1 });
	rig.object.updateMatrixWorld(true);
	// Measure the face alone so changing fin lengths cannot mask a rounder jaw.
	const bounds = (name: string) =>
		new THREE.Box3().setFromObject(sharkMesh(rig.object, name), true);
	const head = bounds("shark-head");
	const { x: width, y: height } = head.getSize(new THREE.Vector3());
	const left = bounds("eye-left").getCenter(new THREE.Vector3());
	const right = bounds("eye-right").getCenter(new THREE.Vector3());
	const chin = bounds("lower-teeth").min.y - head.min.y;
	expect(height).toBeGreaterThan(width);
	expect(right.x - left.x).toBeGreaterThan(0.7 * width);
	expect(chin).toBeGreaterThan(0);
	expect(chin).toBeLessThan(height / 8);
	rig.dispose();
});

it("widens and blinks one shark eye independently", async () => {
	const rig = await createHeadMaskRig("shark");
	const eyes = (weights: Record<string, number>) => {
		rig.applyBlendshapes(weights);
		rig.object.updateMatrixWorld(true);
		return ["eye-left", "eye-right"].map((name) => {
			const { bounds, visible } = sharkPart(rig.object, name);
			return visible ? bounds.max.y - bounds.min.y : 0;
		});
	};
	const rest = eyes({});
	expect(rest[0]).toBeGreaterThan(0);
	expect(rest[1]).toBeGreaterThan(0);
	expect(eyes({ eyeWideLeft: 1 })[1]).toBeGreaterThan(rest[1]);
	const blink = eyes({ eyeBlinkLeft: 1 });
	expect(blink[1]).toBeLessThan(rest[1] / 2);
	expect(blink[0]).toBeCloseTo(rest[0]);
	expect(eyes({})).toEqual(rest);
	rig.dispose();
});

it("reveals both rows of shark teeth and the tongue when speaking", async () => {
	const rig = await createHeadMaskRig("shark");
	const measure = (jawOpen: number, smile: number) => {
		rig.applyBlendshapes({ jawOpen, mouthSmileLeft: smile, mouthSmileRight: smile });
		rig.object.updateMatrixWorld(true);
		return {
			top: sharkPart(rig.object, "upper-teeth"),
			bottom: sharkPart(rig.object, "lower-teeth"),
			tongue: sharkPart(rig.object, "tongue"),
		};
	};
	const closed = measure(0, 0);
	for (const part of Object.values(closed)) expect(part.visible).toBe(false);
	const smile = measure(0, 0.6);
	const open = measure(1, 0);
	for (const [name, part] of Object.entries(open)) expect(part.visible, name).toBe(true);
	const separation = (pose: typeof open) =>
		pose.top.bounds.getCenter(new THREE.Vector3()).y -
		pose.bottom.bounds.getCenter(new THREE.Vector3()).y;
	expect(separation(open)).toBeGreaterThan(Math.max(0, separation(smile)));
	expect(measure(0, 0)).toEqual(closed);
	rig.dispose();
});

it("narrows the shark mouth for rounded vowels and moves both rows with the lips", async () => {
	const rig = await createHeadMaskRig("shark");
	const measure = (weights: Record<string, number>) => {
		rig.applyBlendshapes({ jawOpen: 0.52, ...weights });
		rig.object.updateMatrixWorld(true);
		return ["upper-teeth", "lower-teeth"].map((name) => {
			const bounds = new THREE.Box3().setFromObject(sharkMesh(rig.object, name), true);
			return {
				width: bounds.max.x - bounds.min.x,
				center: bounds.getCenter(new THREE.Vector3()).x,
			};
		});
	};
	const rest = measure({});
	const rounded = measure({ mouthFunnel: 1 });
	for (const name of ["upper-teeth", "lower-teeth"]) {
		expect(sharkPart(rig.object, name).visible).toBe(false);
	}
	const left = measure({ mouthLeft: 1 });
	const right = measure({ mouthRight: 1 });
	for (const [i, row] of rest.entries()) {
		expect(rounded[i].width).toBeLessThan(row.width);
		expect(left[i].center).toBeGreaterThan(row.center);
		expect(right[i].center).toBeLessThan(row.center);
	}
	expect(measure({})).toEqual(rest);
	for (const name of ["upper-teeth", "lower-teeth"]) {
		expect(sharkPart(rig.object, name).visible).toBe(true);
	}
	rig.dispose();
});

it("keeps the dog's recessed nostrils and extended tongue in front of the muzzle", async () => {
	const rig = await createHeadMaskRig("dog");
	const firstSurface = (x: number, y: number) => {
		rig.object.updateMatrixWorld(true);
		const ray = new THREE.Raycaster(new THREE.Vector3(x, y, 2), new THREE.Vector3(0, 0, -1));
		return ray.intersectObject(rig.object).find((hit) => hit.object.visible)?.object.name;
	};
	for (const side of [-1, 1]) {
		expect(firstSurface(side * 0.058, -0.232)).toBe("nose");
	}
	rig.applyBlendshapes({ tongueOut: 1 });
	expect(firstSurface(0, -0.451)).toBe("tongue");
	rig.dispose();
});

it.each(["frog", "turtle", "shark"] as const)("keeps %s nostrils on the snout", async (preset) => {
	const rig = await createHeadMaskRig(preset);
	rig.object.updateMatrixWorld(true);
	const nose = rig.object.getObjectsByProperty("name", "nostril");
	expect(nose).toHaveLength(2);
	for (const slit of nose) {
		const ray = new THREE.Raycaster(
			new THREE.Vector3(slit.position.x, slit.position.y, 2),
			new THREE.Vector3(0, 0, -1),
		);
		expect(ray.intersectObject(rig.object)[0]?.object.name).toBe("nostril");
	}
	rig.dispose();
});
