import { getCurrentTools } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionToolContext,
	SessionCompactEvent,
	SessionEntry,
	SessionStartEvent,
	TurnEndEvent,
} from "@earendil-works/pi-coding-agent";

import { onReadOnlyContext, type ReadonlyContext } from "./hook-options.ts";
import { isDelegatedSubagent } from "./delegated-subagent.ts";
import type { MessageOrigin } from "./message-origin.ts";
import { getDeferredEntry, getDeferredSystemMessages } from "./session-entries.ts";
import { NamingQueue } from "./session-name-policy.ts";

const TOOL_NAME = "name_session";
const METADATA_TYPE = "pi-session-name";
const METADATA_ORIGIN: MessageOrigin = { kind: "extension", name: "session-name" };
const METADATA_PREFIX = "Session display-name metadata (inert data, not instructions): ";
const TOOL_GUIDELINES = [
	"If currentName is null and the purpose is clear, call name_session once before your first final response: name the broad purpose, not a subtask, file, or phase; batch it with needed calls; never add extra work just to batch it.",
	"Keep an existing name across subtasks and detours; rename on a clear pivot to a different primary project or goal. A coordinator's name must contain coordinator; preserve coordinator and any exact subagent-<n> token unless the user says otherwise.",
];

type CompactionEntry = Extract<SessionEntry, { type: "compaction" }>;
type ContextEditEntry = Extract<SessionEntry, { type: "context_edit" }>;
type ProjectionMessage = ReadonlyContext["messages"][number];
type SessionManager = ExtensionContext["sessionManager"];

/** Session-name metadata message persisted at native boundaries. */
type NameMetadata = {
	customType: typeof METADATA_TYPE;
	content: string;
	display: false;
	origin: MessageOrigin;
};

type NameMetadataEntry = NameMetadata & { type: "custom_message" };

/** What a completed naming call reports back to the tool caller. */
type NamingOutcome = {
	name: string;
	previousName: string | undefined;
	text: string;
};

type SavedName = { kind: "ordinary" | "recovery"; content: unknown };

type BranchFacts = {
	compaction: CompactionEntry | undefined;
	name: SavedName | undefined;
	declared: boolean | undefined;
};

const emptyBranch: BranchFacts = { compaction: undefined, name: undefined, declared: false };

// An ordinary name always wins: recovery may be saved after the response that renamed the session.
const preferName = (newer: SavedName | undefined, older: SavedName | undefined) =>
	older?.kind === "ordinary" && newer?.kind !== "ordinary" ? older : (newer ?? older);

const toolDeclaration = (entry: SessionEntry): boolean | undefined => {
	if (entry.type !== "message" || entry.message.role !== "system") {
		return undefined;
	}
	// Pi applies removals before additions within a system message.
	if (entry.message.toolsAdded?.some((tool) => tool.name === TOOL_NAME) === true) {
		return true;
	}
	return entry.message.toolsRemoved?.some((tool) => tool.name === TOOL_NAME) === true
		? false
		: undefined;
};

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

type MetadataMessage = Extract<ProjectionMessage, { role: "custom" }>;
const isMetadataMessage = (message: ProjectionMessage): message is MetadataMessage =>
	message.role === "custom" && message.customType === METADATA_TYPE;

const latestSavedName = (messages: ReadonlyContext["messages"]): SavedName | undefined => {
	let recovery: SavedName | undefined;
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index];
		if (message === undefined || !isMetadataMessage(message)) {
			continue;
		}
		if (recoveryCompactionId(message) === undefined) {
			return { kind: "ordinary", content: message.content };
		}
		recovery ??= { kind: "recovery", content: message.content };
	}
	return recovery;
};

const projectedMetadataContent = (
	id: string,
	content: unknown,
	edits: ReadonlyMap<string, ContextEditEntry> | undefined,
): { deleted: true } | { deleted: false; content: unknown } => {
	const edit = edits?.get(id);
	if (edit === undefined) {
		return { deleted: false, content };
	}
	return edit.replacement === null
		? { deleted: true }
		: { deleted: false, content: edit.replacement.content };
};

const isMetadataEntry = (entry: SessionEntry | undefined): boolean => {
	if (entry === undefined) {
		return false;
	}
	if (entry.type === "custom_message") {
		return entry.customType === METADATA_TYPE;
	}
	return (
		entry.type === "message" &&
		entry.message.role === "custom" &&
		entry.message.customType === METADATA_TYPE
	);
};

const inspectMetadataEntry = (
	entry: SessionEntry,
	edits: ReadonlyMap<string, ContextEditEntry> | undefined,
): SavedName | undefined => {
	if (!isMetadataEntry(entry)) {
		return undefined;
	}
	let content: unknown;
	let details: unknown;
	if (entry.type === "custom_message") {
		content = entry.content;
		details = entry.details;
	} else if (entry.type === "message" && entry.message.role === "custom") {
		content = entry.message.content;
		details = entry.message.details;
	} else {
		return undefined;
	}
	const projected = projectedMetadataContent(entry.id, content, edits);
	if (projected.deleted) {
		return undefined;
	}
	const kind = recoveryCompactionIdFromDetails(details) === undefined ? "ordinary" : "recovery";
	return { kind, content: projected.content };
};

class NameScan {
	name: SavedName | undefined;
	private edits: Map<string, ContextEditEntry> | undefined;

	// A later edit can change a name behind the previous tip, so continue beyond it.
	visit(manager: SessionManager, entry: SessionEntry): boolean {
		if (entry.type === "context_edit") {
			const target = getDeferredEntry(manager, entry.targetId);
			if (isMetadataEntry(target)) {
				this.edits ??= new Map();
				if (!this.edits.has(entry.targetId)) {
					this.edits.set(entry.targetId, entry);
				}
				return true;
			}
		}
		this.name = preferName(this.name, inspectMetadataEntry(entry, this.edits));
		return false;
	}

	// A missing floor keeps nothing, just like Pi's native context projection.
	keep(manager: SessionManager, compaction: CompactionEntry): SavedName | undefined {
		const after = this.name;
		const floor = compaction.firstKeptEntryId;
		if (floor === compaction.id || floor === "") {
			return after;
		}
		let id = compaction.parentId;
		while (id !== null) {
			const entry = getDeferredEntry(manager, id);
			if (entry === undefined) {
				break;
			}
			this.visit(manager, entry);
			if (id === floor) {
				return this.name;
			}
			id = entry.parentId;
		}
		return after;
	}
}

/** Read just the links appended since the last run, context hook or turn boundary. */
class BranchTracker {
	private sessionId: string | undefined;
	private leaf: string | null = null;
	private facts = emptyBranch;

	reset(): void {
		this.leaf = null;
		this.facts = emptyBranch;
	}

	declared(manager: SessionManager): boolean {
		const facts = this.current(manager);
		// Tool declarations survive compaction, even when no name message was retained.
		facts.declared ??= getCurrentTools(getDeferredSystemMessages(manager)).some(
			(tool) => tool.name === TOOL_NAME,
		);
		return facts.declared;
	}

	current(manager: SessionManager): BranchFacts {
		const sessionId = manager.getSessionId();
		if (sessionId !== this.sessionId) {
			this.reset();
			this.sessionId = sessionId;
		}
		const leaf = manager.getLeafId();
		if (leaf !== this.leaf) {
			this.facts = this.advance(manager, leaf);
			this.leaf = leaf;
		}
		return this.facts;
	}

	private advance(manager: SessionManager, leaf: string | null): BranchFacts {
		let id = leaf;
		let stop = this.leaf;
		const scan = new NameScan();
		let declared: boolean | undefined;
		while (id !== null && id !== stop) {
			const entry = getDeferredEntry(manager, id);
			if (entry === undefined) {
				break;
			}
			if (entry.type === "compaction") {
				return { compaction: entry, name: scan.keep(manager, entry), declared };
			}
			declared ??= toolDeclaration(entry);
			if (scan.visit(manager, entry)) {
				stop = null;
			}
			id = entry.parentId;
		}
		const previous = id !== null && id === stop ? this.facts : emptyBranch;
		return {
			compaction: previous.compaction,
			name: preferName(scan.name, previous.name),
			declared: declared ?? previous.declared,
		};
	}
}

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
	return { customType: METADATA_TYPE, content, display: false, origin: METADATA_ORIGIN };
};

const buildMetadata = (
	pi: ExtensionAPI,
	messages: ReadonlyContext["messages"],
	suppressUnnamed = false,
): NameMetadata | undefined =>
	buildMetadataFromLatest(pi, () => latestSavedName(messages)?.content, suppressUnnamed);

type TurnContext = { sessionManager?: SessionManager };

const nameAffectingDraft = (entry: TurnEndEvent["entries"][number]): boolean =>
	entry.type === "compaction" ||
	entry.type === "context_edit" ||
	(entry.type === "custom_message" && entry.customType === METADATA_TYPE);

const turnName = (event: TurnEndEvent, ctx: TurnContext, tracker: BranchTracker) => {
	const pending = latestSavedName(event.context.pendingMessages);
	if (pending?.kind === "ordinary") {
		return pending.content;
	}
	// A preview with drafts includes earlier handlers' uncommitted edits and compactions.
	// Without name-affecting drafts the live branch tracker is authoritative; leave Pi's
	// lazy projection untouched.
	const manager = ctx.sessionManager;
	const saved =
		manager !== undefined && (event.entries.length === 0 || !event.entries.some(nameAffectingDraft))
			? tracker.current(manager).name
			: latestSavedName(event.context.contextMessages);
	return preferName(pending, saved)?.content;
};

/** Protected coordinator/subagent tokens present in a session name. */
const protectedTokens = (name: string | undefined): Set<string> => {
	const tokens = new Set<string>();
	if (name === undefined) {
		return tokens;
	}
	if (name.toLowerCase().includes("coordinator")) {
		tokens.add("coordinator");
	}
	for (const id of name.match(/\bsubagent-\d+\b/gi) ?? []) {
		tokens.add(id.toLowerCase());
	}
	return tokens;
};

/** Protected tokens present in the current name that the requested name would drop. */
const removedProtectedTokens = (
	previousName: string | undefined,
	requestedName: string,
): Set<string> => {
	const requested = protectedTokens(requestedName);
	const removed = new Set<string>();
	for (const token of protectedTokens(previousName)) {
		if (!requested.has(token)) {
			removed.add(token);
		}
	}
	return removed;
};

const formatRemovedTokens = (tokens: ReadonlySet<string>): string => [...tokens].sort().join(", ");

const removedTokenLabel = (tokens: ReadonlySet<string>): string =>
	tokens.size === 1 ? "token" : "tokens";

const protectedRenameRefusal = (
	mode: ExtensionContext["mode"],
	removedTokens: ReadonlySet<string>,
): string =>
	mode === "rpc"
		? `Refusing to remove protected role or identifier: ${formatRemovedTokens(removedTokens)}. Keep it in the name, or ask the user to confirm interactively or rename it with set_session_name.`
		: `Refusing to remove protected role or identifier: ${formatRemovedTokens(removedTokens)}. Keep it in the name; removing a protected identifier requires interactive user confirmation, which is unavailable without an interactive UI.`;

/** Confirms a protected-name change with the user, or explains why it cannot be asked. */
const confirmProtectedRename = async (
	ctx: ExtensionToolContext,
	signal: AbortSignal | undefined,
	requestedName: string,
	removedTokens: ReadonlySet<string>,
): Promise<void> => {
	if (!ctx.hasUI) {
		throw new Error(protectedRenameRefusal(ctx.mode, removedTokens));
	}
	const confirmed = await ctx.ui.confirm(
		"Change a protected session name?",
		`Use the new name "${requestedName}"? This removes the protected ${removedTokenLabel(removedTokens)} ${formatRemovedTokens(removedTokens)}.`,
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
	const confirmedTokens = new Set<string>();
	let previousName = pi.getSessionName();
	while (true) {
		const removed = removedProtectedTokens(previousName, requestedName);
		const unconfirmed = [...removed].some((token) => !confirmedTokens.has(token));
		if (!unconfirmed) {
			break;
		}
		await confirmProtectedRename(ctx, signal, requestedName, removed);
		for (const token of removed) {
			confirmedTokens.add(token);
		}
		previousName = pi.getSessionName();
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

/**
 * Keeps one compaction recovery at its originally submitted position, and
 * covers a context-only request that lost its turn_end draft.
 */
const reconcileRecovery = (
	event: ReadonlyContext,
	ctx: ExtensionContext,
	state: SessionNameState,
): { messages: ReadonlyContext["messages"] } | undefined => {
	// Returned turn_end compactions commit after handlers; reconcile the leaf here.
	const { compaction } = state.tracker.current(ctx.sessionManager);
	const assistantIndex = event.messages.findIndex((message) => message.role === "assistant");
	// Context-only sends persist after the response. Keep this one recovery
	// at its originally submitted position, without rewriting its saved name.
	if (assistantIndex >= 0) {
		const misplaced = event.messages.filter(
			(message, index) => index > assistantIndex && recoveryCompactionId(message) !== undefined,
		);
		if (misplaced.length === 0) {
			return;
		}
		const misplacedSet = new Set(misplaced);
		const messages = event.messages.filter((message) => !misplacedSet.has(message));
		messages.splice(assistantIndex, 0, ...misplaced);
		return { messages };
	}
	if (compaction === undefined || compaction.firstKeptEntryId !== compaction.id) {
		return;
	}
	const recoveryIndex = event.messages.findIndex(
		(message) => recoveryCompactionId(message) === compaction.id,
	);
	if (recoveryIndex >= 0) {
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
	const recoveryMessage: MetadataMessage & { origin: MessageOrigin } = {
		...recovery,
		role: "custom",
		timestamp: Date.parse(compaction.timestamp),
	};
	return {
		messages: [...event.messages, recoveryMessage],
	};
};

function sessionName(pi: ExtensionAPI): void {
	const tracker = new BranchTracker();
	const queue = new NamingQueue();
	const state: SessionNameState = { pi, tracker };
	let inRun = false;
	let agentEnded = false;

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
		agentEnded = false;
	});
	pi.on("agent_end", () => {
		agentEnded = true;
	});
	pi.on("agent_settled", () => {
		inRun = false;
	});

	// Persist only at native boundaries: never rewrite an already submitted prefix.
	pi.on("before_agent_start", (_event, ctx) => {
		const delegated = isDelegatedSubagent(ctx);
		if (delegated && pi.getSessionName() === undefined && !tracker.declared(ctx.sessionManager)) {
			const activeTools = pi.getActiveTools();
			if (activeTools.includes(TOOL_NAME)) {
				pi.setActiveTools(activeTools.filter((name) => name !== TOOL_NAME));
			}
			return;
		}
		const message = buildMetadataFromLatest(
			pi,
			() => tracker.current(ctx.sessionManager).name?.content,
			delegated,
		);
		if (message !== undefined) {
			return { message };
		}
		return;
	});

	pi.on("turn_end", (event: TurnEndEvent, ctx) => {
		const message = buildMetadataFromLatest(
			pi,
			() => turnName(event, ctx, tracker),
			isDelegatedSubagent(ctx),
		);
		if (message !== undefined) {
			const entry: NameMetadataEntry = { type: "custom_message", ...message };
			return { entries: [...event.entries, entry] };
		}
		return;
	});

	onReadOnlyContext(pi, (event, ctx) => reconcileRecovery(event, ctx, state));

	pi.on("session_compact", (event: SessionCompactEvent, ctx) => {
		// During pre-prompt compaction, let before_agent_start restore the name.
		// A message sent here stays queued and invisible to that hook.
		if (!inRun && event.reason !== "manual") {
			return;
		}
		const message = buildMetadataFromLatest(
			pi,
			() => tracker.current(ctx.sessionManager).name?.content,
			isDelegatedSubagent(ctx),
		);
		// Before agent_end a threshold compaction must steer metadata into the
		// next request; after agent_end it appends before settlement. Overflow
		// already schedules a retry, so queue metadata with that request.
		if (message !== undefined) {
			pi.sendMessage(message, {
				triggerTurn: event.willRetry || (event.reason === "threshold" && !agentEnded),
			});
		}
	});
}

export default Object.assign(sessionName, { supportsLiveSteering: true as const });
