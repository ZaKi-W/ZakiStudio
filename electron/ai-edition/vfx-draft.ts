import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

// The live editor reads immutable versions. A failed turn must never become the
// starting point for the next edit (including after a version switch).
const metadata = ".zaki";
const documents = ["storyboard.json", "inspection.json", "review.json"] as const;
const workItems = [...documents, "inspection-frames", "direction.md"];

export async function readVfxJson(file: string): Promise<unknown> {
	const stat = await fs.lstat(file);
	if (!stat.isFile() || stat.size > 4 * 1024 * 1024)
		throw new Error("无效的制作文件 " + path.basename(file));
	return JSON.parse((await fs.readFile(file, "utf8")).replace(/^\uFEFF/, ""));
}

async function moveIfPresent(source: string, destination: string) {
	try {
		await fs.rename(source, destination);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}

function runtimePath(html: string, archived: boolean) {
	return html.replace(
		/(["'])(?:\.\.\/){1,2}input\/scene-runtime\.js\1/g,
		archived ? '"../../input/scene-runtime.js"' : '"../input/scene-runtime.js"',
	);
}

// Compare content rather than timestamps. A legitimate patch may only change an image.
async function fingerprint(dir: string): Promise<string> {
	const hash = createHash("sha256");
	async function visit(relative: string) {
		const entry = path.join(dir, relative);
		const stat = await fs.lstat(entry);
		if (stat.isDirectory()) {
			for (const name of (await fs.readdir(entry)).sort()) {
				if (!relative && name === metadata) continue;
				await visit(path.join(relative, name));
			}
			return;
		}
		if (!stat.isFile() || stat.nlink > 1)
			throw new Error("请将文件实际复制到场景中，不能引用文件链接：" + relative);
		hash.update(JSON.stringify([relative, stat.size]));
		for await (const chunk of createReadStream(entry)) hash.update(chunk);
	}
	await visit("");
	return hash.digest("hex");
}

export class VfxDraft {
	private readonly work: string;
	private readonly output: string;
	private backup?: string;
	private initialHash?: string;
	private previousVerified = false;
	private staged = false;
	private originalDocs: string[] = [];

	constructor(
		workspaceDir: string,
		private readonly destination: string,
	) {
		this.work = path.join(workspaceDir, "work");
		this.output = path.join(workspaceDir, "output");
	}

	async begin(selectedScene?: string) {
		const backup = await fs.mkdtemp(path.join(this.work, "previous-"));
		await fs.rename(this.output, path.join(backup, "output"));
		this.backup = backup;
		// Preserve legacy files and manually modified outputs. Only a known,
		// unmodified, already archived working copy is safe to discard.
		const previous = path.join(backup, "output");
		const marker = await fs
			.readFile(path.join(this.work, "last-output.sha256"), "utf8")
			.catch(() => "");
		this.previousVerified =
			!(await fs.readdir(previous)).length ||
			(Boolean(marker) && (await fingerprint(previous).catch(() => "")) === marker);
		for (const name of workItems) {
			await moveIfPresent(path.join(this.work, name), path.join(backup, name));
			this.originalDocs.push(name);
		}
		await fs.mkdir(this.output);
		if (selectedScene) {
			const selectedDir = path.dirname(selectedScene);
			await fs.cp(selectedDir, this.output, {
				recursive: true,
				filter: (entry) => entry !== path.join(selectedDir, metadata),
			});
			const scene = path.join(this.output, "scene.html");
			if (!(await fs.lstat(scene)).isFile()) throw new Error("选定的场景文件无效。");
			const html = await fs.readFile(scene, "utf8");
			await fs.writeFile(scene, runtimePath(html, false));
			this.initialHash = await fingerprint(this.output);
			const plan = path.join(selectedDir, metadata, "storyboard.json");
			try {
				await fs.copyFile(plan, path.join(this.work, "storyboard.json"));
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		}
	}

	async stage() {
		const hash = await fingerprint(this.output);
		if (hash === this.initialHash) throw new Error("场景和素材没有变化，请实际完成本轮修改。");
		const html = await fs.readFile(path.join(this.output, "scene.html"), "utf8");
		if (!html.includes("../input/scene-runtime.js") || !/\bbase-video\b/.test(html)) {
			throw new Error("scene.html 缺少母带节点或运行时脚本");
		}
		if (!this.staged) {
			await fs.mkdir(this.destination);
			this.staged = true;
		} else {
			await fs.rm(this.destination, { recursive: true, force: true });
		}
		await fs.cp(this.output, this.destination, {
			recursive: true,
			filter: (entry) => entry !== path.join(this.output, metadata),
		});
		const archived = runtimePath(html, true);
		const scene = path.join(this.destination, "scene.html");
		await fs.writeFile(scene, archived);
		return {
			scene,
			bytes: Buffer.byteLength(archived),
			hash,
			archiveHash: await fingerprint(this.destination),
		};
	}

	async seal({ hash, archiveHash }: { hash: string; archiveHash: string }) {
		if (
			(await fingerprint(this.output)) !== hash ||
			(await fingerprint(this.destination)) !== archiveHash
		)
			throw new Error("审片期间场景发生变化，请重新检查。");
		const folder = path.join(this.destination, metadata);
		await fs.mkdir(folder);
		for (const name of documents) {
			const source = path.join(this.work, name);
			try {
				const doc = await readVfxJson(source);
				await fs.writeFile(path.join(folder, name), JSON.stringify(doc, null, 2));
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT" || name === "inspection.json")
					throw error;
			}
		}
		const images = path.join(this.work, "inspection-frames");
		await fs.cp(images, path.join(folder, "work", "inspection-frames"), {
			recursive: true,
			filter: async (entry) =>
				entry === images
					? (await fs.lstat(entry)).isDirectory()
					: /^snap_\d+\.\d+s\.jpg$/.test(path.basename(entry)) && (await fs.lstat(entry)).isFile(),
		});
	}

	async commit(hash: string) {
		const backup = this.backup;
		this.backup = undefined;
		await fs.writeFile(path.join(this.work, "last-output.sha256"), hash).catch(() => undefined);
		if (backup && this.previousVerified)
			await fs.rm(backup, { recursive: true, force: true }).catch(() => undefined);
	}

	async rollback() {
		if (!this.backup) return;
		await fs.rm(this.output, { recursive: true, force: true });
		await fs.rename(path.join(this.backup, "output"), this.output);
		for (const name of this.originalDocs) {
			await fs.rm(path.join(this.work, name), { recursive: true, force: true });
			await moveIfPresent(path.join(this.backup, name), path.join(this.work, name));
		}
		if (this.staged) await fs.rm(this.destination, { recursive: true, force: true });
		await fs.rmdir(this.backup);
		this.backup = undefined;
	}
}
