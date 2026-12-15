import { describe, expect, it } from "vitest";
import { buildCodexSpawnEnv, findCodexBinary } from "./codex-discovery";

describe("findCodexBinary", () => {
	it("returns an explicit custom path when executable, and null when missing", async () => {
		const found = await findCodexBinary({
			customPath: "~/bin/codex",
			homeDir: "/Users/alice",
			platform: "darwin",
			checkExecutable: async (p) => p === "/Users/alice/bin/codex",
		});
		expect(found).toBe("/Users/alice/bin/codex");

		const missing = await findCodexBinary({
			customPath: "/nonexistent/codex",
			homeDir: "/Users/alice",
			platform: "darwin",
			checkExecutable: async () => false,
		});
		expect(missing).toBeNull();
	});

	it("prefers macOS ChatGPT.app bundled codex over an older nvm install", async () => {
		const found = await findCodexBinary({
			platform: "darwin",
			homeDir: "/Users/alice",
			env: { PATH: "/usr/bin" },
			readDir: async (dir) => {
				if (dir === "/Users/alice/.nvm/versions/node") return ["v20.19.6"];
				return [];
			},
			checkExecutable: async (p) =>
				p === "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex" ||
				p === "/Users/alice/.nvm/versions/node/v20.19.6/bin/codex",
		});
		expect(found).toBe("/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex");
	});

	it("discovers codex installed under a non-default nvm Node version", async () => {
		const found = await findCodexBinary({
			platform: "darwin",
			homeDir: "/Users/alice",
			env: { PATH: "/usr/bin:/Users/alice/.nvm/versions/node/v24.16.0/bin" },
			readDir: async (dir) => {
				if (dir === "/Users/alice/.nvm/versions/node") return ["v20.19.6", "v24.16.0"];
				return [];
			},
			checkExecutable: async (p) => p === "/Users/alice/.nvm/versions/node/v20.19.6/bin/codex",
		});
		expect(found).toBe("/Users/alice/.nvm/versions/node/v20.19.6/bin/codex");
	});

	it("prefers higher semver nvm installations when multiple contain codex", async () => {
		const found = await findCodexBinary({
			platform: "darwin",
			homeDir: "/Users/alice",
			env: { PATH: "/usr/bin" },
			readDir: async (dir) => {
				if (dir === "/Users/alice/.nvm/versions/node") return ["v18.20.0", "v22.14.0", "v20.19.6"];
				return [];
			},
			checkExecutable: async (p) =>
				p === "/Users/alice/.nvm/versions/node/v22.14.0/bin/codex" ||
				p === "/Users/alice/.nvm/versions/node/v20.19.6/bin/codex",
		});
		expect(found).toBe("/Users/alice/.nvm/versions/node/v22.14.0/bin/codex");
	});

	it("checks APPDATA\\npm\\codex.cmd on Windows", async () => {
		const found = await findCodexBinary({
			platform: "win32",
			homeDir: "C:\\Users\\alice",
			env: { PATH: "C:\\Windows\\System32", APPDATA: "C:\\Users\\alice\\AppData\\Roaming" },
			checkExecutable: async (p) => p.endsWith("npm\\codex.cmd") || p.endsWith("npm/codex.cmd"),
		});
		expect(found).toMatch(/npm[\\/]codex\.cmd$/);
	});
});

describe("buildCodexSpawnEnv", () => {
	it("prepends the executable directory to PATH without duplicating it", () => {
		const env1 = buildCodexSpawnEnv(
			"/Users/alice/.nvm/versions/node/v20.19.6/bin/codex",
			{ PATH: "/usr/bin:/bin" },
			"darwin",
		);
		expect(env1.PATH).toBe("/Users/alice/.nvm/versions/node/v20.19.6/bin:/usr/bin:/bin");

		const env2 = buildCodexSpawnEnv(
			"/Users/alice/.nvm/versions/node/v20.19.6/bin/codex",
			{ PATH: "/Users/alice/.nvm/versions/node/v20.19.6/bin:/usr/bin" },
			"darwin",
		);
		expect(env2.PATH).toBe("/Users/alice/.nvm/versions/node/v20.19.6/bin:/usr/bin");
	});
});
