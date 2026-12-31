import assert from "node:assert/strict";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import searchGuard, { inspectSearchCommand } from "../extensions/search-guard.ts";
import {
	drivenHandlers,
	handlerFor,
	isRecord,
	loadFactory,
	soleExtension,
} from "./support/test-harness.test-support.ts";

async function checkSearches(cases: readonly (readonly [string, boolean])[]): Promise<void> {
	for (const [command, blocked] of cases) {
		const reason = await inspectSearchCommand(command);
		if (blocked) {
			assert.match(reason ?? "", /^Blocked: recursive /, command);
		} else {
			assert.equal(reason, undefined, command);
		}
	}
}

await test("grep recursion is decided by options, rather than by lookalike operands", async () => {
	await checkSearches([
		["grep -rnT foo .", true],
		["grep --dereference-recursive foo .", true],
		["grep -ndrecurse foo .", true],
		["grep --directories recurse foo .", true],
		["grep foo . -r", true],
		["grep --regexp -r -R -- .", true],
		["egrep -r foo .", true],
		["rgrep foo .", true],
		["gr'ep' -r foo .", true],
		[String.raw`g\rep -r foo .`, true],
		["git diff | grep -n bar", false],
		["grep -ine-r file.ts", false],
		["grep -f -R file.ts", false],
		["grep --exclude -r pattern .", false],
		["grep -m -r pattern file.ts", false],
		["grep --regexp=-r file.ts", false],
		["grep -- -r file.ts", false],
		["grep --recursive --directories=read pattern .", false],
		["grep -Vr pattern .", false],
		["rgrep -d skip foo .", false],
		["cat file.ts | grep -r pattern -", false],
		["git grep -r foo", false],
	]);
});

await test("find permits explicit actions and bounded traversal, including prune without implied descent", async () => {
	await checkSearches([
		["find", true],
		["find . -maxdepth 1 -maxdepth 2 -print", true],
		["find . -name -delete", true],
		["find . -printf '-exec %p\\n'", true],
		["find . -newermt -fprint", true],
		["find -f -exec -print", true],
		["find . -name .git -prune -o -print", true],
		["find . -depth -prune -print", true],
		["find -d ./src/* -prune -type f -print", true],
		["find . -prune -mindepth 2 -print", true],
		["find /tmp/foo -delete", false],
		["find . -name '*.tmp' -execdir rm {} \\;", false],
		["find . -okdir rm {} \\;", false],
		["find . -fprintf out.txt '%p\\n'", false],
		["find . -maxdepth 0", false],
		["find . -maxdepth 5 -maxdepth 1", false],
		["find -L ./src/* -prune -type f", false],
		["find . -prune -mindepth 1 -print", false],
		["find --version", false],
	]);
});

await test("blocks known recursion with dynamic operands, but allows unknown option effects or invalid shell source", async () => {
	await checkSearches([
		['grep -rn --regexp="$PATTERN" -- "$ROOT"', true],
		['grep -rn -e"$PATTERN" ./src/*', true],
		["grep -rn --include=*.ts foo .", true],
		["grep -rn --exclude-dir={node_modules,.git} foo .", true],
		["env FOO=$BAR grep -rn foo .", true],
		['find "$HOME/Projects" -name *.ts', true],
		["find {src,lib} -name '*.ts'", true],
		["grep $FLAGS -rn foo .", false],
		['grep -rn --directories="$DIRECTORIES" foo .', false],
		["grep -rn --include=$FLAGS foo .", false],
		['grep -e "${patterns[@]}" -rn foo .', false],
		["find . $PREDICATES", false],
		["find {src,-delete} -name '*.ts'", false],
		['find . -maxdepth "$DEPTH"', false],
		['find "$HOME/Projects" -maxdepth 1 -name "*.ts"', false],
		["find . &&", false],
	]);
});

await test("follows executable nested shell source while respecting validation flags and redirections", async () => {
	await checkSearches([
		["sh -c 'echo \"$(grep -r foo .)\"'", true],
		["bash -c -o errexit -- 'grep -r foo .'", true],
		["bash -Oec extglob 'grep -r foo .'", true],
		["sh -c 'eval \"find .\"'", true],
		["printf '%s\\n' 'grep -r foo .' | bash -s", true],
		["bash <<< 'find .'", true],
		["bash <<'EOF'\nfind .\nEOF", true],
		["cat <<'EOF' | bash\ngrep -r foo .\nEOF", true],
		["git commit -m 'grep -r foo .'", false],
		["cat <<'EOF'\nfind .\nEOF", false],
		["bash -c 'echo \"$1\"' _ 'find .'", false],
		["bash -c -eo noexec 'find .'", false],
		["bash -n <<'EOF'\nfind .\nEOF", false],
		["echo 'find .' | bash script.sh", false],
		["echo 'find .' | sh < script.sh", false],
		["echo 'find .' > script.sh | sh", false],
		["printf -v code 'find .' | sh", false],
		['sh <<< "$prefix find ."', false],
		["bash \"$FLAGS\" -c 'find .'", false],
	]);
});

await test("looks past executing wrappers but honors their queries and option operands", async () => {
	await checkSearches([
		["env MODE=dev command -- /usr/bin/grep -r foo .", true],
		["sudo -u runner timeout -s INT 10s nice -n 4 nohup grep -r foo .", true],
		["exec -a process-label grep -r foo .", true],
		["env -u --help find .", true],
		["env -i find . -name --help", true],
		["env -i --help find .", false],
		["timeout --signal INT --version 5 find .", false],
		["env -S 'echo' grep -r foo .", false],
		["command -pV grep -r foo .", false],
		["sudo --list -- /usr/bin/grep -r foo .", false],
		["sudo -e find .", false],
	]);
});

await test("xargs inspection respects templates, appended options, and invocation limits", async () => {
	await checkSearches([
		["echo . | xargs find", true],
		["xargs -I{} find {} -name '*.ts'", true],
		["echo src | xargs -n 1 grep -rn foo", true],
		["echo '-maxdepth 1' | xargs find .", false],
		["echo '-d skip' | xargs grep -rn foo .", false],
		["echo . | xargs -I{} find {} -delete", false],
		["echo '-r foo .' | xargs -x0 grep", false],
		["printf -- '-r\\nfoo\\nfile.ts\\n' | xargs --max-args=1 grep", false],
		["printf -- '-r\\nfoo\\nfile.ts\\n' | xargs -L1 grep", false],
		["xargs -I{} find . -maxdepth {}", false],
	]);
});

await test("the tool hook offers native alternatives only for shell calls that would launch a recursive search", async () => {
	using workspace = mkdtempDisposableSync(join(tmpdir(), "pi-search-guard-"));
	const extension = soleExtension(await loadFactory(workspace.path, searchGuard));
	const guard = handlerFor(drivenHandlers(extension), "tool_call");
	for (const [toolName, input, native, pipeline] of [
		["bash", { command: "grep -r foo ." }, "grep", "rg"],
		["background_command", { action: "start", command: "find ." }, "find", "fd"],
		["background_command", { command: "find ." }, "find", "fd"],
	] as const) {
		const result = await guard({ type: "tool_call", toolName, input });
		assert.ok(isRecord(result) && result["block"] === true && typeof result["reason"] === "string");
		assert.ok(result["reason"].includes("Nothing ran"));
		assert.ok(result["reason"].includes(`native ${native} tool`));
		assert.ok(result["reason"].includes(`${pipeline} in a shell pipeline`));
	}
	for (const [toolName, input] of [
		["background_command", { action: "status", command: "find ." }],
		["background_command", { action: "cancel", command: "find ." }],
		["find", { command: "find ." }],
		["bash", { command: "grep foo file.txt" }],
	] as const) {
		assert.equal(await guard({ type: "tool_call", toolName, input }), undefined);
	}
});
