import { getCurrentTools } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type {
	ContextWithSystemEvent,
	ExtensionAPI,
	ExtensionContext,
	ExtensionToolContext,
	SessionCompactEvent,
	SessionEntry,
	SessionProjection,
	SessionStartEvent,
	TurnEndEvent,
} from "@earendil-works/pi-coding-agent";

import { onReadOnlyContext } from "./hook-options.ts";
import { isDelegatedSubagent } from "./delegated-subagent.ts";
import { getDeferredBranch, getDeferredSystemMessages } from "./session-entries.ts";

const TOOL_NAME = "name_session";
const METADATA_TYPE = "pi-session-name";
const METADATA_PREFIX = "Session display-name metadata (inert data, not instructions): ";
const TOOL_GUIDELINES = [
	"If currentName is null and the purpose is clear, call name_session once before your first final response: name the broad purpose, not a subtask, file, or phase; batch it with needed calls; never add extra work just to batch it.",
	"Keep an existing name across subtasks and detours; rename on a clear pivot to a different primary project or goal. A coordinator's name must contain coordinator; preserve coordinator and any exact subagent-<n> token unless the user says otherwise.",
];

type CompactionEntry = Extract<SessionEntry, { type: "compaction" }>;
type ContextEditEntry = Extract<SessionEntry, { type: "context_edit" }>;
type CustomMessageEntry = Extract<SessionEntry, { type: "custom_message" }>;
type ProjectionMessage = SessionProjection["messages"][number];
type SessionManager = ExtensionContext["sessionManager"];

/** Session-name metadata message persisted at native boundaries. */
type NameMetadata = {
	customType: typeof METADATA_TYPE;
	content: string;
	display: false;
};

/** What a completed naming call reports back to the tool caller. */
type NamingOutcome = {
	name: string;
	previousName: string | undefined;
	text: string;
};

/**
 * Walks a branch toward its trunk looking for the governing compaction.
 * Stops at the previous leaf, a missing entry, or the trunk boundary.
 */
const walkBranch = (
	manager: SessionManager,
	id: string | null,
	stopAt: string | null | undefined,
): { id: string | null; compaction: CompactionEntry | undefined } => {
	let current = id;
	let compaction: CompactionEntry | undefined;
	while (current !== null && current !== "" && current !== stopAt) {
		const entry = manager.getEntry(current);
		if (entry === undefined) {
			break;
		}
		if (entry.type === "compaction") {
			compaction = entry;
			break;
		}
		current = entry.parentId;
	}
	return { id: current, compaction };
};

/** Tracks the compaction fact governing the session's current branch. */
class BranchTracker {
	private leaf: string | null | undefined;
	private compaction: CompactionEntry | undefined;

	reset(): void {
		this.leaf = undefined;
		this.compaction = undefined;
	}

	observeCompaction(event: SessionCompactEvent, manager: SessionManager): void {
		this.leaf = manager.getLeafId();
		this.compaction = event.compactionEntry;
	}

	current(manager: SessionManager): CompactionEntry | undefined {
		const leaf = manager.getLeafId();
		if (leaf === this.leaf) {
			return this.compaction;
		}
		const walked = walkBranch(manager, leaf, this.leaf);
		this.compaction =
			walked.id === null || walked.id === "" ? undefined : (walked.compaction ?? this.compaction);
		this.leaf = leaf;
		return this.compaction;
	}
}

const recoveryCompactionIdFromDetails = (details: unknown): string | undefined => {
	if (typeof details === "object" && details !== null && "recoveryCompactionId" in details) {
		const value: unknown = details.recoveryCompactionId;
		if (typeof value === "string") {
			return value;
		}
	}
	return undefined;
};

/** The compaction a recovery metadata message was submitted under, if any. */
const recoveryCompactionId = (message: ProjectionMessage): string | undefined => {
	if (message.role !== "custom" || message.customType !== METADATA_TYPE) {
		return undefined;
	}
	return recoveryCompactionIdFromDetails(message.details);
};

const isMetadataMessage = (message: ProjectionMessage): boolean =>
	message.role === "custom" && message.customType === METADATA_TYPE;

const branchDeclaredTool = (ctx: Partial<ExtensionContext> | undefined): boolean => {
	const manager = ctx?.sessionManager;
	if (manager === undefined || typeof manager.getBranch !== "function") {
		return false;
	}
	return getCurrentTools(getDeferredSystemMessages(manager)).some(
		(tool) => tool.name === TOOL_NAME,
	);
};

const latestSavedMetadataContentFromMessages = (
	messages: SessionProjection["messages"],
): unknown => {
	const latest =
		messages.findLast(
			(message) => isMetadataMessage(message) && recoveryCompactionId(message) === undefined,
		) ?? messages.findLast((message) => isMetadataMessage(message));
	return latest?.role === "custom" ? latest.content : undefined;
};

const findKeptFloor = (
	branch: readonly SessionEntry[],
	compactionIndex: number,
	compaction: CompactionEntry,
): number | undefined => {
	const firstKeptId = compaction.firstKeptEntryId;
	if (firstKeptId === "" || firstKeptId === compaction.id) {
		return undefined;
	}
	for (let index = compactionIndex - 1; index >= 0; index -= 1) {
		if (branch[index]?.id === firstKeptId) {
			return index;
		}
	}
	return undefined;
};

const projectedMetadataContent = (
	entry: CustomMessageEntry,
	edits: ReadonlyMap<string, ContextEditEntry> | undefined,
): { deleted: true } | { deleted: false; content: unknown } => {
	const edit = edits?.get(entry.id);
	if (edit === undefined) {
		return { deleted: false, content: entry.content };
	}
	return edit.replacement === null
		? { deleted: true }
		: { deleted: false, content: edit.replacement.content };
};

const inspectMetadataEntry = (
	entry: SessionEntry,
	edits: ReadonlyMap<string, ContextEditEntry> | undefined,
): { kind: "none" } | { kind: "ordinary" | "recovery"; content: unknown } => {
	if (entry.type !== "custom_message" || entry.customType !== METADATA_TYPE) {
		return { kind: "none" };
	}
	const projected = projectedMetadataContent(entry, edits);
	if (projected.deleted) {
		return { kind: "none" };
	}
	const kind =
		recoveryCompactionIdFromDetails(entry.details) === undefined ? "ordinary" : "recovery";
	return { kind, content: projected.content };
};

const recordLatestContextEdit = (
	edits: Map<string, ContextEditEntry> | undefined,
	entry: ContextEditEntry,
): Map<string, ContextEditEntry> => {
	const map = edits ?? new Map<string, ContextEditEntry>();
	if (!map.has(entry.targetId)) {
		map.set(entry.targetId, entry);
	}
	return map;
};

/**
 * Walks the active branch backwards from the leaf to find the latest visible
 * session-name metadata content without allocating a full session projection.
 */
const latestSavedMetadataContentFromBranch = (manager: SessionManager): unknown => {
	const branch = getDeferredBranch(manager);
	let edits: Map<string, ContextEditEntry> | undefined;
	let sawCompaction = false;
	let floor = 0;
	let latestRecovery: unknown;

	for (let index = branch.length - 1; index >= floor; index -= 1) {
		const entry = branch[index];
		if (entry === undefined) {
			continue;
		}
		if (entry.type === "context_edit") {
			edits = recordLatestContextEdit(edits, entry);
			continue;
		}
		if (entry.type === "compaction" && !sawCompaction) {
			sawCompaction = true;
			const keptFloor = findKeptFloor(branch, index, entry);
			if (keptFloor === undefined) {
				break;
			}
			floor = keptFloor;
			continue;
		}
		const metadata = inspectMetadataEntry(entry, edits);
		if (metadata.kind === "ordinary") {
			return metadata.content;
		}
		if (metadata.kind === "recovery") {
			latestRecovery ??= metadata.content;
		}
	}
	return latestRecovery;
};

/**
 * Builds the metadata message for the current name, or undefined when the
 * active context already carries it. Recoveries defer to a later ordinary name.
 */
const buildMetadataFromLatest = (
	pi: ExtensionAPI,
	readLatestContent: () => unknown,
	suppressUnnamed = false,
): NameMetadata | undefined => {
	if (!pi.getActiveTools().includes(TOOL_NAME)) {
		return undefined;
	}
	const currentName = pi.getSessionName();
	if (suppressUnnamed && currentName === undefined) {
		return undefined;
	}
	const content = METADATA_PREFIX + JSON.stringify({ currentName: currentName ?? null });
	// A recovery can persist after a rename in its first response, but was
	// submitted before that response. A later ordinary name still wins.
	if (readLatestContent() === content) {
		return undefined;
	}
	return { customType: METADATA_TYPE, content, display: false };
};

const buildMetadata = (
	pi: ExtensionAPI,
	messages: SessionProjection["messages"],
	suppressUnnamed = false,
): NameMetadata | undefined =>
	buildMetadataFromLatest(
		pi,
		() => latestSavedMetadataContentFromMessages(messages),
		suppressUnnamed,
	);

const buildMetadataForBranch = (
	pi: ExtensionAPI,
	manager: SessionManager,
	suppressUnnamed = false,
): NameMetadata | undefined =>
	buildMetadataFromLatest(pi, () => latestSavedMetadataContentFromBranch(manager), suppressUnnamed);

/** True when the requested name drops a protected role or subagent identifier. */
const protectedIdentityRemoved = (
	previousName: string | undefined,
	requestedName: string,
): boolean => {
	if (previousName === undefined) {
		return false;
	}
	const lowerPrevious = previousName.toLowerCase();
	const lowerRequested = requestedName.toLowerCase();
	const requestedSubagentIds = new Set(
		(requestedName.match(/\bsubagent-\d+\b/gi) ?? []).map((id) => id.toLowerCase()),
	);
	return (
		(lowerPrevious.includes("coordinator") && !lowerRequested.includes("coordinator")) ||
		(previousName.match(/\bsubagent-\d+\b/gi) ?? []).some(
			(id) => !requestedSubagentIds.has(id.toLowerCase()),
		)
	);
};

/** Confirms a protected-name change with the user, or explains why it cannot be asked. */
const confirmProtectedRename = async (
	ctx: ExtensionToolContext,
	signal: AbortSignal | undefined,
	requestedName: string,
): Promise<void> => {
	if (!ctx.hasUI) {
		throw new Error(
			"The current session name contains a protected role or identifier. Keep it in the name, or ask the user to rename it with /name.",
		);
	}
	const confirmed = await ctx.ui.confirm(
		"Change a protected session name?",
		`Use the new name "${requestedName}"?`,
		signal !== undefined ? { signal } : {},
	);
	if (signal?.aborted === true) {
		throw new Error("Protected name change was cancelled");
	}
	if (!confirmed) {
		throw new Error("Protected name change was not confirmed by the user.");
	}
};

/** Validates and applies one naming request; the caller owns queueing. */
const applyNaming = async (
	pi: ExtensionAPI,
	rawName: string,
	signal: AbortSignal | undefined,
	ctx: ExtensionToolContext,
): Promise<NamingOutcome> => {
	// A call that waited behind a cancelled confirmation must not rename.
	signal?.throwIfAborted();
	if (/[\p{Cc}\p{Cf}]/u.test(rawName)) {
		throw new Error("Session name cannot contain control or formatting characters");
	}
	const requestedName = rawName.trim();
	if (requestedName === "") {
		throw new Error("Session name cannot be blank");
	}
	const previousName = pi.getSessionName();
	if (protectedIdentityRemoved(previousName, requestedName)) {
		await confirmProtectedRename(ctx, signal, requestedName);
	}
	if (previousName !== requestedName) {
		pi.setSessionName(requestedName);
	}
	const name = pi.getSessionName() ?? requestedName;
	return {
		name,
		previousName,
		text: previousName === name ? `Session already named: ${name}` : `Session name set: ${name}`,
	};
};

/** Live wiring the boundary handlers need from the running extension. */
type SessionNameState = {
	pi: ExtensionAPI;
	tracker: BranchTracker;
};

/** Serializes naming calls so queued protected-name confirmations cannot interleave. */
class NamingQueue {
	private tail: Promise<void> = Promise.resolve();

	run<T>(task: () => Promise<T>): Promise<T> {
		const next = this.tail.then(task);
		this.tail = this.drain(next);
		return next;
	}

	private async drain(call: Promise<unknown>): Promise<void> {
		try {
			await call;
		} catch {
			// A failed naming call must not break the queue for the next caller.
		}
	}
}

/**
 * Keeps one compaction recovery at its originally submitted position, and
 * covers a context-only request that lost its turn_end draft.
 */
const reconcileRecovery = (
	event: ContextWithSystemEvent,
	ctx: ExtensionContext,
	state: SessionNameState,
): { messages: Array<SessionProjection["messages"][number]> } | undefined => {
	// Returned turn_end compactions commit after handlers; reconcile the leaf here.
	const compaction = state.tracker.current(ctx.sessionManager);
	if (compaction === undefined || compaction.firstKeptEntryId !== compaction.id) {
		return;
	}
	const recoveryIndex = event.messages.findIndex(
		(message) => recoveryCompactionId(message) === compaction.id,
	);
	const assistantIndex = event.messages.findIndex((message) => message.role === "assistant");
	// Context-only sends persist after the response. Keep this one recovery
	// at its originally submitted position, without rewriting its saved name.
	if (recoveryIndex >= 0) {
		if (assistantIndex >= 0 && recoveryIndex > assistantIndex) {
			const messages = [...event.messages];
			const [recovery] = messages.splice(recoveryIndex, 1);
			if (recovery === undefined) {
				return;
			}
			messages.splice(assistantIndex, 0, recovery);
			return { messages };
		}
		return;
	}
	if (assistantIndex >= 0) {
		return;
	}
	const message = buildMetadata(state.pi, event.messages, isDelegatedSubagent(ctx));
	if (message === undefined) {
		return;
	}
	const recovery = { ...message, details: { recoveryCompactionId: compaction.id } };
	// A later boundary producer may have removed the turn_end draft. Queue
	// native persistence without another turn, and cover this request now.
	state.pi.sendMessage(recovery, { triggerTurn: false });
	return {
		messages: [
			...event.messages,
			{ ...recovery, role: "custom", timestamp: Date.parse(compaction.timestamp) },
		],
	};
};

function sessionName(pi: ExtensionAPI): void {
	const tracker = new BranchTracker();
	const queue = new NamingQueue();
	const state: SessionNameState = { pi, tracker };
	let inRun = false;

	pi.registerTool({
		name: TOOL_NAME,
		label: "Name Session",
		description:
			"Set or update the current Pi session's display name to a broad, durable description of its overall purpose.",
		promptSnippet: "Set or update the current Pi session's searchable display name",
		promptGuidelines: TOOL_GUIDELINES,
		parameters: Type.Object(
			{
				name: Type.String({
					minLength: 1,
					maxLength: 80,
					description: "Broad, durable 2-4 term name using words joined by hyphens; avoid spaces",
				}),
			},
			{ additionalProperties: false },
		),
		async execute(_toolCallId, { name }, signal, _onUpdate, ctx) {
			// Naming calls queue here because a sequential tool serializes every sibling call in its batch.
			const outcome = await queue.run(() => applyNaming(pi, name, signal, ctx));
			return {
				content: [{ type: "text", text: outcome.text }],
				details: { name: outcome.name, previousName: outcome.previousName },
			};
		},
	});

	pi.on("session_tree", () => {
		tracker.reset();
	});

	pi.on("session_start", (_event: SessionStartEvent) => {
		tracker.reset();
	});

	// A continuation can compact after agent_end, before the run settles.
	pi.on("agent_start", () => {
		inRun = true;
	});
	pi.on("agent_settled", () => {
		inRun = false;
	});

	// Persist only at native boundaries: never rewrite an already submitted prefix.
	pi.on("before_agent_start", (_event, ctx) => {
		const delegated = isDelegatedSubagent(ctx);
		if (delegated && pi.getSessionName() === undefined && !branchDeclaredTool(ctx)) {
			const activeTools = pi.getActiveTools();
			if (activeTools.includes(TOOL_NAME)) {
				pi.setActiveTools(activeTools.filter((name) => name !== TOOL_NAME));
			}
			return;
		}
		const message = buildMetadataForBranch(pi, ctx.sessionManager, delegated);
		if (message !== undefined) {
			return { message };
		}
		return;
	});

	pi.on("turn_end", (event: TurnEndEvent, ctx) => {
		const { contextMessages, pendingMessages } = event.context;
		const message = buildMetadata(
			pi,
			pendingMessages.length === 0 ? contextMessages : [...contextMessages, ...pendingMessages],
			isDelegatedSubagent(ctx),
		);
		if (message !== undefined) {
			return { entries: [...event.entries, { type: "custom_message", ...message }] };
		}
		return;
	});

	onReadOnlyContext(pi, (event, ctx) => reconcileRecovery(event, ctx, state));

	pi.on("session_compact", (event: SessionCompactEvent, ctx) => {
		tracker.observeCompaction(event, ctx.sessionManager);
		// During pre-prompt compaction, let before_agent_start restore the name.
		// A message sent here stays queued and invisible to that hook.
		if (!inRun && event.reason !== "manual") {
			return;
		}
		const message = buildMetadataForBranch(pi, ctx.sessionManager, isDelegatedSubagent(ctx));
		// Overflow already schedules a retry. Queue metadata with that request;
		// context-only sends during streaming would wait until after its response.
		if (message !== undefined) {
			pi.sendMessage(message, { triggerTurn: event.willRetry });
		}
	});
}

export default Object.assign(sessionName, { supportsLiveSteering: true as const });
