import { inspectBacktickCommand } from "../extensions/backtick-guard-inspect.ts";
import { inspectTriggeredSearchCommand } from "../extensions/search-guard-inspect.ts";
import { SEARCH_TRIGGER } from "../extensions/search-guard-trigger.ts";
import { extractShellCall } from "../extensions/shell-call.ts";
import { inspectTriggeredShellAsync, type TmuxGuardEnv } from "../extensions/tmux-guard-inspect.ts";
import { isAbsolutePath, isWindowsPath } from "../extensions/tmux-guard-paths.ts";
import { isHomePath } from "../extensions/tmux-guard-script.ts";
import { FAST_TRIGGER_RE } from "../extensions/tmux-guard-trigger.ts";
import {
	type BashExecution,
	type BashPrepare,
	type BeforeToolHook,
	type DurableEnv,
	type DurableToolApi,
	type ToolWrap,
	toolFailure,
} from "./types.ts";

export {
	createBacktickGuardHook,
	createSearchGuardHook,
	createTmuxGuardBeforeToolHook,
	createTmuxGuardToolWrap,
	createTmuxGuardBashPrepare,
};

function beforeShell(
	inspect: (command: string) => string | undefined | Promise<string | undefined>,
): BeforeToolHook {
	return {
		task: "pi.tool",
		handlers: {
			async beforeTool(call) {
				const shell = extractShellCall(call.name, call.arguments);
				if (shell === undefined) {
					return;
				}
				const block = await inspect(shell.command);
				return block === undefined ? undefined : { block };
			},
		},
	};
}

function createBacktickGuardHook(): BeforeToolHook {
	return beforeShell(inspectBacktickCommand);
}

function createSearchGuardHook(): BeforeToolHook {
	// Roam facets cannot use dynamic imports. Durable's other guards already share this parser.
	return beforeShell((command) =>
		SEARCH_TRIGGER.test(command) ? inspectTriggeredSearchCommand(command) : undefined,
	);
}

/** No environment access before Durable records execution intent. */
function createTmuxGuardBeforeToolHook(): BeforeToolHook {
	return beforeShell(inspectTriggeredShellAsync);
}

async function createDurableTmuxGuardEnv<C>(
	env: DurableEnv<C>,
	context: C,
	cwd = env.cwd,
): Promise<TmuxGuardEnv> {
	async function resolve(path: string): Promise<string | undefined> {
		const windowsRootRelative =
			isWindowsPath(env.cwd) && path.startsWith("\\") && !path.startsWith("\\\\");
		const target =
			isAbsolutePath(path, env.cwd) || isHomePath(path, env.cwd) || windowsRootRelative
				? await env.absolutePath(path, context)
				: await env.joinPath([env.cwd, path], context);
		return target.ok ? target.value : undefined;
	}
	const home = await env.absolutePath("~", context);
	return {
		cwd: cwd === env.cwd ? cwd : ((await resolve(cwd)) ?? cwd),
		homeDir:
			home.ok && home.value !== "~" && isAbsolutePath(home.value, env.cwd) ? home.value : undefined,
		async isDirectory(path) {
			const target = await resolve(path);
			if (target === undefined) {
				return false;
			}
			const info = await env.fileInfo(target, context);
			return info.ok && info.value.kind === "directory";
		},
		async readScript(path, maxBytes) {
			const target = await resolve(path);
			if (target === undefined) {
				return;
			}
			const info = await env.fileInfo(target, context);
			if (
				!info.ok ||
				(info.value.kind !== "file" && info.value.kind !== "symlink") ||
				(info.value.kind === "file" && info.value.size > maxBytes)
			) {
				return;
			}
			const opened = await env.openBinaryReader(target, undefined, context);
			if (!opened.ok) {
				return;
			}
			const reader = opened.value;
			const closeReader = async (readCompleted: boolean): Promise<void> => {
				try {
					await reader.close(context);
				} catch (error) {
					if (readCompleted) {
						throw error;
					}
				}
			};
			let readCompleted = false;
			try {
				const read = await reader.read(0, maxBytes + 1, context);
				const script =
					read.ok && read.value.byteLength <= maxBytes
						? new TextDecoder().decode(read.value)
						: undefined;
				readCompleted = true;
				return script;
			} finally {
				await closeReader(readCompleted);
			}
		},
	};
}

async function inspectExecution<C>(
	command: string,
	api: DurableToolApi<C>,
	context: C,
	backticks: boolean,
	cwd?: string,
): Promise<string | undefined> {
	const reason = backticks ? inspectBacktickCommand(command) : undefined;
	if (reason !== undefined || !FAST_TRIGGER_RE.test(command)) {
		return reason;
	}
	const env =
		api.env === undefined ? undefined : await createDurableTmuxGuardEnv(api.env, context, cwd);
	return inspectTriggeredShellAsync(command, { env });
}

/** Inspect actual arguments after other hooks, including scripts on the execution host. */
function createTmuxGuardToolWrap(backticks = true, tool: ToolWrap["tool"] = "bash"): ToolWrap {
	return {
		kind: "tool",
		tool,
		wrap(base) {
			return {
				...base,
				async execute(args, api, context) {
					const shell = extractShellCall(tool, args);
					const reason =
						shell === undefined
							? undefined
							: await inspectExecution(shell.command, api, context, backticks, shell.cwd);
					return reason === undefined
						? base.execute(args, api, context)
						: toolFailure("blocked", reason);
				},
			};
		},
	};
}

type PortablePrepare = <C>(
	execution: BashExecution,
	api: DurableToolApi<C>,
	context: C,
) => void | Promise<void>;

/** Install as createBashTool({ prepare }) to check commandPrefix and final host edits too. */
function createTmuxGuardBashPrepare(
	basePrepare?: PortablePrepare,
	backticks?: boolean,
): PortablePrepare;
function createTmuxGuardBashPrepare<C, Api extends DurableToolApi<C>>(
	basePrepare: BashPrepare<C, Api>,
	backticks?: boolean,
): BashPrepare<C, Api>;
function createTmuxGuardBashPrepare<C, Api extends DurableToolApi<C>>(
	basePrepare?: BashPrepare<C, Api>,
	backticks = true,
): BashPrepare<C, Api> {
	return async (execution, api, context) => {
		await basePrepare?.(execution, api, context);
		const reason = await inspectExecution(
			execution.command,
			api,
			context,
			backticks,
			execution.cwd,
		);
		if (reason !== undefined) {
			throw new Error(reason);
		}
	};
}
