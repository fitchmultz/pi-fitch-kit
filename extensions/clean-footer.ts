import { basename } from "node:path";
import type {
	ContextUsage,
	ExtensionAPI,
	ExtensionContext,
	ReadonlyFooterDataProvider,
	Theme,
} from "@earendil-works/pi-coding-agent";
import {
	EXECUTION_CWD_CHANGED_EVENT,
	resolveAgainstDir,
	resolveExecutionCwd,
} from "./execution-cwd.ts";
import { tui } from "./host.ts";
import { getDeferredEntries, getDeferredEntry } from "./session-entries.ts";

type SessionManager = ExtensionContext["sessionManager"];

/** Session facts the footer consumes from persisted entries. */
type FooterEntryInput = {
	type: string;
	name?: string | undefined;
	message?:
		| {
				role: string;
				usage?: { input: number; cacheRead: number; cacheWrite: number } | undefined;
		  }
		| undefined;
};

function formatCount(count: number): string {
	if (count < 1_000) {
		return String(count);
	}
	if (count < 10_000) {
		return `${(count / 1_000).toFixed(1)}k`;
	}
	if (count < 1_000_000) {
		return `${Math.round(count / 1_000)}k`;
	}
	return `${(count / 1_000_000).toFixed(1)}M`;
}

function sanitize(text: string): string {
	return text
		.replace(/[\r\n\t]/g, " ")
		.replace(/ +/g, " ")
		.trim();
}

const trimmedOrUndefined = (text: string | undefined): string | undefined => {
	if (text === undefined) {
		return undefined;
	}
	const trimmed = tui().replaceControlCharacters(text).trim();
	return trimmed === "" ? undefined : trimmed;
};

// File-wide facts include abandoned branches; usage belongs to the selected leaf.
class FooterSnapshot {
	sessionName: string | undefined;
	hasCacheActivity = false;
	latestCacheHitRate: number | undefined;
	dirty = true;
	private sessionId: string | undefined;
	private sessionFile: string | undefined;
	private knownLeaf: string | null = null;
	private needsFullReconcile = false;
	private factsDirty = false;
	private pendingLeaf: string | null | undefined;
	private leaf: string | null = null;
	private modelProvider: string | undefined;
	private modelId: string | undefined;
	private modelApi: unknown;
	private modelBaseUrl: string | undefined;
	private modelContextWindow: number | undefined;
	private usage: ContextUsage | undefined;

	invalidateFacts(ctx?: ExtensionContext, fullReconcile = false): void {
		this.factsDirty = true;
		this.needsFullReconcile ||= fullReconcile;
		this.pendingLeaf = ctx?.sessionManager.getLeafId();
		this.dirty = true;
	}

	isReadyFor(ctx: ExtensionContext): boolean {
		const manager = ctx.sessionManager;
		return (
			!this.needsFullReconcile &&
			this.sessionId === manager.getSessionId() &&
			this.sessionFile === manager.getSessionFile()
		);
	}

	reconcileFull(ctx: ExtensionContext): void {
		const manager = ctx.sessionManager;
		this.sessionId = manager.getSessionId();
		this.sessionFile = manager.getSessionFile();
		this.reconcileFromEntries(manager, manager.getLeafId());
		this.pendingLeaf = undefined;
		this.factsDirty = false;
		this.dirty = true;
	}

	settle(ctx?: ExtensionContext): void {
		this.pendingLeaf = undefined;
		if (ctx !== undefined && ctx.mode === "tui" && this.factsDirty) {
			const manager = ctx.sessionManager;
			this.refreshFacts(manager, manager.getLeafId());
			this.factsDirty = false;
		}
		this.dirty = true;
	}

	apply(entry: FooterEntryInput): void {
		if (entry.type === "session_info") {
			this.sessionName = trimmedOrUndefined(entry.name);
		}
		if (entry.type === "message") {
			this.applyUsage(entry);
		}
	}

	private applyUsage(entry: FooterEntryInput): void {
		const message = entry.message;
		if (message === undefined || message.role !== "assistant" || message.usage === undefined) {
			return;
		}
		const { input, cacheRead, cacheWrite } = message.usage;
		this.hasCacheActivity ||= cacheRead > 0 || cacheWrite > 0;
		const promptTokens = input + cacheRead + cacheWrite;
		this.latestCacheHitRate = promptTokens > 0 ? (cacheRead / promptTokens) * 100 : undefined;
	}

	read(ctx: ExtensionContext): ContextUsage | undefined {
		const manager = ctx.sessionManager;
		const sessionId = manager.getSessionId();
		const sessionFile = manager.getSessionFile();
		const leaf = manager.getLeafId();
		if (sessionId !== this.sessionId || sessionFile !== this.sessionFile) {
			this.resetFacts(sessionId, sessionFile);
			this.refreshFacts(manager, leaf);
		} else if (this.factsDue(leaf)) {
			this.refreshFacts(manager, leaf);
			if (this.pendingLeaf === undefined) {
				this.factsDirty = false;
			} else {
				this.pendingLeaf = leaf;
			}
		}
		if (this.dirty || leaf !== this.leaf || !this.modelMatches(ctx.model)) {
			this.usage = ctx.getContextUsage();
			this.recordUsageKey(leaf, ctx.model);
			this.dirty = false;
		}
		return this.usage;
	}

	private modelMatches(model: ExtensionContext["model"]): boolean {
		if (model === undefined) {
			return this.modelId === undefined;
		}
		return (
			model.provider === this.modelProvider &&
			model.id === this.modelId &&
			model.api === this.modelApi &&
			model.baseUrl === this.modelBaseUrl &&
			model.contextWindow === this.modelContextWindow
		);
	}

	private recordUsageKey(leaf: string | null, model: ExtensionContext["model"]): void {
		this.leaf = leaf;
		this.modelProvider = model?.provider;
		this.modelId = model?.id;
		this.modelApi = model?.api;
		this.modelBaseUrl = model?.baseUrl;
		this.modelContextWindow = model?.contextWindow;
	}

	private resetFacts(sessionId: string, sessionFile: string | undefined): void {
		this.sessionName = undefined;
		this.hasCacheActivity = false;
		this.latestCacheHitRate = undefined;
		this.knownLeaf = null;
		this.needsFullReconcile = false;
		this.factsDirty = false;
		this.pendingLeaf = undefined;
		this.sessionId = sessionId;
		this.sessionFile = sessionFile;
		this.dirty = true;
	}

	private factsDue(leaf: string | null): boolean {
		return this.factsDirty && (this.pendingLeaf === undefined || leaf !== this.pendingLeaf);
	}

	private refreshFacts(manager: SessionManager, leaf: string | null): void {
		if (!this.applyForwardDelta(manager, leaf)) {
			this.reconcileFromEntries(manager, leaf);
		}
	}

	private collectForwardDelta(
		manager: SessionManager,
		leaf: string | null,
	): FooterEntryInput[] | undefined {
		const delta: FooterEntryInput[] = [];
		const targetPending = this.pendingLeaf;
		let sawPending =
			targetPending === undefined || targetPending === this.knownLeaf || targetPending === leaf;
		let current = leaf;
		while (current !== this.knownLeaf) {
			if (current === null || current === "") {
				return undefined;
			}
			const entry = getDeferredEntry(manager, current);
			if (entry === undefined) {
				return undefined;
			}
			delta.push(entry);
			current = entry.parentId;
			sawPending ||= current === targetPending;
		}
		return sawPending ? delta : undefined;
	}

	private applyForwardDelta(manager: SessionManager, leaf: string | null): boolean {
		if (this.needsFullReconcile || typeof manager.getEntry !== "function") {
			return false;
		}
		const delta = this.collectForwardDelta(manager, leaf);
		if (delta === undefined) {
			return false;
		}
		for (let i = delta.length - 1; i >= 0; i -= 1) {
			const entry = delta[i];
			if (entry !== undefined) {
				this.apply(entry);
			}
		}
		this.knownLeaf = leaf;
		return true;
	}

	private reconcileFromEntries(manager: SessionManager, leaf: string | null): void {
		this.sessionName = undefined;
		this.hasCacheActivity = false;
		this.latestCacheHitRate = undefined;
		for (const entry of getDeferredEntries(manager)) {
			this.apply(entry);
		}
		this.knownLeaf = leaf;
		this.needsFullReconcile = false;
	}
}

/** Inputs shared by the footer render helpers. */
type FooterFrame = {
	ctx: ExtensionContext;
	theme: Theme;
	footerData: ReadonlyFooterDataProvider;
	snapshot: FooterSnapshot;
};

/** Context window from usage or the active model, or 0 when neither is known. */
const contextWindowOf = (frame: FooterFrame, usage: ContextUsage | undefined): number =>
	usage?.contextWindow ?? frame.ctx.model?.contextWindow ?? 0;

/** Context segment: usage percentage over window, tinted by pressure. */
const contextSegment = (frame: FooterFrame, usage: ContextUsage | undefined): string => {
	const contextWindow = contextWindowOf(frame, usage);
	const percent = usage?.percent ?? null;
	const text =
		percent === null
			? `?/${formatCount(contextWindow)}`
			: `${percent.toFixed(1)}%/${formatCount(contextWindow)}`;
	if (percent !== null && percent > 90) {
		return frame.theme.fg("error", text);
	}
	if (percent !== null && percent > 70) {
		return frame.theme.fg("warning", text);
	}
	return frame.theme.fg("dim", text);
};

type ActiveCwd = {
	readonly cwd: string;
	readonly sessionCwd: string;
	readonly hasExecutionCwd: boolean;
};

function activeExecutionCwd(pi: ExtensionAPI, ctx: ExtensionContext): ActiveCwd {
	const sessionCwd = ctx.sessionManager.getCwd();
	const hostExecutionCwd = "executionCwd" in ctx ? ctx.executionCwd : undefined;
	if (typeof hostExecutionCwd === "string" && hostExecutionCwd !== "") {
		return { cwd: hostExecutionCwd, sessionCwd, hasExecutionCwd: true };
	}
	const resolved = resolveExecutionCwd(pi, ctx, sessionCwd);
	if (resolved.cwd !== undefined) {
		return { cwd: resolved.cwd, sessionCwd, hasExecutionCwd: resolved.cwd !== sessionCwd };
	}
	return { cwd: sessionCwd, sessionCwd, hasExecutionCwd: false };
}

function parseCwdStatusPath(text: string, baseDir: string): string | undefined {
	const clean = tui()
		.stripTerminalSequences(text)
		.replace(/^cwd:\s*/i, "")
		.trim();
	if (clean === "") {
		return undefined;
	}
	return resolveAgainstDir(baseDir, clean);
}

function shouldHideCwdStatus(text: string, cwd: string): boolean {
	const statusPath = parseCwdStatusPath(text, cwd);
	if (statusPath === undefined) {
		return true;
	}
	return statusPath === resolveAgainstDir(cwd, ".");
}

function statusItems(footerData: ReadonlyFooterDataProvider, cwd: string): string[] {
	return [...footerData.getExtensionStatuses()]
		.filter(([key, text]) => key !== "cwd" || !shouldHideCwdStatus(text, cwd))
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([, text]) => sanitize(text));
}

// Keep oversized items intact until after name placement so a continuation is never a slot.
function packItems(items: string[], width: number, theme: Theme): string[] {
	const lines: string[] = [];
	const separator = theme.fg("dim", " • ");
	let current = "";
	for (const item of items) {
		const candidate = current === "" ? item : current + separator + item;
		if (current !== "" && tui().visibleWidth(candidate) > width) {
			lines.push(current);
			current = item;
		} else {
			current = candidate;
		}
	}
	if (current !== "") {
		lines.push(current);
	}
	return lines;
}

function modelLabels({ ctx, footerData }: FooterFrame): { short: string; full: string } {
	const model = tui().replaceControlCharacters(ctx.model?.id.split("/").pop() ?? "no-model");
	const persistent = "persistent" in ctx && ctx.persistent === true;
	const thinking =
		ctx.model?.reasoning === true
			? ` • ${persistent ? "persistent" : tui().replaceControlCharacters(ctx.thinkingLevel ?? "off")}`
			: "";
	const provider =
		footerData.getAvailableProviderCount() > 1 && ctx.model !== undefined
			? `(${tui().replaceControlCharacters(ctx.model.provider)}) `
			: "";
	return { short: model + thinking, full: provider + model + thinking };
}

// Prefer the header, then the row with the most room. Leave whole status items intact.
function nameSlot(lines: string[], needed: number, width: number, reserved: number) {
	let row = 0;
	let space = 0;
	for (const [index, line] of lines.entries()) {
		const remaining = width - tui().visibleWidth(line) - 2 - (index === 0 ? reserved : 0);
		if (remaining > space) {
			row = index;
			space = remaining;
		}
		if (space >= needed) {
			break;
		}
	}
	return { row, space };
}

function namedRows(
	rows: string[],
	name: string,
	width: number,
	theme: Theme,
	context?: string,
): string[] {
	const lines = [...rows];
	const reserved = context === undefined ? 0 : tui().visibleWidth(context) + 2;
	const needed = tui().visibleWidth(name);
	const { row, space } = nameSlot(lines, needed, width, reserved);
	const ownRow = space < Math.min(4, needed);
	if (name !== "" && !ownRow) {
		const text = theme.fg("accent", tui().truncateToWidth(name, space, "…"));
		lines[row] = `${text}  ${lines[row] ?? ""}`;
	}
	if (context !== undefined) {
		const left = lines[0] ?? "";
		lines[0] =
			left + " ".repeat(width - tui().visibleWidth(context) - tui().visibleWidth(left)) + context;
	}
	if (ownRow) {
		lines.unshift(theme.fg("accent", tui().truncateToWidth(name, width, "…")));
	}
	return lines.flatMap((line) =>
		tui().visibleWidth(line) > width ? tui().wrapTextWithAnsi(line, width) : [line],
	);
}

type RenderKey = {
	readonly width: number;
	readonly leaf: string | null;
	readonly scalarKey: string;
	readonly statuses: ReadonlyArray<readonly [string, string]>;
};

function buildModelKey(ctx: ExtensionContext, footerData: ReadonlyFooterDataProvider): string {
	const model = ctx.model;
	const persistent = "persistent" in ctx && ctx.persistent === true;
	const modelPart =
		model === undefined
			? ""
			: `${model.provider}\0${model.id}\0${String(model.reasoning)}\0${String(model.contextWindow)}`;
	return `${modelPart}\0${ctx.thinkingLevel ?? ""}\0${String(persistent)}\0${String(footerData.getAvailableProviderCount() > 1)}`;
}

function buildScalarKey(
	frame: FooterFrame,
	usage: ContextUsage | undefined,
	location: string,
	activeCwd: ActiveCwd,
): string {
	const { ctx, footerData, snapshot } = frame;
	const manager = ctx.sessionManager;
	return [
		manager.getSessionId(),
		manager.getSessionFile() ?? "",
		activeCwd.cwd,
		String(activeCwd.hasExecutionCwd),
		location,
		buildModelKey(ctx, footerData),
		String(usage?.percent ?? ""),
		String(usage?.contextWindow ?? ""),
		snapshot.sessionName ?? "",
		String(snapshot.hasCacheActivity),
		String(snapshot.latestCacheHitRate ?? ""),
	].join("\u0001");
}

function sameStatuses(
	current: ReadonlyMap<string, string>,
	cached: ReadonlyArray<readonly [string, string]>,
): boolean {
	if (current.size !== cached.length) {
		return false;
	}
	let index = 0;
	for (const [key, value] of current) {
		const prev = cached[index];
		if (prev === undefined || prev[0] !== key || prev[1] !== value) {
			return false;
		}
		index += 1;
	}
	return true;
}

function matchesRenderKey(
	cached: RenderKey,
	frame: FooterFrame,
	width: number,
	scalarKey: string,
	statuses: ReadonlyMap<string, string>,
): boolean {
	return (
		cached.width === width &&
		cached.leaf === frame.ctx.sessionManager.getLeafId() &&
		cached.scalarKey === scalarKey &&
		sameStatuses(statuses, cached.statuses)
	);
}

function renderFooter(
	frame: FooterFrame,
	width: number,
	usage: ContextUsage | undefined,
	location: string,
	activeCwd: ActiveCwd,
): string[] {
	const { theme, footerData, snapshot } = frame;
	const context = contextSegment(frame, usage);
	const { short, full } = modelLabels(frame);
	const name = snapshot.sessionName ?? "";
	const items = statusItems(footerData, activeCwd.cwd);
	const reserved = tui().visibleWidth(context) + 2;
	const header = tui().visibleWidth(short) + reserved <= width;
	const nameWidth = name !== "" ? tui().visibleWidth(name) + 2 : 0;
	const available = width - reserved - nameWidth;
	const prefix =
		tui().visibleWidth(location) + 2 + tui().visibleWidth(short) <= available
			? `${location}  `
			: "";
	let suffix = "";
	if (snapshot.hasCacheActivity && snapshot.latestCacheHitRate !== undefined) {
		const cache = `CH${snapshot.latestCacheHitRate.toFixed(1)}%`;
		if (tui().visibleWidth(prefix + short + "  " + cache) <= available) {
			suffix = `  ${cache}`;
		} else {
			items.unshift(theme.fg("dim", cache));
		}
	}
	const label = tui().visibleWidth(prefix + full + suffix) <= available ? full : short;
	const model = theme.fg("dim", prefix + label + suffix);
	const lines = header
		? [model, ...packItems(items, width, theme)]
		: packItems([model, context, ...items], width, theme);
	return namedRows(lines, name, width, theme, header ? context : undefined);
}

function installFooter(pi: ExtensionAPI, ctx: ExtensionContext, snapshot: FooterSnapshot): void {
	ctx.ui.setFooter((tuiHandle, theme, footerData) => {
		const frame: FooterFrame = { ctx, theme, footerData, snapshot };
		let cached: { key: RenderKey; lines: string[] } | undefined;
		let locationCache:
			| { cwd: string; branch: string | null; directory: string; location: string }
			| undefined;
		const unsubscribeCwd = pi.events.on(EXECUTION_CWD_CHANGED_EVENT, () => {
			cached = undefined;
			locationCache = undefined;
			tuiHandle.requestRender();
		});
		return {
			dispose() {
				unsubscribeCwd();
			},
			invalidate() {
				cached = undefined;
			},
			render(rawWidth: number): string[] {
				const width = Math.max(1, rawWidth);
				const usage = snapshot.read(ctx);
				const statuses = footerData.getExtensionStatuses();
				const activeCwd = activeExecutionCwd(pi, ctx);
				const { cwd } = activeCwd;
				const branch = cwd === activeCwd.sessionCwd ? footerData.getGitBranch() : null;
				const cachedLocation = locationCache;
				let location: string;
				if (
					cachedLocation !== undefined &&
					cachedLocation.cwd === cwd &&
					cachedLocation.branch === branch
				) {
					location = cachedLocation.location;
				} else {
					let directory: string;
					if (cachedLocation !== undefined && cachedLocation.cwd === cwd) {
						directory = cachedLocation.directory;
					} else {
						const base = basename(cwd);
						directory = base === "" ? cwd : base;
					}
					location = tui().replaceControlCharacters(
						branch === null ? directory : `${directory}@${branch}`,
					);
					locationCache = { cwd, branch, directory, location };
				}
				const scalarKey = buildScalarKey(frame, usage, location, activeCwd);
				if (
					cached !== undefined &&
					matchesRenderKey(cached.key, frame, width, scalarKey, statuses)
				) {
					return cached.lines;
				}
				const lines = renderFooter(frame, width, usage, location, activeCwd);
				cached = {
					key: {
						width,
						leaf: ctx.sessionManager.getLeafId(),
						scalarKey,
						statuses: [...statuses],
					},
					lines,
				};
				return lines;
			},
		};
	});
}

function cleanFooter(pi: ExtensionAPI): void {
	let enabled = true;
	let snapshot = new FooterSnapshot();

	pi.on("message_end", (event, ctx) => {
		if (!enabled) {
			return;
		}
		if (event.message.role === "assistant") {
			snapshot.invalidateFacts(ctx);
		}
		snapshot.dirty = true;
	});
	pi.on("session_info_changed", (event) => {
		if (!enabled) {
			return;
		}
		snapshot.apply({ type: "session_info", name: event.name });
	});
	const dirtyUsage = () => {
		if (!enabled) {
			return;
		}
		snapshot.dirty = true;
	};
	const reconcileTree = (_event: unknown, ctx: ExtensionContext) => {
		if (!enabled) {
			return;
		}
		if (ctx.mode === "tui") {
			snapshot.reconcileFull(ctx);
		} else {
			snapshot.invalidateFacts(undefined, true);
		}
	};
	pi.on("session_tree", reconcileTree);
	pi.on("session_compact", reconcileTree);
	pi.on("model_select", dirtyUsage);
	pi.on("agent_settled", (_event, ctx) => {
		if (!enabled) {
			return;
		}
		snapshot.settle(ctx);
	});

	pi.on("session_start", (event, ctx) => {
		snapshot = new FooterSnapshot();
		if (event.reason === "startup") {
			enabled = true;
		}
		if (enabled && ctx.mode === "tui") {
			snapshot.reconcileFull(ctx);
			installFooter(pi, ctx, snapshot);
		}
	});

	pi.registerCommand("clean-footer", {
		description: "Toggle the compact footer without cumulative usage counters",
		handler: async (_args, ctx) => {
			if (!ctx.hasUI) {
				process.stderr.write("Clean footer requires interactive mode\n");
				return;
			}
			if (ctx.mode !== "tui") {
				ctx.ui.notify("Clean footer requires interactive mode", "warning");
				return;
			}
			enabled = !enabled;
			if (enabled) {
				if (!snapshot.isReadyFor(ctx)) {
					snapshot.reconcileFull(ctx);
				}
				installFooter(pi, ctx, snapshot);
			} else {
				snapshot.invalidateFacts(undefined, true);
				ctx.ui.setFooter(undefined);
			}
			ctx.ui.notify(`Clean footer ${enabled ? "enabled" : "disabled"}`, "info");
		},
	});
}

export default Object.assign(cleanFooter, { supportsLiveSteering: true as const });
