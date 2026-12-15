import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { createEmptyDocument } from "../../src/lib/ai-edition/schema";
import { createSession, runChat, selectSession } from "./chat-service";
import type { LlmConfigStore } from "./llm-config-store";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:child_process")>()),
	spawn,
}));
vi.mock("./codex-discovery", () => ({
	findCodexBinary: async () => "/mock/codex",
	buildCodexSpawnEnv: () => ({}),
}));

afterEach(() => {
	vi.useRealTimers();
});

it.each([
	"failed",
	"exit",
	"timeout",
	"completed",
])("Codex %s after streaming and editing", async (outcome) => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const proc = Object.assign(new EventEmitter(), {
		stdin: new PassThrough(),
		stdout: new PassThrough(),
		stderr: new PassThrough(),
		exitCode: null,
		signalCode: null,
		kill: (): boolean => proc.emit("exit", 0),
	});
	spawn.mockReturnValueOnce(proc);
	const send = (msg: unknown) => proc.stdout.write(`${JSON.stringify(msg)}\n`);
	const edited = vi.fn();
	proc.stdin.on("data", (chunk) => {
		const { id, method, result } = JSON.parse(chunk.toString());
		if (method === "initialized") return;
		if (id === "edit") {
			edited(result.success);
			if (outcome === "exit") proc.emit("exit", 1);
			else if (outcome !== "timeout")
				send({ method: "turn/completed", params: { turn: { status: outcome } } });
			return;
		}
		send({
			id,
			result: { account: { type: "chatgpt" }, data: [], thread: { id: "t" }, turn: { id: "1" } },
		});
		if (method === "turn/start") {
			send({ method: "item/agentMessage/delta", params: { delta: "Editing…" } });
			send({
				id: "edit",
				method: "item/tool/call",
				params: { tool: "setVideoStyle", arguments: { padding: 35 } },
			});
		}
	});
	const config = {
		getConfig: () => ({ provider: "codex-cli", model: "" }),
		getCredential: () => null,
	} as unknown as LlmConfigStore;
	const projectId = `test-${outcome}`;
	const doc = createEmptyDocument({ projectId, title: "Test" });
	const session = createSession(projectId);
	const response = runChat(projectId, session.id, "Add padding", config, doc);
	if (outcome === "timeout") {
		await vi.waitFor(() => expect(edited).toHaveBeenCalledWith(true));
		await vi.advanceTimersByTimeAsync(180000);
	}
	const answer = await response;
	expect(edited).toHaveBeenCalledWith(true);
	if (outcome === "completed") {
		expect(answer.success).toBe(true);
		expect(answer.document).toMatchObject({ legacyEditor: { padding: 35 } });
	} else {
		expect(answer.success).toBe(false);
		expect(answer.document).toBeUndefined();
		expect(selectSession(projectId, session.id)?.messages).toHaveLength(1);
		if (outcome === "exit") expect(answer.error).toContain("exited unexpectedly");
	}
});
