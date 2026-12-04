import { randomUUID } from "node:crypto";
import {
	mkdirSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { errnoCode, isRecord } from "./stash-state.ts";

// Match standalone pi-stash's 50 × 20 ms retry window. An ownerless directory
// must also be quiet for that full window before it can be recovered.
const RETRY_MS = 20;
const WAIT_MS = 50 * RETRY_MS;

function readOwnerPid(file: string): number | undefined {
	try {
		const owner: unknown = JSON.parse(readFileSync(file, "utf8"));
		const pid = isRecord(owner) ? owner.pid : undefined;
		return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fffffff
			? pid
			: undefined;
	} catch (error) {
		if (!(error instanceof SyntaxError) && errnoCode(error) !== "ENOENT") {
			throw error;
		}
		return undefined;
	}
}

function abandoned(ownerFile: string, directory: string): boolean {
	const pid = readOwnerPid(ownerFile);
	if (pid === undefined) {
		return isStale(directory);
	}
	try {
		process.kill(pid, 0);
		return false;
	} catch (error) {
		return errnoCode(error) === "ESRCH";
	}
}

function isStale(directory: string): boolean {
	const stats = statSync(directory, { throwIfNoEntry: false });
	return stats !== undefined && Date.now() - stats.mtimeMs >= WAIT_MS;
}

function removeEmptyDirectory(dir: string): boolean {
	try {
		rmdirSync(dir);
		return true;
	} catch (error) {
		const code = errnoCode(error);
		if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST") {
			throw error;
		}
		return false;
	}
}

function recoverLock(lock: string, active: string): boolean {
	let entries: string[];
	try {
		entries = readdirSync(active);
	} catch (error) {
		if (errnoCode(error) !== "ENOENT") {
			throw error;
		}
		// Old releases used an empty directory; also accept a legacy root owner.json.
		const legacy = join(lock, "owner.json");
		if (abandoned(legacy, lock)) {
			rmSync(legacy, { force: true });
			return removeEmptyDirectory(lock);
		}
		return false;
	}
	let removedOwner = false;
	for (const entry of entries) {
		const generation = join(active, entry);
		if (abandoned(join(generation, "owner.json"), generation)) {
			// This path belongs only to the observed owner. A delayed reaper cannot
			// remove a newer generation; rmdir below only removes empty directories.
			rmSync(generation, { recursive: true, force: true });
			removedOwner = true;
		}
	}
	return (
		(removedOwner || (entries.length === 0 && isStale(active))) &&
		removeEmptyDirectory(active) &&
		removeEmptyDirectory(lock)
	);
}

function createLockDirectory(lock: string): boolean {
	try {
		mkdirSync(lock, { mode: 0o700 });
		return true;
	} catch (error) {
		if (errnoCode(error) !== "EEXIST") {
			throw error;
		}
		return false;
	}
}

function publishLock(lock: string, active: string, staging: string): boolean {
	if (!createLockDirectory(lock)) {
		return false;
	}
	try {
		renameSync(staging, active);
		return true;
	} catch (error) {
		const code = errnoCode(error);
		// APFS can report EINVAL when a concurrent recovery removes the destination parent.
		if (code === "ENOENT" || code === "ENOTEMPTY" || code === "EEXIST" || code === "EINVAL") {
			return false;
		}
		removeEmptyDirectory(lock);
		throw error;
	}
}

export async function acquireStashLock(file: string, signal: AbortSignal): Promise<() => void> {
	const lock = `${file}.lock`;
	const active = join(lock, "active");
	const token = randomUUID();
	const staging = `${lock}.${token}.tmp`;
	const stagedGeneration = join(staging, token);
	mkdirSync(dirname(lock), { recursive: true, mode: 0o700 });
	mkdirSync(stagedGeneration, { recursive: true, mode: 0o700 });
	try {
		writeFileSync(
			join(stagedGeneration, "owner.json"),
			JSON.stringify({ pid: process.pid, token }),
			{ mode: 0o600 },
		);
		const deadline = performance.now() + WAIT_MS;
		for (;;) {
			signal.throwIfAborted();
			if (publishLock(lock, active, staging)) {
				return () => {
					rmSync(join(active, token), { recursive: true, force: true });
					if (removeEmptyDirectory(active)) {
						removeEmptyDirectory(lock);
					}
				};
			}
			if (recoverLock(lock, active)) {
				continue;
			}
			if (performance.now() >= deadline) {
				throw new Error(`Stash is busy: ${file}`);
			}
			await delay(RETRY_MS, undefined, { signal });
		}
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
}
