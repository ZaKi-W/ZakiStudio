import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { prepareVfxAssets } from "./vfx-assets";

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 480">
  <defs><linearGradient id="foil"><stop offset="0" stop-color="#eee"/>
    <stop offset="100%" stop-color="#999"/></linearGradient></defs>
  <path fill="url(#foil)" d="M0 200 C120 88 540 180 640 120 V480 H0Z"/>
</svg>`;
const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+b9ZkAAAAASUVORK5CYII=",
	"base64",
);

function triangleGlb(overrides: Record<string, unknown> = {}): Buffer {
	const positions = Buffer.alloc(36);
	positions.writeFloatLE(1, 12);
	positions.writeFloatLE(1, 28);
	const json = Buffer.from(
		JSON.stringify({
			asset: { version: "2.0" },
			buffers: [{ byteLength: positions.length }],
			bufferViews: [{ buffer: 0, byteLength: positions.length }],
			accessors: [
				{
					bufferView: 0,
					componentType: 5126,
					count: 3,
					type: "VEC3",
					min: [0, 0, 0],
					max: [1, 1, 0],
				},
			],
			meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
			nodes: [{ mesh: 0 }],
			scenes: [{ nodes: [0] }],
			scene: 0,
			...overrides,
		}),
	);
	const padded = Math.ceil(json.length / 4) * 4;
	const data = Buffer.alloc(28 + padded + positions.length, 0x20);
	data.write("glTF");
	data.writeUInt32LE(2, 4);
	data.writeUInt32LE(data.length, 8);
	data.writeUInt32LE(padded, 12);
	data.write("JSON", 16);
	json.copy(data, 20);
	data.writeUInt32LE(positions.length, 20 + padded);
	data.write("BIN\0", 24 + padded);
	positions.copy(data, 28 + padded);
	return data;
}

describe("VFX project asset helper", () => {
	let workspace: string;

	beforeEach(async () => {
		workspace = await fs.mkdtemp(path.join(os.tmpdir(), "vfx asset test-"));
		await prepareVfxAssets(workspace);
	});

	afterEach(async () => {
		await fs.rm(workspace, { recursive: true, force: true });
	});

	function cli(args: string[], input = "", nodeOptions: string[] = []): Promise<string> {
		return new Promise((resolve, reject) => {
			const child = execFile(
				process.execPath,
				[...nodeOptions, "input/assets.mjs", ...args],
				{ cwd: workspace, timeout: 5000 },
				(error, stdout, stderr) => {
					if (error) reject(new Error(stderr || error.message));
					else resolve(stdout);
				},
			);
			child.stdin?.end(input);
		});
	}

	it("archives original art with its source and can restore it after a rebuild", async () => {
		const first = JSON.parse(await cli(["draw", "foil"], svg));
		expect(first).toMatchObject({ source: "original-svg", format: "svg", name: "foil" });
		expect(first.path).toBe(`assets/${first.id}.svg`);
		const published = path.join(workspace, "output", first.path);
		const metadata = JSON.parse(await fs.readFile(published.replace(/svg$/, "json"), "utf8"));
		expect(metadata.sha256).toBe(first.sha256);
		expect(await fs.readFile(published, "utf8")).toBe(svg);
		await fs.rm(path.join(workspace, "output"), { recursive: true });
		await prepareVfxAssets(workspace);
		expect(JSON.parse(await cli(["list", "FOIL"]))).toEqual([{ id: first.id, ...metadata }]);
		expect(JSON.parse(await cli(["reuse", first.id]))).toEqual(first);
		expect(await fs.readFile(published, "utf8")).toBe(svg);
		await fs.writeFile(path.join(workspace, "work/asset-cache", `${first.id}.svg`), svg + "\n");
		await expect(cli(["reuse", first.id])).rejects.toThrow("Corrupt asset");
	});

	it("ships offline Lucide symbols with the complete license and rejects unlisted names", async () => {
		const names: string[] = JSON.parse(await cli(["icon"]));
		expect(names).toContain("workflow");
		for (const name of names) {
			const entry = JSON.parse(await cli(["icon", name]));
			expect(entry).toMatchObject({ source: `https://lucide.dev/icons/${name}`, format: "svg" });
			const base = path.join(workspace, "output/assets", entry.id);
			const meta = JSON.parse(await fs.readFile(base + ".json", "utf8"));
			expect(meta.licenseText).toContain("ISC License");
			expect(meta.licenseText).toContain("The MIT License");
			expect(await fs.readFile(base + ".svg", "utf8")).toContain('viewBox="0 0 24 24"');
		}
		await expect(cli(["icon", "constructor"])).rejects.toThrow("Available Lucide icons");
	});

	it("lists, imports and reuses embedded GLB models without exposing review files", async () => {
		const folder = path.join(workspace, "versions/v1");
		const model = triangleGlb();
		await fs.mkdir(path.join(folder, ".zaki"), { recursive: true });
		await fs.writeFile(path.join(folder, "triangle.glb"), model);
		await fs.writeFile(path.join(folder, ".zaki/preview.png"), png);
		expect(JSON.parse(await cli(["list"]))).toEqual([{ file: "versions/v1/triangle.glb" }]);
		const entry = JSON.parse(
			await cli(["add", "model", "versions/v1/triangle.glb", "user-supplied"]),
		);
		expect(entry).toMatchObject({ format: "glb", rights: "user-supplied" });
		await fs.rm(path.join(workspace, "output"), { recursive: true });
		expect(JSON.parse(await cli(["reuse", entry.id]))).toEqual(entry);
		expect(await fs.readFile(path.join(workspace, "output", entry.path))).toEqual(model);
	});

	it("rejects invalid GLB framing, buffer views, external references and decoder extensions", async () => {
		await fs.mkdir(path.join(workspace, "work"));
		for (const data of [
			triangleGlb().subarray(0, 32),
			triangleGlb({ bufferViews: [{ buffer: 0, byteOffset: 10, byteLength: 36 }] }),
			triangleGlb({ images: [{ uri: "remote.png" }] }),
			triangleGlb({ buffers: [{ byteLength: 36, uri: "file:///private" }] }),
			triangleGlb({ extensionsRequired: ["KHR_draco_mesh_compression"] }),
		]) {
			await fs.writeFile(path.join(workspace, "work/model.glb"), data);
			await expect(cli(["add", "triangle", "work/model.glb", "own"])).rejects.toThrow("GLB");
		}
	});

	it("discovers project files and copies previous assets with permissions without mutating the source", async () => {
		const source = "versions/v8-prior/assets/viewport.png";
		const file = path.join(workspace, source);
		await fs.mkdir(path.dirname(file), { recursive: true });
		await fs.writeFile(file, png);
		expect(JSON.parse(await cli(["list", "viewport"]))).toEqual([{ file: source }]);
		const added = JSON.parse(await cli(["add", "preview", source, "user-supplied", "Studio"]));
		expect(added).toMatchObject({
			source,
			rights: "user-supplied",
			credit: "Studio",
			format: "png",
		});
		expect(await fs.readFile(path.join(workspace, "output", added.path))).toEqual(png);
		expect(await fs.readFile(file)).toEqual(png);
		await expect(cli(["add", "missing-rights", source])).rejects.toThrow("rights");
	});

	it("imports portable file-based artwork and static vector icons with layout hints", async () => {
		await fs.mkdir(path.join(workspace, "work"));
		const artwork = svg.replace("<svg ", '<svg style="flex:none;line-height:1" ');
		await fs.writeFile(path.join(workspace, "work/icon.svg"), artwork);
		const added = JSON.parse(await cli(["draw", "outline", "work/icon.svg"]));
		expect(added.source).toBe("work/icon.svg");
		expect(await fs.readFile(path.join(workspace, "output", added.path), "utf8")).toBe(artwork);
		await expect(
			cli(["draw", "active"], artwork.replace("flex:none", "background:url(other)")),
		).rejects.toThrow("Unsupported SVG");
	});

	it("bounds decoded image dimensions before any bytes enter the cache", async () => {
		await fs.mkdir(path.join(workspace, "work"));
		const huge = Buffer.from(png);
		huge.writeUInt32BE(100_000, 16);
		await fs.writeFile(path.join(workspace, "work/oversized.png"), huge);
		await expect(cli(["add", "huge", "work/oversized.png", "own"])).rejects.toThrow("dimensions");
		expect(await fs.readdir(path.join(workspace, "work"))).toEqual(["oversized.png"]);
	});

	it("identifies static JPEG and WebP dimensions from their native headers", async () => {
		await fs.mkdir(path.join(workspace, "work"));
		const headers = {
			jpg: "ffd8ffe000044a46ffc0000b080001000101011100ffd9",
			webp: "5249464612000000574542505650384c050000002f0000000000",
		};
		for (const [ext, header] of Object.entries(headers)) {
			const file = `work/header.${ext}`;
			await fs.writeFile(path.join(workspace, file), Buffer.from(header, "hex"));
			const added = JSON.parse(await cli(["add", "header", file, "own"]));
			expect(added.format).toBe(ext);
		}
	});

	it("rejects unsafe, animated or oversized assets and traversal", async () => {
		for (const markup of [
			"<script>alert(1)</script>",
			'<path onclick="evil()"/>',
			'<path fill="url(https://example.org/external.svg)"/>',
			'<animate attributeName="opacity" dur="1s"/>',
		]) {
			await expect(
				cli(["draw", "unsafe"], svg.replace("</svg>", markup + "</svg>")),
			).rejects.toThrow("Unsupported SVG");
		}
		await expect(cli(["draw", "unsafe"], " ".repeat(524289))).rejects.toThrow("size limit");
		await fs.mkdir(path.join(workspace, "work"));
		await fs.writeFile(path.join(workspace, "private.svg"), svg);
		await expect(cli(["add", "unsafe", "work/../private.svg", "mine"])).rejects.toThrow(
			"Invalid project path",
		);
		await fs.mkdir(path.join(workspace, "outside"));
		await fs.symlink(path.join(workspace, "outside"), path.join(workspace, "output"), "junction");
		await expect(cli(["draw", "unsafe"], svg)).rejects.toThrow("real project directory");
		expect(await fs.readdir(path.join(workspace, "outside"))).toEqual([]);
	});

	it("blocks private literals, credentials, internal names and nonstandard ports before transport", async () => {
		for (const url of [
			"http://0x7f000001/logo",
			"http://169.254.169.254/logo",
			"http://[::1]/logo",
			"https://user:pass@assets.example/logo",
			"http://localhost/logo",
			"https://assets.example:4444/logo",
		]) {
			await expect(cli(["add", "remote", url, "CC0"])).rejects.toThrow("Only public asset URLs");
		}
	});

	it("rechecks redirected URLs and resolved addresses, using a simulated transport only", async () => {
		const stub = `import https from "node:https";
			import dns from "node:dns";
			import { Readable } from "node:stream";
			import { EventEmitter } from "node:events";
			import { syncBuiltinESMExports } from "node:module";
			dns.lookup = (host, opts, cb) => cb(null, host === "private.example" ? "10.1.1.1" : "8.8.8.8");
			https.get = (url, options, accept) => {
				const req = new EventEmitter();
				queueMicrotask(() => options.lookup(url.hostname, {}, (error) => {
					if (error) return req.emit("error", error);
					const data = url.pathname === "/model" ? "${triangleGlb().toString("base64")}" : "${png.toString("base64")}";
					const stream = Readable.from([Buffer.from(data, "base64")]);
					stream.statusCode = url.pathname === "/redirect" ? 302 : 200;
					stream.headers = {location: "https://127.0.0.1/private"};
					accept(stream);
				}));
				return req;
			};
			syncBuiltinESMExports();`;
		const nodeOptions = ["--import", `data:text/javascript,${encodeURIComponent(stub)}`];
		const add = (url: string) => cli(["add", "remote", url, "CC0"], "", nodeOptions);
		await expect(add("https://assets.example/redirect")).rejects.toThrow("Only public asset URLs");
		await expect(add("https://private.example/logo")).rejects.toThrow("Non-public");
		expect(JSON.parse(await add("https://assets.example/image"))).toMatchObject({
			format: "png",
			source: "https://assets.example/image",
		});
		expect(JSON.parse(await add("https://assets.example/model"))).toMatchObject({
			format: "glb",
			source: "https://assets.example/model",
		});
	});
});
