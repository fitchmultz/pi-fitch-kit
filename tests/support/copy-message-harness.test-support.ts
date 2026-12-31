import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { getNativeClipboard, type TuiMouseEvent } from "@earendil-works/pi-tui";
import type { CopyMessageTheme } from "../../extensions/copy-message-view.ts";

export const copyTheme: CopyMessageTheme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
};
export const altA = "\x1b[97;3u";

export function mouse(
	type: "press" | "release" | "click",
	x: number,
	y: number,
	width: number,
): TuiMouseEvent {
	return {
		type,
		button: "left",
		x,
		y,
		screenX: x,
		screenY: y,
		width,
		height: 24,
		shift: false,
		alt: false,
		ctrl: false,
	};
}

type ClipboardFixture = {
	cwd: string;
	env: NodeJS.ProcessEnv;
	text: () => string;
	wasRead: () => boolean;
	failWrites: () => void;
};

export function clipboardFixture(t: TestContext): ClipboardFixture {
	const cwd = mkdtempSync(join(tmpdir(), "pi-kit-copy-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const file = join(cwd, "clipboard");
	const readLog = join(cwd, "readback");
	const env: NodeJS.ProcessEnv = {
		PATH: cwd,
		PI_TEST_CLIPBOARD: file,
		PI_TEST_CLIPBOARD_READ: readLog,
	};
	t.mock.property(process, "env", env);
	const write = process.stdout.write.bind(process.stdout);
	t.mock.method(process.stdout, "write", (...args: Parameters<typeof write>) => {
		const [chunk]: readonly unknown[] = args;
		// Suppress terminal control strings without swallowing node:test's worker output.
		return typeof chunk === "string" && chunk.includes("\x1b]") ? true : write(...args);
	});
	const clipboard = process.platform === "linux" ? undefined : getNativeClipboard();
	const darwin = process.platform === "darwin";
	const android = process.platform === "android";
	const shell = android ? "/system/bin/sh" : "/bin/sh";
	const cat = android ? "/system/bin/cat" : "/bin/cat";
	const writer = join(cwd, darwin ? "pbcopy" : "termux-clipboard-set");
	const reader = join(cwd, darwin ? "pbpaste" : "termux-clipboard-get");
	let nativeRead = false;
	let fail = false;
	writeFileSync(file, "");
	if (clipboard !== undefined) {
		t.mock.method(clipboard, "getText", async () => {
			nativeRead = true;
			return env["PI_TEST_CLIPBOARD_READBACK"] ?? readFileSync(file, "utf8");
		});
	}
	if (clipboard === undefined || clipboard.setText === undefined) {
		if (!darwin) {
			env["TERMUX_VERSION"] = "fixture";
		}
		writeFileSync(writer, `#!${shell}\n${cat} > "$PI_TEST_CLIPBOARD"\n`, { mode: 0o700 });
		writeFileSync(
			reader,
			`#!${shell}\nprintf read > "$PI_TEST_CLIPBOARD_READ"\nif [ -n "$PI_TEST_CLIPBOARD_READBACK" ]; then\n  printf '%s' "$PI_TEST_CLIPBOARD_READBACK"\nelse\n  ${cat} "$PI_TEST_CLIPBOARD"\nfi\n`,
			{ mode: 0o700 },
		);
	} else {
		t.mock.property(clipboard, "setText", async (value: string) => {
			if (fail) {
				throw new Error("fixture clipboard unavailable");
			}
			writeFileSync(file, value);
		});
	}
	return {
		cwd,
		env,
		text: () => readFileSync(file, "utf8"),
		wasRead: () => nativeRead || existsSync(readLog),
		failWrites: () => {
			fail = true;
			rmSync(writer, { force: true });
			// Fitch Pi falls back to OSC 52 in Termux or on display-less Linux.
			delete env["TERMUX_VERSION"];
			env["DISPLAY"] = ":clipboard-fixture";
		},
	};
}
