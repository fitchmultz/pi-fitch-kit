import { type BigIntStats, type FSWatcher, lstatSync, mkdirSync, statSync, watch } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { formatStateFileStat } from "./state-file.ts";

export type StateWatcher = {
	start: (active: boolean, ctx?: ExtensionContext) => void;
	sync: (ctx?: ExtensionContext) => void;
	stop: () => void;
};

type Binding = { close: () => void; check?: () => void };
type FileChange = (path?: string) => void;

function watchDirectory(
	dir: string,
	paths: readonly string[],
	onChange: FileChange,
	onError: () => void,
): Binding | undefined {
	const names = new Set(paths.map((path) => basename(path)));
	try {
		mkdirSync(dir, { recursive: true });
		let active = true;
		const watcher = watch(dir, { persistent: false }, (_event, name) => {
			if (active && (name === null || names.has(name))) {
				onChange(name === null ? undefined : join(dir, name));
			}
		});
		const close = (): void => {
			if (active) {
				active = false;
				watcher.close();
			}
		};
		watcher.on("error", () => {
			if (active) {
				close();
				onError();
			}
		});
		return { close };
	} catch {
		return undefined;
	}
}

const identity = (stat: BigIntStats): string => `${stat.dev}:${stat.ino}`;

function directoryIdentity(dir: string): string | undefined {
	try {
		const stat = statSync(dir, { bigint: true, throwIfNoEntry: false });
		return stat?.isDirectory() === true ? identity(stat) : undefined;
	} catch {
		return undefined;
	}
}

function fileSnapshot(
	path: string,
): { inode: string; stamp: string; symlink: boolean } | undefined {
	try {
		const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
		const symlink = entry?.isSymbolicLink() === true;
		const file = symlink ? statSync(path, { bigint: true, throwIfNoEntry: false }) : entry;
		if (file?.isFile() !== true) {
			return undefined;
		}
		const stamp = formatStateFileStat(file);
		return {
			inode: identity(file),
			stamp: symlink ? `${formatStateFileStat(entry)}:${stamp}` : stamp,
			symlink,
		};
	} catch {
		return undefined;
	}
}

function watchableFile(
	path: string,
	invalidate: FileChange,
	reconcile: (fileCheck: () => boolean) => void,
): { check: (all: boolean) => boolean; close: () => void } {
	let current: ReturnType<typeof fileSnapshot>;
	let watcher: FSWatcher | undefined;
	let verify: NodeJS.Immediate | undefined;

	const close = (): void => {
		if (verify !== undefined) {
			clearImmediate(verify);
			verify = undefined;
		}
		const old = watcher;
		watcher = undefined;
		old?.close();
	};

	function attach(inode: string): void {
		try {
			const opened = watch(path, { persistent: false }, () => {
				if (watcher === opened) {
					reconcile(() => check(true, true));
				}
			});
			opened.on("error", () => {
				if (watcher === opened) {
					close(); // The next tick retries without losing the last observed stamp.
				}
			});
			// Node only opens paths. Close promptly if the path changed between stat and watch.
			if (fileSnapshot(path)?.inode !== inode) {
				opened.close();
				return;
			}
			watcher = opened;
			// libuv 1.52.1 arms the vnode in the poll phase, not inside watch(). Two
			// check phases straddle a poll even when attaching in an I/O callback.
			verify = setImmediate(() => {
				verify = setImmediate(() => {
					verify = undefined;
					reconcile(() => check(true));
				});
			});
		} catch {
			// An unavailable watch stays on the stat fallback until it opens.
		}
	}

	function check(all: boolean, event = false): boolean {
		if (!all && watcher !== undefined && current?.symlink !== true) {
			return false;
		}
		const next = fileSnapshot(path);
		const changed = event || next?.stamp !== current?.stamp;
		if (next?.inode !== current?.inode) {
			close();
		}
		current = next;
		if (next !== undefined && watcher === undefined) {
			attach(next.inode);
		}
		if (changed) {
			invalidate(path);
		}
		return changed;
	}

	return { check, close };
}

function watchDarwin(
	dir: string,
	paths: readonly string[],
	invalidate: FileChange,
	onChange: () => void,
): Binding {
	let parent = directoryIdentity(dir);
	const files = paths.map((path) => watchableFile(path, invalidate, check));
	for (const file of files) {
		file.check(true);
	}

	function check(fileCheck?: () => boolean): void {
		// Check the parent during file events too. A file can rebind when the
		// parent changes and changes back within one timer interval.
		const next = directoryIdentity(dir);
		const replaced = next !== parent;
		parent = next;
		let changed = fileCheck?.() ?? false;
		if (replaced || fileCheck === undefined) {
			for (const file of files) {
				if (file.check(replaced)) {
					changed = true;
				}
			}
		}
		if (changed) {
			onChange();
		}
	}
	// kqueue follows inodes. A pathname stat catches parent replacement or symlink retargeting
	// without a directory subscription. Ordinary sibling writes don't change dev/ino.
	const timer = setInterval(check, 500).unref();
	return {
		check,
		close: () => {
			clearInterval(timer);
			for (const file of files) {
				file.close();
			}
		},
	};
}

/** Follow shared state without a macOS FSEvents subscription to the agent tree. */
export function createFileStateWatcher(
	getStatePaths: (ctx?: ExtensionContext) => readonly string[],
	onChange: (ctx?: ExtensionContext) => void,
	invalidate: FileChange,
	resolveFallbackDir: (ctx?: ExtensionContext) => string,
): StateWatcher {
	let binding: Binding | undefined;
	let watchedKey: string | undefined;
	let active = false;
	const stop = (): void => {
		active = false;
		binding?.close();
		binding = undefined;
		watchedKey = undefined;
	};
	const sync = (ctx?: ExtensionContext): void => {
		if (!active) {
			return;
		}
		const paths = [...new Set(getStatePaths(ctx))].sort();
		const dir = paths[0] === undefined ? resolveFallbackDir(ctx) : dirname(paths[0]);
		const key = [dir, ...paths].join("\0");
		if (key === watchedKey && binding !== undefined) {
			binding.check?.();
			return;
		}
		const replaced = watchedKey !== undefined && key !== watchedKey;
		binding?.close();
		binding =
			process.platform === "darwin"
				? watchDarwin(dir, paths, invalidate, onChange)
				: watchDirectory(
						dir,
						paths,
						(path) => {
							invalidate(path);
							onChange();
						},
						() => {
							binding = undefined;
							watchedKey = undefined;
						},
					);
		watchedKey = binding === undefined ? undefined : key;
		if (replaced) {
			onChange(ctx);
		}
	};
	return {
		start(enabled, ctx) {
			if (!enabled) {
				stop();
				return;
			}
			active = true;
			sync(ctx);
		},
		sync,
		stop,
	};
}
