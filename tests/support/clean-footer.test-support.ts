import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Mock, TestContext } from "node:test";
import {
	type AssistantMessage,
	fauxAssistantMessage,
	fauxProvider,
	InMemoryCredentialStore,
} from "@earendil-works/pi-ai";
import {
	type AgentSession,
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionFactory,
	type ExtensionUIContext,
	initTheme,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { type Component, stripTerminalSequences, TuiMainScreen } from "@earendil-works/pi-tui";
import { KIT_ROOT, memoryTerminal } from "./folded-extensions-harness.test-support.ts";
import { disposeSession } from "./test-harness.test-support.ts";

export function cacheReply(input: number, cacheRead: number, cacheWrite = 0): AssistantMessage {
	const message = fauxAssistantMessage("ok");
	return {
		...message,
		usage: {
			...message.usage,
			input,
			cacheRead,
			cacheWrite,
			totalTokens: input + cacheRead + cacheWrite + message.usage.output,
		},
	};
}

type FooterComponent = Component & { dispose?: () => void };
type Faux = ReturnType<typeof fauxProvider>;

interface FooterFixture {
	start: (mode?: "tui" | "rpc") => Promise<void>;
	cwd: string;
	journal: SessionManager;
	session: AgentSession;
	model: NonNullable<ReturnType<Faux["getModel"]>>;
	faux: Faux;
	redraws: Mock<TuiMainScreen["requestRender"]>;
	statuses: Map<string, string>;
	location: { branch: string | null; providers: number };
	notify: Mock<ExtensionUIContext["notify"]>;
	installed: () => boolean;
	component: () => FooterComponent;
	render: (width?: number) => string;
}

export async function footerSession(
	t: TestContext,
	options: {
		journal?: (cwd: string) => SessionManager;
		extensions?: ExtensionFactory[];
		turns?: true;
	} = {},
): Promise<FooterFixture> {
	const workspace = mkdtempDisposableSync(join(tmpdir(), "pi-footer-"));
	const resources: { session?: AgentSession } = {};
	let footer: FooterComponent | undefined;
	t.after(async () => {
		try {
			footer?.dispose?.();
		} finally {
			try {
				await disposeSession(resources.session);
			} finally {
				workspace.remove();
			}
		}
	});
	const cwd = join(workspace.path, "project");
	mkdirSync(cwd);
	const agentDir = join(workspace.path, "agent");
	mkdirSync(agentDir);
	const journal = options.journal?.(cwd) ?? SessionManager.inMemory(cwd);
	const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false } });
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		additionalExtensionPaths: [join(KIT_ROOT, "extensions/clean-footer.ts")],
		extensionFactories: options.extensions ?? [],
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
	});
	await resourceLoader.reload();
	const faux = fauxProvider({
		models: [{ id: "footer-model", contextWindow: 200_000, reasoning: true }],
	});
	const model = faux.getModel();
	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	if (options.turns === true) {
		modelRuntime.registerNativeProvider(faux.provider);
		await modelRuntime.refresh({ allowNetwork: false });
	}
	const loaded = await createAgentSession({
		cwd,
		agentDir,
		model,
		modelRuntime,
		settingsManager,
		sessionManager: journal,
		resourceLoader,
		tools: [],
	});
	assert.deepEqual(loaded.extensionsResult.errors, []);
	const active = loaded.session;
	resources.session = active;
	initTheme("dark", false);
	const tui = new TuiMainScreen(memoryTerminal().terminal);
	const redraws = t.mock.method(tui, "requestRender", () => {});
	const statuses = new Map<string, string>();
	const location: { branch: string | null; providers: number } = { branch: "main", providers: 1 };
	const notify = t.mock.fn<ExtensionUIContext["notify"]>();
	const start = async (mode: "tui" | "rpc" = "tui") => {
		const ui = active.extensionRunner.createContext().ui;
		await active.bindExtensions({
			mode,
			uiContext: {
				...ui,
				notify,
				setFooter: (factory) => {
					footer?.dispose?.();
					footer = factory?.(tui, ui.theme, {
						getGitBranch: () => location.branch,
						onBranchChange: () => () => undefined,
						getAvailableProviderCount: () => location.providers,
						getExtensionStatuses: () => statuses,
					});
				},
			},
			onError: ({ error }) => assert.fail(error),
		});
	};
	const component = () => {
		assert.ok(footer, "compact footer is installed");
		return footer;
	};
	return {
		start,
		cwd,
		journal,
		session: active,
		model,
		faux,
		redraws,
		statuses,
		location,
		notify,
		installed: (): boolean => footer !== undefined,
		component,
		render: (width = 120): string =>
			component().render(width).map(stripTerminalSequences).join("\n"),
	};
}
