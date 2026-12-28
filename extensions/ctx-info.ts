import { isDeepStrictEqual } from "node:util";
import type * as codingAgent from "@earendil-works/pi-coding-agent";
import { codingAgent as sdk } from "./host.ts";
import { onReadOnlyContext, type ReadonlyContext } from "./hook-options.ts";
import {
	getCurrentSystemMessage,
	getSystemMessageText,
	type SystemMessage,
} from "@earendil-works/pi-ai";
import type * as Breakdown from "./ctx-info/breakdown.ts";
import {
	activeTools,
	prepareCodemodePreview,
	previewTools,
	type CodemodePreview,
} from "./ctx-info/loadout.ts";
import { resolveExecutionCwd } from "./execution-cwd.ts";
import { getDeferredBranch } from "./session-entries.ts";
import { PREVIEW_SECTIONS_EVENT, type PreviewSectionsRequest } from "./system-prompt-preview.ts";
import type {
	OverlayCustomFactory,
	OverlayKeybindings,
	OverlayTheme,
	OverlayTui,
	Snapshot,
} from "./ctx-info/overlay.ts";

export type { OverlayCustomFactory, OverlayKeybindings, OverlayTheme, OverlayTui };

type ExtensionAPI = codingAgent.ExtensionAPI;
type ExtensionCommandContext = codingAgent.ExtensionCommandContext;
type ExtensionContext = codingAgent.ExtensionContext;
type Skill = codingAgent.Skill;
type SessionEntry = codingAgent.SessionEntry;
type SystemPromptOptions = ReturnType<CtxCommandContext["getSystemPromptOptions"]>;
type SystemPromptSectionsBuilder = (input: SystemPromptOptions) => Record<string, string>;
type EstimateTokensWithModel = (
	message: Parameters<ReturnType<typeof sdk>["estimateTokens"]>[0],
	hiddenDeclarations?: ReadonlySet<string>,
	model?: ExtensionContext["model"],
) => number;

type CtxCommandContext = ExtensionCommandContext;
type CtxSessionContext = Pick<ExtensionContext, "sessionManager" | "model" | "getSystemPrompt">;

interface PreparedPrompt {
	key: ReturnType<typeof promptKey>;
	selected: ReturnType<typeof modelKey>;
	request: ReturnType<typeof modelKey>;
	text: string;
	sections: SystemMessage["sections"];
	tools: NonNullable<SystemMessage["toolsAdded"]>;
	leaf: string | null;
	settledPrompt?: string;
}

type SystemSectionsInput = Pick<
	Breakdown.BreakdownInput,
	"contextFiles" | "skills" | "projectContextSection" | "skillsSection" | "sections"
>;

const DEFAULT_SELECTED_TOOLS = ["read", "bash", "edit", "write"] as const;
const SKILL_READERS = ["read", "bash"] as const;

function isSectionsRecord(value: unknown): value is Record<string, string> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return false;
	}
	return Object.values(value).every((entry) => typeof entry === "string");
}

function resolveHostSectionsBuilder(module: unknown): SystemPromptSectionsBuilder | undefined {
	if (
		typeof module !== "object" ||
		module === null ||
		!("buildSystemPromptSections" in module) ||
		typeof module.buildSystemPromptSections !== "function"
	) {
		return undefined;
	}
	const fn = module.buildSystemPromptSections;
	return (input) => {
		const built: unknown = Reflect.apply(fn, module, [input]);
		return isSectionsRecord(built) ? built : {};
	};
}

// Pi returns fresh tool metadata with shared schema references. Keep the snapshot
// and compare it only when /ctx opens or refreshes, never serialize it per request.
function promptKey(ctx: CtxSessionContext, pi: ExtensionAPI) {
	return {
		sessionId: ctx.sessionManager.getSessionId(),
		tools: activeTools(pi),
	};
}

function modelKey(model: ExtensionContext["model"]) {
	return model === undefined ? undefined : { provider: model.provider, id: model.id };
}

function sameContextBoundary(branch: readonly SessionEntry[], prepared: PreparedPrompt): boolean {
	for (const entry of branch.toReversed()) {
		if (entry.id === prepared.leaf) {
			return true;
		}
		if (entry.type === "compaction") {
			return false;
		}
	}
	return prepared.leaf === null;
}

/** Whether the last prepared request still describes the current session context. */
function matchesPreparedPrompt(
	ctx: CtxSessionContext,
	prepared: PreparedPrompt,
	pi: ExtensionAPI,
	branch: readonly SessionEntry[],
): boolean {
	const current = modelKey(ctx.model);
	if (
		!isDeepStrictEqual(current, prepared.request) &&
		(prepared.selected === undefined || !isDeepStrictEqual(current, prepared.selected))
	) {
		return false;
	}
	if (!isDeepStrictEqual(prepared.key, promptKey(ctx, pi))) {
		return false;
	}
	if (prepared.settledPrompt !== undefined && prepared.settledPrompt !== ctx.getSystemPrompt()) {
		return false;
	}
	return sameContextBoundary(branch, prepared);
}

function invocableSkills(skills: readonly Skill[]): Breakdown.BreakdownInput["skills"] {
	return skills
		.filter((skill) => sdk().formatSkillsForPrompt([skill]).length > 0)
		.map((skill) => ({
			name: skill.name,
			description: skill.description,
		}));
}

function preparedSectionsInput(
	options: SystemPromptOptions,
	sections: NonNullable<SystemMessage["sections"]>,
): SystemSectionsInput {
	const projectContextSection = sections.project_context ?? "";
	const skillsSection = sections.skills ?? "";
	return {
		contextFiles: projectContextSection.length > 0 ? (options.contextFiles ?? []) : [],
		skills: skillsSection.length > 0 ? invocableSkills(options.skills ?? []) : [],
		projectContextSection,
		skillsSection,
		sections,
	};
}

function resolveSkillFileReadTool(
	options: SystemPromptOptions,
): "read" | "bash" | "indirect" | undefined {
	const selectedTools = new Set(options.selectedTools ?? DEFAULT_SELECTED_TOOLS);
	const hiddenTools = new Set(options.hiddenTools ?? []);
	return (
		SKILL_READERS.find((tool) => selectedTools.has(tool) && !hiddenTools.has(tool)) ??
		(SKILL_READERS.some((tool) => selectedTools.has(tool)) ? "indirect" : undefined)
	);
}

function renderProjectContextBody(
	contextFiles: NonNullable<SystemPromptOptions["contextFiles"]>,
): string {
	if (contextFiles.length === 0) {
		return "";
	}
	return [
		"Project-specific instructions and guidelines:",
		...contextFiles.map(
			({ path, content }) =>
				`<project_instructions path="${path}">\n${content}\n</project_instructions>`,
		),
	].join("\n\n");
}

function wrapSection(tag: string, body: string): string {
	return body.length > 0 ? `<${tag}>\n${body}\n</${tag}>` : "";
}

function fallbackSectionsOnOfficialHost(options: SystemPromptOptions): SystemSectionsInput {
	const skills = options.skills ?? [];
	const skillFileReadTool = resolveSkillFileReadTool(options);
	const builtSkills =
		skillFileReadTool !== undefined && skills.length > 0
			? sdk().formatSkillsForPrompt(skills, skillFileReadTool).trim()
			: "";
	const customSections = options.sections ?? {};
	const projectContextBody =
		customSections.project_context !== undefined && customSections.project_context.length > 0
			? customSections.project_context
			: renderProjectContextBody(options.contextFiles ?? []);
	const skillsBody =
		customSections.skills !== undefined && customSections.skills.length > 0
			? customSections.skills
			: builtSkills;
	return preparedSectionsInput(options, {
		...Object.fromEntries(
			Object.entries(customSections).map(([name, body]) => [name, wrapSection(name, body)]),
		),
		project_context: wrapSection("project_context", projectContextBody),
		skills: wrapSection("skills", skillsBody),
	});
}

function fallbackSectionsInput(
	options: SystemPromptOptions,
	hostBuildSystemPromptSections = resolveHostSectionsBuilder(sdk()),
): SystemSectionsInput {
	if (options.forceSystemPrompt !== undefined) {
		return { contextFiles: [], skills: [], projectContextSection: "", skillsSection: "" };
	}
	if (hostBuildSystemPromptSections !== undefined) {
		return preparedSectionsInput(options, hostBuildSystemPromptSections(options));
	}
	return fallbackSectionsOnOfficialHost(options);
}

function previewPrompt(
	ctx: CtxCommandContext,
	pi: ExtensionAPI,
	base: SystemPromptOptions,
	codemodePreview: CodemodePreview,
) {
	const cwd = resolveExecutionCwd(pi, ctx, base.cwd).cwd ?? base.cwd;
	const sections = { ...base.sections };
	if (base.forceSystemPrompt === undefined) {
		const request: PreviewSectionsRequest = { ctx, sections };
		pi.events.emit(PREVIEW_SECTIONS_EVENT, request);
		codemodePreview.populateSections(sections, { ...base, cwd }, ctx);
	}
	const hostSectionsBuilder = resolveHostSectionsBuilder(sdk());
	const areas = fallbackSectionsInput({ ...base, cwd, sections }, hostSectionsBuilder);
	const additions = Object.fromEntries(
		Object.entries(areas.sections ?? {}).filter(
			([name]) => sections[name] !== undefined && base.sections?.[name] === undefined,
		),
	);
	const rebuiltSections =
		cwd !== base.cwd && hostSectionsBuilder !== undefined ? areas.sections : undefined;
	const systemPrompt = getSystemMessageText(
		rebuiltSections !== undefined && Object.keys(rebuiltSections).length > 0
			? {
					role: "system",
					content: "",
					sections: rebuiltSections,
					timestamp: 0,
				}
			: {
					role: "system",
					content: ctx.getSystemPrompt(),
					sections: additions,
					timestamp: 0,
				},
	);
	return { ...areas, systemPrompt };
}

function takeSnapshot(
	ctx: CtxCommandContext,
	pi: ExtensionAPI,
	codemodePreview: CodemodePreview,
	prepared: PreparedPrompt | undefined,
	{ buildBreakdown, sanitizeLabel }: typeof Breakdown,
): Snapshot {
	const base = ctx.getSystemPromptOptions();
	const branch = getDeferredBranch(ctx.sessionManager);
	const { buildSessionProjection, estimateTokens } = sdk();
	const estimateWithModel: EstimateTokensWithModel = estimateTokens;
	const projection = buildSessionProjection(branch, ctx.sessionManager.getLeafId());
	const observed =
		prepared !== undefined && matchesPreparedPrompt(ctx, prepared, pi, branch)
			? prepared
			: undefined;
	const input: Breakdown.BreakdownInput = {
		...(observed === undefined
			? previewPrompt(ctx, pi, base, codemodePreview)
			: observedPrompt(base, observed)),
		tools: snapshotTools(pi, base, codemodePreview, observed),
		// The projection counts the active branch and compaction window without hydrating archived images.
		messages: projection.messages.map((message) =>
			Object.assign({}, message, {
				tokens: estimateWithModel(message, undefined, ctx.model),
			}),
		),
	};
	const usage = ctx.getContextUsage();
	return {
		breakdown: buildBreakdown(input),
		usage,
		modelId: sanitizeLabel(ctx.model?.id ?? "unknown model"),
		contextWindow: usage?.contextWindow ?? ctx.model?.contextWindow,
		promptSource: observed === undefined ? "current" : "prepared",
	};
}

function observedPrompt(base: SystemPromptOptions, prepared: PreparedPrompt) {
	return { ...preparedSectionsInput(base, prepared.sections ?? {}), systemPrompt: prepared.text };
}

function snapshotTools(
	pi: ExtensionAPI,
	base: SystemPromptOptions,
	preview: CodemodePreview,
	observed: PreparedPrompt | undefined,
) {
	const hidden = base.hiddenTools ?? [];
	return observed === undefined
		? previewTools(pi, hidden, preview.prepareLoadout)
		: observed.tools.filter((tool) => !hidden.includes(tool.name));
}

function registerCtx(pi: ExtensionAPI): void {
	let codemodePreviewPromise: Promise<CodemodePreview> | undefined;
	const getCodemodePreview = (): Promise<CodemodePreview> => {
		codemodePreviewPromise ??= prepareCodemodePreview(pi);
		return codemodePreviewPromise;
	};
	let prepared: PreparedPrompt | undefined;
	let selected: ReturnType<typeof modelKey>;
	let pending: ReadonlyContext["messages"] | undefined;
	onReadOnlyContext(pi, (event, ctx?: ExtensionContext) => {
		// Context preparation still sees the virtual model, before provider routing.
		selected ??= modelKey(ctx?.model);
		pending = event.messages;
	});
	pi.on("before_provider_request", (_event, ctx) => {
		// Posthorse updates the same system message after this extension's context hook.
		// Replay only after all context handlers have finished, then drop the reference.
		if (pending === undefined) {
			return;
		}
		if (!ctx.hasUI || ctx.mode !== "tui") {
			clearPrompt();
			return;
		}
		const system = getCurrentSystemMessage(pending);
		pending = undefined;
		if (system !== undefined) {
			prepared = {
				key: promptKey(ctx, pi),
				selected,
				request: modelKey(ctx.model),
				text: getSystemMessageText(system),
				sections: system.sections,
				tools: system.toolsAdded ?? [],
				leaf: ctx.sessionManager.getLeafId(),
			};
		}
	});
	pi.on("agent_settled", (_event, ctx) => {
		pending = undefined;
		if (!ctx.hasUI || ctx.mode !== "tui") {
			clearPrompt();
			return;
		}
		if (prepared && prepared.settledPrompt === undefined) {
			prepared.settledPrompt = ctx.getSystemPrompt();
		}
	});
	const clearPrompt = () => {
		pending = undefined;
		prepared = undefined;
	};
	pi.on("session_start", (_event, ctx) => {
		clearPrompt();
		selected = modelKey(ctx.model);
	});
	pi.on("session_tree", clearPrompt);
	pi.on("session_compact", clearPrompt);
	pi.on("model_select", (event) => {
		clearPrompt();
		selected = modelKey(event.model);
	});

	pi.registerCommand("ctx", {
		description: "Visual breakdown of what occupies the session context",
		handler: async (_args: string, ctx: CtxCommandContext): Promise<void> => {
			if (!ctx.hasUI) {
				process.stderr.write("/ctx requires interactive mode\n");
				return;
			}
			if (ctx.mode !== "tui") {
				ctx.ui.notify("/ctx requires interactive mode", "warning");
				return;
			}
			const { CtxOverlay } = await import("./ctx-info/overlay.ts");
			const breakdown = await import("./ctx-info/breakdown.ts");
			const codemodePreview = await getCodemodePreview();
			const readSnapshot = () => takeSnapshot(ctx, pi, codemodePreview, prepared, breakdown);
			const snapshot = readSnapshot();
			await ctx.ui.custom(
				(tui: OverlayTui, theme: OverlayTheme, keybindings: OverlayKeybindings, done) =>
					new CtxOverlay({
						snapshot,
						tui,
						theme,
						keybindings,
						onClose: () => done(null),
						onRefresh: readSnapshot,
					}),
				{ overlay: true, overlayOptions: { width: "85%", maxHeight: "85%", anchor: "center" } },
			);
		},
	});
}

export default Object.assign(registerCtx, { supportsLiveSteering: true as const });
