#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

if (process.platform !== "darwin") {
	console.log("Skipping macOS Metal stage helper build: host platform is not macOS.");
	process.exit(0);
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const helperName = "metal-stage-render";
const sourceFile = path.join(
	root,
	"electron",
	"ai-edition",
	"native-engines",
	"metal-stage",
	"host",
	"render.mm",
);

if (!fs.existsSync(sourceFile)) {
	console.error(`Metal stage host source not found: ${sourceFile}`);
	process.exit(1);
}

function normalizeArch(value) {
	return value === "x64" || value === "x86_64"
		? { clang: "x86_64", tag: "darwin-x64" }
		: { clang: "arm64", tag: "darwin-arm64" };
}

const hostArch = process.arch === "arm64" ? "arm64" : "x86_64";
const archs = (process.env.OPENSCREEN_MAC_HELPER_ARCHS ?? hostArch)
	.split(",")
	.map((a) => a.trim())
	.filter(Boolean)
	.map(normalizeArch);

for (const { clang, tag } of archs) {
	const targetDir = path.join(root, "electron", "native", "bin", tag);
	fs.mkdirSync(targetDir, { recursive: true });
	const outPath = path.join(targetDir, helperName);
	const tmpPath = `${outPath}.tmp.${process.pid}`;

	const result = spawnSync(
		"clang++",
		[
			"-std=c++17",
			"-ObjC++",
			"-O2",
			"-fobjc-arc",
			"-arch",
			clang,
			sourceFile,
			"-framework",
			"Metal",
			"-framework",
			"Foundation",
			"-framework",
			"CoreGraphics",
			"-framework",
			"ImageIO",
			"-o",
			tmpPath,
		],
		{ cwd: root, stdio: "inherit" },
	);

	if (result.error || result.status !== 0) {
		fs.rmSync(tmpPath, { force: true });
		console.error(
			`Failed to build macOS Metal stage helper (${clang}): ${result.error?.message ?? `exit ${result.status}`}`,
		);
		process.exit(result.status ?? 1);
	}

	fs.renameSync(tmpPath, outPath);
	fs.chmodSync(outPath, 0o755);
	console.log(`Built ${tag}/${helperName} (${clang})`);

	// Stage vendored LGPL ffmpeg/ffprobe CLI alongside their shared libav*.dylib set
	// when fetch:ffmpeg:mac has populated crates/thirdparty/ so clean macOS installs
	// do not depend on system Homebrew binaries or build-machine paths.
	const thirdpartyDir = path.join(root, "crates", "thirdparty");
	if (fs.existsSync(thirdpartyDir)) {
		const ffDir = fs
			.readdirSync(thirdpartyDir)
			.find((d) => /^ffmpeg-.*macos64-lgpl-shared$/i.test(d));
		if (ffDir && clang === hostArch) {
			const ffBinDir = path.join(thirdpartyDir, ffDir, "bin");
			const ffLibDir = path.join(thirdpartyDir, ffDir, "lib");

			const rewriteMachO = (binFile) => {
				const otool = spawnSync("otool", ["-L", binFile], { encoding: "utf8" });
				if (otool.status !== 0) return;
				const lines = (otool.stdout ?? "").split("\n").slice(1);
				for (const line of lines) {
					const dep = line.trim().split(" ")[0];
					if (
						!dep ||
						dep.startsWith("/System/") ||
						dep.startsWith("/usr/lib/") ||
						dep.startsWith("@")
					) {
						continue;
					}
					if (/\/lib(av|sw)[a-z0-9._-]+\.dylib$/i.test(dep)) {
						const base = path.basename(dep);
						spawnSync("install_name_tool", ["-change", dep, `@loader_path/${base}`, binFile], {
							stdio: "ignore",
						});
					}
				}
				if (binFile.endsWith(".dylib")) {
					spawnSync(
						"install_name_tool",
						["-id", `@loader_path/${path.basename(binFile)}`, binFile],
						{
							stdio: "ignore",
						},
					);
				}
				spawnSync("codesign", ["--force", "--sign", "-", binFile], { stdio: "ignore" });
			};

			// Copy missing LGPL dylibs (including libavdevice/libavfilter needed by CLI tools)
			if (fs.existsSync(ffLibDir)) {
				for (const entry of fs.readdirSync(ffLibDir)) {
					if (!/^lib(av|sw)[a-z]+\.\d+\.dylib$/.test(entry)) continue;
					const srcLib = path.join(ffLibDir, entry);
					const dstLib = path.join(targetDir, entry);
					if (!fs.existsSync(dstLib)) {
						fs.copyFileSync(srcLib, dstLib);
						fs.chmodSync(dstLib, 0o755);
						rewriteMachO(dstLib);
					}
				}
			}

			for (const tool of ["ffmpeg", "ffprobe"]) {
				const srcTool = path.join(ffBinDir, tool);
				if (!fs.existsSync(srcTool)) continue;
				const dstTool = path.join(targetDir, tool);
				fs.copyFileSync(srcTool, dstTool);
				fs.chmodSync(dstTool, 0o755);
				rewriteMachO(dstTool);
				console.log(`Staged ${tag}/${tool} from ${ffDir}`);
			}
		}
	}
}
