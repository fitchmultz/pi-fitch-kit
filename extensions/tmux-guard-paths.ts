const collapsePathSegments = (parts: readonly string[], absolute: boolean): string[] => {
	const stack: string[] = [];
	for (const part of parts) {
		if (part.length === 0 || part === ".") {
			continue;
		}
		if (part === "..") {
			const prev = stack.at(-1);
			if (prev !== undefined && prev !== "..") {
				stack.pop();
			} else if (!absolute) {
				stack.push("..");
			}
			continue;
		}
		stack.push(part);
	}
	return stack;
};

/** True when `value` uses a Windows drive-letter or UNC root (where `\` is a path separator). */
export const isWindowsPath = (value: string): boolean =>
	/^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\");

/** Returns the final path segment, treating `\` as a separator only for Windows paths. */
export const pathBasename = (value: string): string => {
	const win = isWindowsPath(value);
	const trimmed = value.replace(win ? /[\\/]+$/ : /\/+$/, "");
	if (trimmed.length === 0 || (win && /^[A-Za-z]:$/.test(trimmed))) {
		return "";
	}
	const sep = win
		? Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"))
		: trimmed.lastIndexOf("/");
	return sep === -1 ? trimmed : trimmed.slice(sep + 1);
};

/** Normalizes a POSIX-style path without Node builtins. */
export const normalizePosixPath = (value: string): string => {
	if (value.length === 0) {
		return ".";
	}
	const absolute = value.startsWith("/");
	const stack = collapsePathSegments(value.split("/"), absolute);
	if (absolute) {
		return `/${stack.join("/")}`;
	}
	return stack.length === 0 ? "." : stack.join("/");
};

type PathRoot = { readonly root: string; readonly rest: string; readonly sep: "/" | "\\" };

const splitPathRoot = (value: string, allowWindows = true): PathRoot | undefined => {
	if (allowWindows) {
		const drive = /^([A-Za-z]:)([\\/].*)$/.exec(value);
		if (drive !== null) {
			const letter = drive[1] ?? "";
			const tail = drive[2] ?? "";
			return { root: `${letter}\\`, rest: tail.slice(1), sep: "\\" };
		}
		if (value.startsWith("\\\\") || value.startsWith("//")) {
			const normalized = value.slice(2).replaceAll("/", "\\");
			const parts = normalized.split("\\");
			const server = parts[0] ?? "";
			const share = parts[1] ?? "";
			if (server.length > 0 && share.length > 0) {
				return { root: `\\\\${server}\\${share}\\`, rest: parts.slice(2).join("\\"), sep: "\\" };
			}
			return { root: "\\\\", rest: normalized, sep: "\\" };
		}
	}
	if (value.startsWith("/")) {
		return { root: "/", rest: value.slice(1), sep: "/" };
	}
	return undefined;
};

/** True when `value` is absolute under POSIX or (when `baseDir` is absent or Windows) drive/UNC semantics. */
export const isAbsolutePath = (value: string, baseDir?: string): boolean =>
	splitPathRoot(value, baseDir === undefined ? true : isWindowsPath(baseDir)) !== undefined;

const formatRootedPath = (root: PathRoot, tail: string): string => {
	const parts = root.sep === "\\" ? tail.split(/[\\/]/) : tail.split("/");
	return `${root.root}${collapsePathSegments(parts, true).join(root.sep)}`;
};

const isWindowsRootRelative = (rawPath: string): boolean =>
	(rawPath.startsWith("/") && !rawPath.startsWith("//")) ||
	(rawPath.startsWith("\\") && !rawPath.startsWith("\\\\"));

const resolveRootedPath = (baseDir: string, rawPath: string): string => {
	const baseIsWin = isWindowsPath(baseDir);
	const baseRoot = splitPathRoot(baseDir, baseIsWin);
	if (baseIsWin && baseRoot !== undefined && isWindowsRootRelative(rawPath)) {
		return formatRootedPath(baseRoot, rawPath.slice(1));
	}
	const targetRoot = splitPathRoot(rawPath, baseIsWin);
	if (targetRoot !== undefined) {
		return formatRootedPath(targetRoot, targetRoot.rest);
	}
	if (baseRoot !== undefined) {
		const joined =
			baseRoot.sep === "\\" ? `${baseRoot.rest}\\${rawPath}` : `${baseRoot.rest}/${rawPath}`;
		return formatRootedPath(baseRoot, joined);
	}
	return normalizePosixPath(`${baseDir}/${rawPath}`);
};

/** Resolves `rawPath` against `baseDir` (and optional `homeDir` for `~` prefixes) without Node builtins. */
export const resolvePathAgainstDir = (
	baseDir: string,
	rawPath: string,
	homeDir?: string,
): string => {
	if (rawPath === "~") {
		return homeDir ?? rawPath;
	}
	const homeIsWin = isWindowsPath(homeDir ?? baseDir);
	if (rawPath.startsWith("~/") || (homeIsWin && rawPath.startsWith("~\\"))) {
		if (homeDir === undefined) {
			return rawPath;
		}
		const rest = rawPath.slice(2).replace(homeIsWin ? /^[\\/]+/ : /^\/+/, "");
		return resolvePathAgainstDir(homeDir, rest, homeDir);
	}
	return resolveRootedPath(baseDir, rawPath);
};
