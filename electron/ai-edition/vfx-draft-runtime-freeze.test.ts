import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveFrozenRuntimePath, VfxDraft } from "./vfx-draft";
import { createSceneRequestPolicy } from "./vfx-scene-runtime";

vi.mock("electron", () => ({ BrowserWindow: class {} }));

const tempDirs: string[] = [];

async function makeWorkspace() {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vfx-draft-freeze-"));
	tempDirs.push(dir);
	await fs.mkdir(path.join(dir, "input"), { recursive: true });
	await fs.mkdir(path.join(dir, "work", "inspection-frames"), { recursive: true });
	await fs.mkdir(path.join(dir, "output"), { recursive: true });
	await fs.mkdir(path.join(dir, "versions"), { recursive: true });
	return dir;
}

afterEach(async () => {
	while (tempDirs.length) {
		const dir = tempDirs.pop();
		if (dir) await fs.rm(dir, { recursive: true, force: true });
	}
});

describe("01: historical runtime isolation, allowlist & version freezing", () => {
	it("freezes runtime before review (at stage), isolates preview/export/branch, and rolls back cleanly", async () => {
		const ws = await makeWorkspace();
		const inputRuntime = path.join(ws, "input", "scene-runtime.js");
		await fs.writeFile(inputRuntime, "// runtime v1\nwindow.ZakiVFX = { ver: 1 };", "utf8");

		const v1Dir = path.join(ws, "versions", "v1");
		const draft1 = new VfxDraft(ws, v1Dir);
		await draft1.begin();
		await fs.mkdir(path.join(ws, "work", "inspection-frames"), { recursive: true });
		await fs.writeFile(
			path.join(ws, "work", "inspection.json"),
			JSON.stringify({ frames: [] }),
			"utf8",
		);
		await fs.writeFile(
			path.join(ws, "output", "scene.html"),
			'<video id="base-video"></video><script src="../input/scene-runtime.js"></script>',
			"utf8",
		);

		// Stage must freeze runtime immediately so review reads the frozen script directly.
		const staged = await draft1.stage();
		const archivedHtml = await fs.readFile(staged.scene, "utf8");
		expect(archivedHtml).toContain('"./.zaki/scene-runtime.js"');
		const frozenBeforeSeal = await resolveFrozenRuntimePath(staged.scene);
		expect(frozenBeforeSeal).toBe(path.join(v1Dir, ".zaki", "scene-runtime.js"));
		expect(await fs.readFile(frozenBeforeSeal as string, "utf8")).toContain("ver: 1");

		await draft1.seal(staged);
		await draft1.commit(staged.hash);

		// Upgrade shared input/scene-runtime.js to v2: v1 archive snapshot remains frozen at v1
		await fs.writeFile(inputRuntime, "// runtime v2\nwindow.ZakiVFX = { ver: 2 };", "utf8");
		expect(await fs.readFile(frozenBeforeSeal as string, "utf8")).toContain("ver: 1");

		// P1-1: Branching from v1 and only adding an asset must INHERIT v1 frozen runtime (not upgrade to v2)
		const v2Dir = path.join(ws, "versions", "v2");
		const draft2 = new VfxDraft(ws, v2Dir);
		await draft2.begin(staged.scene);
		const restoredHtml = await fs.readFile(path.join(ws, "output", "scene.html"), "utf8");
		expect(restoredHtml).toContain('"../input/scene-runtime.js"');
		await expect(fs.access(path.join(ws, "output", ".zaki"))).rejects.toThrow();

		await fs.writeFile(path.join(ws, "output", "badge.svg"), "<svg/>", "utf8");
		await fs.mkdir(path.join(ws, "work", "inspection-frames"), { recursive: true });
		await fs.writeFile(
			path.join(ws, "work", "inspection.json"),
			JSON.stringify({ frames: [] }),
			"utf8",
		);
		const staged2 = await draft2.stage();
		const v2Frozen = await resolveFrozenRuntimePath(staged2.scene);
		expect(await fs.readFile(v2Frozen as string, "utf8")).toContain("ver: 1");

		// P1-1: Tampering with candidate frozen runtime between stage() and seal() MUST fail seal()
		await fs.writeFile(v2Frozen as string, "// tampered v3", "utf8");
		await expect(draft2.seal(staged2)).rejects.toThrow(/运行时脚本发生变化/);

		// Abnormal exit / rollback restores previous working tree cleanly and removes staged v2
		await draft2.rollback();
		expect(await fs.readFile(path.join(ws, "output", "scene.html"), "utf8")).toContain(
			"../input/scene-runtime.js",
		);
		await expect(fs.access(v2Dir)).rejects.toThrow();

		// Explicit runtime upgrade option migrates branch to shared v2
		const v3Dir = path.join(ws, "versions", "v3");
		const draft3 = new VfxDraft(ws, v3Dir);
		await draft3.begin(staged.scene, { upgradeRuntime: true });
		await fs.writeFile(path.join(ws, "output", "badge2.svg"), "<svg/>", "utf8");
		const staged3 = await draft3.stage();
		const v3Frozen = await resolveFrozenRuntimePath(staged3.scene);
		expect(await fs.readFile(v3Frozen as string, "utf8")).toContain("ver: 2");
		await draft3.rollback();
	});

	it("isolates frozen runtimes across projects A -> B -> A and concurrently while still blocking external & cross-project resources", async () => {
		const wsA = await makeWorkspace();
		const wsB = await makeWorkspace();
		await fs.writeFile(path.join(wsA, "input", "scene-runtime.js"), "// project-A-v1", "utf8");
		await fs.writeFile(path.join(wsB, "input", "scene-runtime.js"), "// project-B-v2", "utf8");
		await fs.writeFile(path.join(wsA, "input", "base-cut.mp4"), "videoA");
		await fs.writeFile(path.join(wsB, "input", "base-cut.mp4"), "videoB");

		const stageProject = async (ws: string, label: string) => {
			const dest = path.join(ws, "versions", label);
			const draft = new VfxDraft(ws, dest);
			await draft.begin();
			await fs.writeFile(
				path.join(ws, "output", "scene.html"),
				'<video id="base-video"></video><script src="../input/scene-runtime.js"></script>',
				"utf8",
			);
			const staged = await draft.stage();
			await draft.commit(staged.hash);
			const frozen = await resolveFrozenRuntimePath(staged.scene);
			return { scene: staged.scene, frozen, baseCut: path.join(ws, "input", "base-cut.mp4") };
		};

		const projA = await stageProject(wsA, "v1");
		const projB = await stageProject(wsB, "v1");

		const policyA = createSceneRequestPolicy({
			sceneHtmlPath: projA.scene,
			baseCutPath: projA.baseCut,
			frozenRuntimePath: projA.frozen,
		});
		const policyB = createSceneRequestPolicy({
			sceneHtmlPath: projB.scene,
			baseCutPath: projB.baseCut,
			frozenRuntimePath: projB.frozen,
		});

		const readRedirectedRuntime = async (
			policy: ReturnType<typeof createSceneRequestPolicy>,
			ws: string,
		) => {
			const sharedUrl = pathToFileURL(path.join(ws, "input", "scene-runtime.js")).toString();
			const dec = policy(sharedUrl);
			expect(dec.allow).toBe(true);
			if (!dec.allow || !dec.redirectURL) throw new Error("Expected redirect");
			return fs.readFile(new URL(dec.redirectURL), "utf8");
		};

		// Sequential A -> B -> A check
		expect(await readRedirectedRuntime(policyA, wsA)).toBe("// project-A-v1");
		expect(await readRedirectedRuntime(policyB, wsB)).toBe("// project-B-v2");
		expect(await readRedirectedRuntime(policyA, wsA)).toBe("// project-A-v1");

		// Concurrent access must never cross-contaminate
		const [cA, cB, cA2] = await Promise.all([
			readRedirectedRuntime(policyA, wsA),
			readRedirectedRuntime(policyB, wsB),
			readRedirectedRuntime(policyA, wsA),
		]);
		expect([cA, cB, cA2]).toEqual(["// project-A-v1", "// project-B-v2", "// project-A-v1"]);

		// Direct frozen script inside version folder is allowed
		expect(policyA(pathToFileURL(projA.frozen as string).toString())).toEqual({ allow: true });

		// External network & cross-project unarchived resources are still strictly blocked
		expect(policyA("https://cdn.example.com/lib.js").allow).toBe(false);
		expect(
			policyA(pathToFileURL(path.join(wsB, "input", "scene-runtime.js")).toString()).allow,
		).toBe(false);
		expect(policyA(pathToFileURL(path.join(wsA, "work", "unarchived.png")).toString()).allow).toBe(
			false,
		);
	});

	it("returns null frozen runtime for legacy archives and keeps them readable & branchable", async () => {
		const ws = await makeWorkspace();
		const legacyDir = path.join(ws, "versions", "legacy");
		await fs.mkdir(legacyDir, { recursive: true });
		const legacyScene = path.join(legacyDir, "scene.html");
		await fs.writeFile(
			legacyScene,
			'<video id="base-video"></video><script src="../../input/scene-runtime.js"></script>',
			"utf8",
		);

		expect(await resolveFrozenRuntimePath(legacyScene)).toBeNull();
		const policy = createSceneRequestPolicy({
			sceneHtmlPath: legacyScene,
			baseCutPath: path.join(ws, "input", "base-cut.mp4"),
			frozenRuntimePath: null,
		});
		expect(policy(pathToFileURL(path.join(ws, "input", "scene-runtime.js")).toString())).toEqual({
			allow: true,
		});

		const draft = new VfxDraft(ws, path.join(ws, "versions", "v-next"));
		await draft.begin(legacyScene);
		const html = await fs.readFile(path.join(ws, "output", "scene.html"), "utf8");
		expect(html).toContain('"../input/scene-runtime.js"');
	});

	it("R3 P1-1: fails explicitly if inherited parent frozen runtime disappears instead of falling back to shared runtime", async () => {
		const ws = await makeWorkspace();
		await fs.mkdir(path.join(ws, "versions", "v1", ".zaki"), { recursive: true });
		await fs.writeFile(
			path.join(ws, "versions", "v1", "scene.html"),
			'<video id="base-video"></video><script src="./.zaki/scene-runtime.js"></script>',
			"utf8",
		);
		await fs.writeFile(
			path.join(ws, "versions", "v1", ".zaki", "scene-runtime.js"),
			"// V1",
			"utf8",
		);
		await fs.writeFile(path.join(ws, "input", "scene-runtime.js"), "// V2", "utf8");

		const draft = new VfxDraft(ws, path.join(ws, "versions", "v2"));
		await draft.begin(path.join(ws, "versions", "v1", "scene.html"));
		await fs.writeFile(path.join(ws, "output", "art.svg"), "<svg/>", "utf8");
		await fs.unlink(path.join(ws, "versions", "v1", ".zaki", "scene-runtime.js"));

		await expect(draft.stage()).rejects.toThrow(/冻结运行时脚本已丢失/);
		await draft.rollback();
	});
});
