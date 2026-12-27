import { buildDogRig } from "./dogHead";
import { buildFrogRig } from "./frogHead";
import { type HeadMaskPresetId, normalizeHeadMaskPreset } from "./headMaskConfig";
import type { HeadMaskRig } from "./headRigUtils";
import { buildSharkRig } from "./sharkHead";
import { buildTurtleRig } from "./turtleHead";

export type { HeadMaskRig } from "./headRigUtils";

const builders: Record<HeadMaskPresetId, () => HeadMaskRig> = {
	dog: buildDogRig,
	frog: buildFrogRig,
	turtle: buildTurtleRig,
	shark: buildSharkRig,
};

export async function createHeadMaskRig(
	preset: HeadMaskPresetId,
	_customSrc = "",
): Promise<HeadMaskRig> {
	return builders[normalizeHeadMaskPreset(preset)]();
}
