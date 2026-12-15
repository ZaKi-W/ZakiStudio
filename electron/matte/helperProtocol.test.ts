import { describe, expect, it } from "vitest";
import {
	createMatteHelperLineReader,
	type MatteHelperRequest,
	parseMatteHelperEvent,
} from "./helperProtocol";

describe("parseMatteHelperEvent", () => {
	it("parses a ready event", () => {
		expect(
			parseMatteHelperEvent('{"type":"ready","engine":"apple-vision","version":"v1"}'),
		).toEqual({ type: "ready", engine: "apple-vision", version: "v1" });
	});

	it("parses a progress event", () => {
		expect(
			parseMatteHelperEvent(
				'{"type":"progress","phase":"processing","processedFrames":12,"totalFrames":300}',
			),
		).toEqual({ type: "progress", phase: "processing", processedFrames: 12, totalFrames: 300 });
	});

	it("parses every declared phase", () => {
		for (const phase of ["preparing", "processing", "finalizing"]) {
			expect(
				parseMatteHelperEvent(
					`{"type":"progress","phase":"${phase}","processedFrames":0,"totalFrames":1}`,
				),
			).toMatchObject({ type: "progress", phase });
		}
	});

	it("parses done and cancelled", () => {
		expect(parseMatteHelperEvent('{"type":"done","frames":300,"width":1280,"height":720}')).toEqual(
			{
				type: "done",
				frames: 300,
				width: 1280,
				height: 720,
			},
		);
		expect(parseMatteHelperEvent('{"type":"cancelled"}')).toEqual({ type: "cancelled" });
	});

	it("parses an error, keeping the helper's message", () => {
		expect(parseMatteHelperEvent('{"type":"error","message":"no video track"}')).toEqual({
			type: "error",
			message: "no video track",
		});
	});

	it("names an error event that carries no message", () => {
		// A silent `{"type":"error"}` would otherwise surface as an empty failure the
		// user cannot act on.
		expect(parseMatteHelperEvent('{"type":"error"}')).toEqual({
			type: "error",
			message: "Matte helper reported an unspecified error.",
		});
	});

	it("returns null rather than throwing on lines that carry no event", () => {
		// All three occur in practice: blank lines, a helper's own diagnostic
		// `print()`, and a line split across a chunk boundary. A parser that threw on
		// any of them would turn a harmless log line into a failed generation.
		for (const line of [
			"",
			"   ",
			"not json at all",
			"{",
			"[]",
			"null",
			"42",
			'"a string"',
			'{"type":"somethingElse"}',
			'{"type":"progress","phase":"unknown","processedFrames":1,"totalFrames":2}',
			'{"type":"progress","phase":"processing","processedFrames":-1,"totalFrames":2}',
			'{"type":"progress","phase":"processing","processedFrames":1}',
			'{"type":"done","frames":"300","width":1280,"height":720}',
			'{"type":"ready","engine":"apple-vision"}',
		]) {
			expect(parseMatteHelperEvent(line)).toBeNull();
		}
	});

	it("tolerates surrounding whitespace", () => {
		expect(parseMatteHelperEvent('  {"type":"cancelled"}  \r')).toEqual({ type: "cancelled" });
	});
});

describe("createMatteHelperLineReader", () => {
	it("emits complete lines and holds the trailing partial", () => {
		const reader = createMatteHelperLineReader();
		expect(reader.push('{"type":"ready"')).toEqual([]);
		expect(reader.push(',"engine":"a","version":"1"}\n')).toEqual([
			'{"type":"ready","engine":"a","version":"1"}',
		]);
	});

	it("splits several lines out of one chunk", () => {
		const reader = createMatteHelperLineReader();
		expect(reader.push('{"a":1}\n{"b":2}\r\n{"c":3}\n')).toEqual(['{"a":1}', '{"b":2}', '{"c":3}']);
	});

	it("drops blank lines", () => {
		const reader = createMatteHelperLineReader();
		expect(reader.push('{"a":1}\n\n   \n{"b":2}\n')).toEqual(['{"a":1}', '{"b":2}']);
	});

	it("does not lose a line split across three chunks", () => {
		const reader = createMatteHelperLineReader();
		expect(reader.push('{"type":"pro')).toEqual([]);
		expect(reader.push('gress","phase":"processing"')).toEqual([]);
		expect(reader.push(',"processedFrames":1,"totalFrames":2}\n')).toEqual([
			'{"type":"progress","phase":"processing","processedFrames":1,"totalFrames":2}',
		]);
	});
});

describe("MatteHelperRequest shape", () => {
	it("carries the fields the helpers need to honour the output contract", () => {
		// A compile-time guard: dropping `maxGopFrames` here would silently let a helper
		// emit B-frames again, and the preview's two <video> elements would drift apart
		// on every seek.
		const request: MatteHelperRequest = {
			inputPath: "/cam.mp4",
			outputPath: "/cache/key.mp4.partial",
			longEdgePx: 1280,
			maxGopFrames: 12,
			expectedEngineVersion: "vision-person-segmentation/accurate/1",
		};
		expect(Object.keys(request).sort()).toEqual([
			"expectedEngineVersion",
			"inputPath",
			"longEdgePx",
			"maxGopFrames",
			"outputPath",
		]);
	});
});
