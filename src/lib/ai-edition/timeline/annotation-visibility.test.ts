import { describe, expect, it } from "vitest";
import type { AxcutAnnotationRegion } from "../schema";
import {
	findAnnotationVisibilitySpan,
	prepareAnnotationVisibility,
	resolveVisibleAnnotations,
} from "./annotation-visibility";

function annotation(id: string, startMs: number, endMs: number, zIndex: number) {
	return { id, startMs, endMs, zIndex } as AxcutAnnotationRegion;
}

describe("annotation visibility index", () => {
	const annotations = [
		annotation("back", 1000, 4000, 1),
		annotation("front", 2000, 3000, 9),
		annotation("later", 4000, 5000, 2),
	];
	const prepared = prepareAnnotationVisibility(annotations);

	it("keeps a single animation time origin across adjacent clips but respects gaps", () => {
		const graphic = (id: string, start: number, end: number) => ({
			...annotation(id, start, end, 1),
			type: "motion-graphic" as const,
			clipId: id,
		});
		const index = prepareAnnotationVisibility([
			graphic("a", 1000, 3000),
			graphic("b", 3000, 5000),
			graphic("c", 6000, 7000),
		]);
		expect(resolveVisibleAnnotations(index, 3500, "a")).toEqual([
			expect.objectContaining({ id: "a", startMs: 1000, endMs: 5000 }),
		]);
		expect(resolveVisibleAnnotations(index, 5500, null)).toHaveLength(0);
	});

	it("uses stable half-open visibility spans", () => {
		expect(findAnnotationVisibilitySpan(prepared, 999)).toBeUndefined();
		expect(resolveVisibleAnnotations(prepared, 1000, null).map((item) => item.id)).toEqual([
			"back",
		]);
		expect(resolveVisibleAnnotations(prepared, 2500, null).map((item) => item.id)).toEqual([
			"back",
			"front",
		]);
		expect(resolveVisibleAnnotations(prepared, 4000, null).map((item) => item.id)).toEqual([
			"later",
		]);
		expect(resolveVisibleAnnotations(prepared, 5000, null)).toEqual([]);
	});

	it("keeps an inactive selection mounted and sorts the result by z-index", () => {
		expect(resolveVisibleAnnotations(prepared, 4500, "front").map((item) => item.id)).toEqual([
			"later",
			"front",
		]);
	});
});
