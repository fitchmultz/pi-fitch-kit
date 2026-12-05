import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import type {
	ContextUsage,
	ExtensionAPI,
	ExtensionContext,
	ReadonlyFooterDataProvider,
	Theme,
} from "@earendil-works/pi-coding-agent";
import {
	indexedColor,
	replaceControlCharacters,
	styleText,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { resolveExecutionCwd } from "./execution-cwd.ts";
import { getDeferredEntries } from "./session-entries.ts";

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

function formatCwd(cwd: string): string {
	const resolved = resolve(cwd);
	if (resolved === homedir()) {
		return "~";
	}
	// ponytail: last two segments are the disambiguator (repo, or repo/slug for worktrees); full path if ever needed
	return resolved.split(sep).filter(Boolean).slice(-2).join(sep);
}

// Low-chroma xterm-256 tones: identity without neon; stays quiet next to a single-hue theme.
const REPO_COLORS = [66, 72, 96, 102, 108, 132, 138, 144, 151, 174, 180, 187];

function repoColor(key: string): number {
	let hash = 5381;
	for (const char of key) {
		hash = ((hash << 5) + hash + char.charCodeAt(0)) >>> 0;
	}
	// The hash is unsigned and the palette is non-empty, so the index always lands in range;
	// 66 is the fallback tone if that ever changes.
	return REPO_COLORS[hash % REPO_COLORS.length] ?? 66;
}

function findRepoRoot(cwd: string): string | undefined {
	const home = homedir();
	let dir = resolve(cwd);
	while (true) {
		// A home-dir dotfiles repo is not a project; show the path instead.
		if (existsSync(join(dir, ".git"))) {
			return dir === home ? undefined : dir;
		}
		if (dir === home) {
			return undefined;
		}
		const parent = dirname(dir);
		if (parent === dir) {
			return undefined;
		}
		dir = parent;
	}
}

// worktrees/<repo>/<slug>: color keys on the repo, slug stays for disambiguation.
function repoName(root: string): { text: string; key: string } {
	return basename(dirname(dirname(root))) === "worktrees"
		? { text: `${basename(dirname(root))}/${basename(root)}`, key: dirname(root) }
		: { text: basename(root), key: root };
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
	const trimmed = replaceControlCharacters(text).trim();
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
	private entryCount = 0;
	private factsDirty = false;
	private pendingLeaf: string | null | undefined;
	private leaf: string | null = null;
	private modelProvider: string | undefined;
	private modelId: string | undefined;
	private modelApi: unknown;
	private modelBaseUrl: string | undefined;
	private modelContextWindow: number | undefined;
	private usage: ContextUsage | undefined;

	invalidateFacts(ctx?: ExtensionContext): void {
		this.factsDirty = true;
		this.pendingLeaf = ctx?.sessionManager.getLeafId();
		this.dirty = true;
	}

	settle(): void {
		this.pendingLeaf = undefined;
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
		const bootstrap = sessionId !== this.sessionId || sessionFile !== this.sessionFile;
		const leaf = manager.getLeafId();
		if (bootstrap) {
			this.resetFacts(sessionId, sessionFile);
		}
		if (bootstrap || this.factsDue(leaf)) {
			this.reconcileFacts(manager, leaf);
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
		this.entryCount = 0;
		this.sessionId = sessionId;
		this.sessionFile = sessionFile;
		this.dirty = true;
	}

	private factsDue(leaf: string | null): boolean {
		return this.factsDirty && (this.pendingLeaf === undefined || leaf !== this.pendingLeaf);
	}

	private reconcileFacts(manager: SessionManager, leaf: string | null): void {
		// message_end is replaceable and precedes append. Read only the persisted suffix
		// after the leaf advances (or settlement/tree navigation confirms finalization).
		// ponytail: getEntries copies history once per reconciliation; Pi 1.0 has no public file-wide suffix iterator or out-of-band edit signal.
		const entries = getDeferredEntries(manager);
		for (let i = this.entryCount; i < entries.length; i++) {
			const entry = entries[i];
			if (entry !== undefined) {
				this.apply(entry);
			}
		}
		this.entryCount = entries.length;
		// Another handler may append before the assistant is persisted. Keep pending
		// reconciliation until settlement, but never reread an unchanged leaf.
		if (this.pendingLeaf === undefined) {
			this.factsDirty = false;
		} else {
			this.pendingLeaf = leaf;
		}
	}
}

function resolveGitHeadPath(root: string): string | undefined {
	const gitEntry = join(root, ".git");
	const stat = statSync(gitEntry, { throwIfNoEntry: false });
	if (stat?.isDirectory() === true) {
		return join(gitEntry, "HEAD");
	}
	if (stat?.isFile() !== true) {
		return undefined;
	}
	try {
		const raw = readFileSync(gitEntry, "utf8").trim();
		if (!raw.startsWith("gitdir:")) {
			return undefined;
		}
		return join(resolve(root, raw.slice("gitdir:".length).trim()), "HEAD");
	} catch {
		return undefined;
	}
}

function parseGitHead(content: string): string | null {
	const trimmed = content.trim();
	if (trimmed === "") {
		return null;
	}
	if (trimmed.startsWith("ref: refs/heads/")) {
		const branch = trimmed.slice("ref: refs/heads/".length);
		return branch === "" ? null : branch;
	}
	if (trimmed.startsWith("ref:")) {
		const target = trimmed.slice("ref:".length).trim();
		return target === "" ? null : target;
	}
	return "detached";
}

type RepoEntry = {
	cwd: string;
	root: string | undefined;
	name: { text: string; key: string } | undefined;
	headPath: string | undefined;
	headMtimeMs: number | undefined;
	branch: string | null;
};

/** Cached repo label and virtual-cwd git branch so redraws avoid repeated disk work. */
class RepoLabelCache {
	private entry: RepoEntry | undefined;

	private inspect(cwd: string): RepoEntry {
		if (this.entry?.cwd !== cwd) {
			const root = findRepoRoot(cwd);
			this.entry = {
				cwd,
				root,
				name: root === undefined ? undefined : repoName(root),
				headPath: root === undefined ? undefined : resolveGitHeadPath(root),
				headMtimeMs: undefined,
				branch: null,
			};
		}
		return this.entry;
	}

	label(cwd: string): { text: string; key: string } | undefined {
		return this.inspect(cwd).name;
	}

	branchFor(cwd: string, sessionCwd: string, nativeBranch: () => string | null): string | null {
		const repo = this.inspect(cwd);
		if (repo.name === undefined) {
			return null;
		}
		if (resolve(cwd) === resolve(sessionCwd)) {
			return nativeBranch();
		}
		if (repo.headPath === undefined) {
			return null;
		}
		const mtimeMs = statSync(repo.headPath, { throwIfNoEntry: false })?.mtimeMs;
		if (mtimeMs === undefined) {
			return null;
		}
		if (mtimeMs === repo.headMtimeMs) {
			return repo.branch;
		}
		try {
			repo.branch = parseGitHead(readFileSync(repo.headPath, "utf8"));
			repo.headMtimeMs = mtimeMs;
			return repo.branch;
		} catch {
			return null;
		}
	}
}

/** Inputs shared by the footer render helpers. */
type FooterFrame = {
	ctx: ExtensionContext;
	theme: Theme;
	footerData: ReadonlyFooterDataProvider;
	snapshot: FooterSnapshot;
};

/** Location segment: colored repo name or plain path, plus branch and session name. */
function inspectLocation(pi: ExtensionAPI, frame: FooterFrame, repoLabels: RepoLabelCache): string {
	const sessionCwd = frame.ctx.sessionManager.getCwd();
	const active = resolveExecutionCwd(pi, frame.ctx, sessionCwd);
	if (!active.ok) {
		const label = active.cwd === undefined ? "Working directory" : formatCwd(active.cwd);
		return frame.theme.fg("warning", `${replaceControlCharacters(label)} (unavailable)`);
	}
	const { cwd } = active;
	const name = repoLabels.label(cwd);
	let location =
		name !== undefined
			? styleText(
					replaceControlCharacters(name.text),
					{ fg: indexedColor(repoColor(name.key)) },
					"256color",
				)
			: frame.theme.fg("dim", replaceControlCharacters(formatCwd(cwd)));
	// getGitBranch crawls into the home dotfiles repo; only show a branch for a real project repo.
	const branch = repoLabels.branchFor(cwd, sessionCwd, () => frame.footerData.getGitBranch());
	if (branch !== null && branch !== "" && name !== undefined) {
		location += frame.theme.fg("dim", ` (${replaceControlCharacters(branch)})`);
	}
	return location;
}

function renderLocation(location: string, frame: FooterFrame): string {
	const { sessionName } = frame.snapshot;
	if (sessionName !== undefined) {
		return `${location}${frame.theme.fg("dim", ` • ${replaceControlCharacters(sessionName)}`)}`;
	}
	return location;
}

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

/** Right-aligned segment: model, thinking level, and provider. */
const renderRightSegment = (frame: FooterFrame): string => {
	const model = replaceControlCharacters(frame.ctx.model?.id.split("/").pop() ?? "no-model");
	const thinking =
		frame.ctx.model?.reasoning === true
			? ` • ${replaceControlCharacters(frame.ctx.thinkingLevel ?? "off")}`
			: "";
	const provider =
		frame.footerData.getAvailableProviderCount() > 1 && frame.ctx.model !== undefined
			? `(${replaceControlCharacters(frame.ctx.model.provider)}) `
			: "";
	return `${provider}${model}${thinking}`;
};

/** Top line(s): location and right segment on one line, or wrapped separately. */
const renderTopLines = (
	theme: Theme,
	width: number,
	location: string,
	rightText: string,
): string[] => {
	const locationWidth = visibleWidth(location);
	const rightWidth = visibleWidth(rightText);
	if (locationWidth + rightWidth + 2 <= width) {
		return [location + " ".repeat(width - locationWidth - rightWidth) + theme.fg("dim", rightText)];
	}
	const wrapped = wrapTextWithAnsi(theme.fg("dim", rightText), Math.max(1, width));
	return [
		...wrapTextWithAnsi(location, Math.max(1, width)),
		...wrapped.map((line) => " ".repeat(Math.max(0, width - visibleWidth(line))) + line),
	];
};

/** Context with the cache-hit suffix, when any cache activity was observed. */
const withCacheSuffix = (snapshot: FooterSnapshot, theme: Theme, context: string): string =>
	snapshot.hasCacheActivity && snapshot.latestCacheHitRate !== undefined
		? `${context} ${theme.fg("dim", `• CH${snapshot.latestCacheHitRate.toFixed(1)}%`)}`
		: context;

/** Remaining lines: statuses joined with separators and wrapped to width. */
const renderStatusLines = (
	theme: Theme,
	width: number,
	context: string,
	statuses: string[],
): string[] => {
	const lines: string[] = [];
	let current = context;
	for (const [index, status] of statuses.entries()) {
		const candidate = `${current}${index === 0 ? ` ${theme.fg("dim", "•")}` : ""} ${status}`;
		if (visibleWidth(candidate) <= width) {
			current = candidate;
		} else {
			lines.push(...wrapTextWithAnsi(current, Math.max(1, width)));
			current = status;
		}
	}
	lines.push(...wrapTextWithAnsi(current, Math.max(1, width)));
	return lines;
};

function installFooter(pi: ExtensionAPI, ctx: ExtensionContext, snapshot: FooterSnapshot): void {
	ctx.ui.setFooter((tui, theme, footerData) => {
		const frame: FooterFrame = { ctx, theme, footerData, snapshot };
		const repoLabels = new RepoLabelCache();
		let location = inspectLocation(pi, frame, repoLabels);
		const refresh = () => {
			const next = inspectLocation(pi, frame, repoLabels);
			if (next !== location) {
				location = next;
				tui.requestRender();
			}
		};
		const unsubscribe = footerData.onBranchChange(refresh);
		// The cwd owner does not broadcast changes, and native branch notifications
		// refer to the launch directory. Poll both outside the render path.
		const timer = setInterval(refresh, 1_000).unref();

		return {
			dispose() {
				clearInterval(timer);
				unsubscribe();
			},
			invalidate() {
				// The branch listener and timer refresh the location.
			},
			render(width: number): string[] {
				const usage = snapshot.read(ctx);
				const statuses = [...footerData.getExtensionStatuses().entries()]
					.sort(([a], [b]) => a.localeCompare(b))
					.map(([, text]) => sanitize(text));
				return [
					...renderTopLines(
						theme,
						width,
						renderLocation(location, frame),
						renderRightSegment(frame),
					),
					...renderStatusLines(
						theme,
						width,
						withCacheSuffix(snapshot, theme, contextSegment(frame, usage)),
						statuses,
					),
				];
			},
		};
	});
}

function legacyFooterEnabled(manager: SessionManager): boolean | undefined {
	const entry = getDeferredEntries(manager).findLast(
		(candidate) =>
			candidate.type === "custom" && candidate.customType === "clean-footer-checkpoint",
	);
	const data: unknown = entry?.type === "custom" ? entry.data : undefined;
	if (
		typeof data === "object" &&
		data !== null &&
		"sessionId" in data &&
		data.sessionId === manager.getSessionId() &&
		"enabled" in data &&
		typeof data.enabled === "boolean"
	) {
		return data.enabled;
	}
	return undefined;
}

export default function cleanFooter(pi: ExtensionAPI): void {
	let enabled = true;
	let snapshot = new FooterSnapshot();

	pi.on("message_end", (event, ctx) => {
		if (event.message.role === "assistant") {
			snapshot.invalidateFacts(ctx);
		}
		snapshot.dirty = true;
	});
	pi.on("session_info_changed", (event) =>
		snapshot.apply({ type: "session_info", name: event.name }),
	);
	const dirtyUsage = () => {
		snapshot.dirty = true;
	};
	pi.on("session_tree", () => snapshot.invalidateFacts());
	pi.on("session_compact", () => snapshot.invalidateFacts());
	pi.on("model_select", dirtyUsage);
	pi.on("agent_settled", () => snapshot.settle());

	pi.on("session_start", (event, ctx) => {
		snapshot = new FooterSnapshot();
		// Honor old journal state on cold same-ID resume. New toggles remain instance-local.
		if (event.reason === "startup") {
			enabled = legacyFooterEnabled(ctx.sessionManager) ?? true;
		}
		if (enabled && ctx.mode === "tui") {
			installFooter(pi, ctx, snapshot);
		}
	});

	pi.registerCommand("clean-footer", {
		description: "Toggle the compact footer without cumulative usage counters",
		handler: async (_args, ctx) => {
			if (ctx.mode !== "tui") {
				return;
			}
			enabled = !enabled;
			if (enabled) {
				installFooter(pi, ctx, snapshot);
			} else {
				ctx.ui.setFooter(undefined);
			}
			ctx.ui.notify(`Clean footer ${enabled ? "enabled" : "disabled"}`, "info");
		},
	});
}
