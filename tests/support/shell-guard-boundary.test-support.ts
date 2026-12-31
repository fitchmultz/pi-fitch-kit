import assert from "node:assert/strict";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	InMemoryCredentialStore,
} from "@earendil-works/pi-ai";
import * as sdk from "@earendil-works/pi-coding-agent";
import { disposeSession, isRecord } from "./test-harness.test-support.ts";

const hasBackgroundCommand = (
	host: unknown,
): host is { createBackgroundCommandExtension: () => sdk.ExtensionFactory } =>
	isRecord(host) && typeof host["createBackgroundCommandExtension"] === "function";

const detachedShellFactory = (host: unknown): sdk.ExtensionFactory | undefined =>
	hasBackgroundCommand(host) ? host.createBackgroundCommandExtension() : undefined;

type ShellToolInput = Parameters<typeof fauxToolCall>[1];

type ShellGuardSession = {
	cwd: string;
	session: sdk.AgentSession;
	call: (name: string, input: ShellToolInput) => Promise<string>;
	hasBackground: boolean;
};

export async function shellGuardSession(
	t: TestContext,
	guard: "backtick-guard" | "tmux-guard",
	fixtures: readonly sdk.ExtensionFactory[] = [],
): Promise<ShellGuardSession> {
	const workspace = mkdtempDisposableSync(join(tmpdir(), "pi-shell-guard-"));
	const cwd = workspace.path;
	const background = detachedShellFactory(sdk);
	const faux = fauxProvider();
	const journal = sdk.SessionManager.inMemory(cwd);
	const active = (async () => {
		const runtime = await sdk.ModelRuntime.create({
			credentials: new InMemoryCredentialStore(),
			modelsPath: null,
			allowModelNetwork: false,
			refreshOnCreate: false,
		});
		const settingsManager = sdk.SettingsManager.inMemory({
			compaction: { enabled: false },
			retry: { enabled: false },
		});
		const loader = new sdk.DefaultResourceLoader({
			cwd,
			agentDir: cwd,
			settingsManager,
			additionalExtensionPaths: [join(import.meta.dirname, `../../extensions/${guard}.ts`)],
			extensionFactories: [
				sdk.createCodemodeExtension(),
				...(background === undefined ? [] : [background]),
				(pi) => pi.registerProvider(faux.provider),
				...fixtures,
			],
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		await loader.reload();
		assert.deepEqual(loader.getExtensions().errors, []);
		return sdk.createAgentSession({
			cwd,
			agentDir: cwd,
			modelRuntime: runtime,
			resourceLoader: loader,
			settingsManager,
			sessionManager: journal,
			tools: ["bash", "codemode", ...(background === undefined ? [] : ["background_command"])],
		});
	})();
	t.after(async () => {
		try {
			const result = await active.catch(() => undefined);
			await disposeSession(result?.session);
		} finally {
			workspace.remove();
		}
	});
	const { session } = await active;
	await session.bindExtensions({ onError: ({ error }) => assert.fail(error) });
	await session.setModel(faux.getModel());

	const call = async (name: string, input: ShellToolInput): Promise<string> => {
		const tool = fauxToolCall(name, input);
		faux.setResponses([
			fauxAssistantMessage([tool], { stopReason: "toolUse" }),
			fauxAssistantMessage("Done."),
		]);
		await session.prompt(`Call ${name}.`);
		await session.waitForIdle();
		for (const entry of journal.getBranch().toReversed()) {
			if (
				entry.type === "message" &&
				entry.message.role === "toolResult" &&
				entry.message.toolCallId === tool.id
			) {
				return entry.message.content
					.flatMap((part) => (part.type === "text" ? [part.text] : []))
					.join("\n");
			}
		}
		assert.fail(`Pi recorded no result for ${name}`);
	};
	return { cwd, session, call, hasBackground: background !== undefined };
}
