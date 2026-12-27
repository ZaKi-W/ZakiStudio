import { buildCardboardBoxRig } from "./cardboardHead";
import { buildChickenRig } from "./chickenHead";
import { buildDogRig } from "./dogHead";
import { buildFishRig } from "./fishHead";
import { buildFrogRig } from "./frogHead";
import { type HeadMaskPresetId, normalizeHeadMaskPreset } from "./headMaskConfig";
import type { HeadMaskRig } from "./headRigUtils";
import { buildPotatoHeadRig } from "./potatoHead";
import { buildSharkRig } from "./sharkHead";
import { buildTurtleRig } from "./turtleHead";
import { buildTvRig } from "./tvHead";
import { buildVoxelBroRig } from "./voxelHead";

export type { HeadMaskRig } from "./headRigUtils";

const builders: Record<HeadMaskPresetId, () => HeadMaskRig> = {
	"cardboard-box": buildCardboardBoxRig,
	"potato-head": buildPotatoHeadRig,
	"voxel-bro": buildVoxelBroRig,
	"office-fish": buildFishRig,
	"no-signal": buildTvRig,
	"screaming-chicken": buildChickenRig,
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
