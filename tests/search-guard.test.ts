import assert from "node:assert/strict";
import { test } from "node:test";
import searchGuard, { inspectSearchCommand } from "../extensions/search-guard.ts";
import { useFoldedWorkspace } from "./support/folded-extensions-harness.test-support.ts";
import { drivenHandlers, handlerFor, loadFactory } from "./support/test-harness.test-support.ts";

const blockedGrep = [
	"grep -r foo .",
	"grep -R foo .",
	"grep -rn foo .",
	"grep -rni foo .",
	"grep -rnE foo .",
	"grep -rli foo .",
	"grep -Rl foo .",
	"grep -RIn foo .",
	"grep --recursive foo .",
	"grep --dereference-recursive foo .",
	"grep -d recurse foo .",
	"grep -ndrecurse foo .",
	"grep --directories=recurse foo .",
	"grep --directories recurse foo .",
	"grep -rn -e -r .",
	"grep --regexp -r -R -- .",
	"grep -r -f patterns.txt .",
	"grep -r -- -n .",
	"egrep -r foo .",
	"fgrep -R foo .",
	"/usr/bin/grep -r foo .",
	"env MODE=dev command -- grep -r foo .",
	"builtin grep -r foo .",
	"sudo -u runner timeout -s INT 10s nice -n 4 nohup grep -r foo .",
	"exec -a process-label grep -r foo .",
	`sandbox-exec -p '(allow default)' /usr/bin/grep -r foo .`,
	"printf '%s\\n' test; grep -r foo .",
	"grep foo . -r",
	"gr'ep' -r foo .",
	String.raw`g\rep -r foo .`,
	`bash -lc 'grep -r foo .'`,
	`sh -c 'echo "$(grep -r foo .)"'`,
	`zsh -c 'grep -r foo .'`,
	`eval 'grep -r foo .'`,
	"echo 'grep -r foo .' | sh",
	"printf '%s\\n' 'grep -r foo .' | bash -s",
	"bash <<'EOF'\ngrep -r foo .\nEOF",
	"sh <<EOF\ngrep -r foo .\nEOF",
	"bash <<< 'grep -r foo .'",
	"cat <<'EOF' | bash\ngrep -r foo .\nEOF",
];

const blockedFind = [
	"find",
	"find .",
	`find /path -name '*.ts'`,
	"find ~/Projects -maxdepth 5",
	"find . -type f | sort",
	`find -L . -iname '*foo*'`,
	"env /usr/bin/find . -maxdepth 2",
	"find . -maxdepth 1 -maxdepth 2 -print",
	"find . -name -delete",
	"find . -name -exec",
	"find . -printf '-exec %p\\n'",
	`find . -name '-maxdepth' -print`,
	"find . -newermt -fprint",
	"find -f -exec -print",
	"find . -name .git -prune -o -print",
	"find . -depth -prune -print",
	"find . -prune -depth",
	"find -d ./src/* -prune -type f -print",
	"find . -prune -mindepth 3 -print",
	"find . -prune -mindepth 2 -print",
	`sh -c 'eval "find ."'`,
	"echo $(find .)",
];

const allowed = [
	"git status",
	"cmd | grep foo",
	"git diff | grep -n bar",
	"grep pattern file.ts",
	"grep -E 'foo' a.ts b.ts",
	"grep -e -r file.ts",
	"grep -e-r file.ts",
	"grep -ine-r file.ts",
	"grep -f -R file.ts",
	"grep -f-R file.ts",
	"grep --regexp -r file.ts",
	"grep --regexp=-r file.ts",
	"grep --file -r file.ts",
	"grep --exclude -r pattern .",
	"grep --include-dir=-R pattern .",
	"grep --label -r pattern file.ts",
	"grep --group-separator -r -C1 pattern file.ts",
	"grep --exclude-f -r pattern file.ts",
	"grep -m -r pattern file.ts",
	"grep -A -r pattern file.ts",
	"grep -B -r pattern file.ts",
	"grep -C -r pattern file.ts",
	"grep -d -r pattern file.ts",
	"grep -D -R pattern file.ts",
	"grep -- -r file.ts",
	"grep -d skip pattern file.ts",
	"grep -r -d skip pattern .",
	"grep --recursive --directories=read pattern .",
	"grep --version -r pattern .",
	"grep -Vr pattern .",
	"cat file.ts | grep -r pattern -",
	"grep $FLAGS foo .",
	`grep "-$FLAGS" foo .`,
	"grep ${flags[@]} foo .",
	"rg --regexp foo .",
	"fd '*.ts'",
	"git grep -r foo",
	"git ls-files '*.ts'",
	"pgrep -R",
	"find /tmp/foo -delete",
	"find . -name '*.tmp' -exec rm {} +",
	"find . -name '*.tmp' -execdir rm {} \\;",
	"find . -ok rm {} \\;",
	"find . -okdir rm {} \\;",
	"find . -fls out.txt",
	"find . -fprint out.txt",
	"find . -fprint0 out.txt",
	"find . -fprintf out.txt '%p\\n'",
	"find . -maxdepth 0",
	"find . -maxdepth 1 -type f",
	"find . -maxdepth 5 -maxdepth 1",
	"find . -maxdepth 01",
	"find ./src/* -prune -type f -print",
	"find -L ./src/* -prune -type f",
	"find . -prune",
	"find . -prune -mindepth 1 -print",
	"find --help",
	"find --version",
	`echo 'grep -r'`,
	`git commit -m "find ."`,
	`git commit -m 'grep -r foo .'`,
	"# find .\nprintf 'ok\\n' # grep -r foo .",
	"cat <<'EOF'\nfind .\ngrep -r foo .\nEOF",
	`bash -c 'echo "find ."'`,
	`bash -c 'echo "$1"' _ 'find .'`,
	`bash -nc 'find .'`,
	"bash -n <<'EOF'\nfind .\nEOF",
	`echo 'find .' | bash script.sh`,
	`echo 'find .' | sh < script.sh`,
	`echo 'find .' > script.sh | sh`,
	`echo 'find .' 1>&2 | sh`,
	`printf -v code 'find .' | sh`,
	`printf '%s' "$code find ." | sh`,
	"sh <<EOF\n$prefix find .\nEOF",
	`sh <<< "$prefix find ."`,
	`env -S 'echo' grep -r foo .`,
	"command -v find",
	"command -pV grep -r foo .",
	"sudo -u runner -l /usr/bin/find .",
	"sudo --list -- /usr/bin/grep -r foo .",
	"sudo -e find .",
	"find . &&",
];

await test("blocks literal recursive searches, including nested shell source", async () => {
	for (const [tool, pipeline, cases] of [
		["grep", "rg", blockedGrep],
		["find", "fd", blockedFind],
	] as const) {
		for (const command of cases) {
			const reason = (await inspectSearchCommand(command)) ?? "";
			assert.match(reason, /^Blocked: recursive /, command);
			assert.ok(reason.includes("Nothing ran."), command);
			assert.ok(reason.includes(`native ${tool} tool`), command);
			assert.ok(reason.includes(`${pipeline} in a shell pipeline`), command);
		}
	}
});

await test("leaves ordinary searches, explicit find actions, and inert shell text alone", async () => {
	for (const command of allowed) {
		assert.equal(await inspectSearchCommand(command), undefined, command);
	}
});

async function checkSearchCases(cases: ReadonlyArray<readonly [string, boolean]>): Promise<void> {
	const actual: Array<readonly [string, boolean]> = [];
	for (const [command] of cases) {
		actual.push([command, (await inspectSearchCommand(command)) !== undefined]);
	}
	assert.deepEqual(actual, cases);
}

await test("distinguishes dynamic operands from options whose effects are unknown", async () => {
	await checkSearchCases([
		["grep -rn --include=*.ts foo .", true],
		["grep -rn --exclude-dir={node_modules,.git} foo .", true],
		['grep -rn -e "$PATTERN" .', true],
		['grep -rn -e"$PATTERN" ./src/*', true],
		['grep -rn foo "$HOME/Projects"', true],
		['grep -rn --regexp="$PATTERN" -- "$ROOT"', true],
		['find "$HOME/Projects" -name "*.ts"', true],
		["find . -name *.ts", true],
		["find {src,lib} -name '*.ts'", true],
		["find ./src/* -name '*.ts'", true],
		[`bash -c 'grep -rn foo .' _ "$arg"`, true],
		["env FOO=$BAR grep -rn foo .", true],
		["grep $FLAGS -rn foo .", false],
		['grep -rn "$FLAGS" foo .', false],
		['grep -rn -d "$DIRECTORIES" foo .', false],
		['grep -rn --directories="$DIRECTORIES" foo .', false],
		["grep -rn --include=$FLAGS foo .", false],
		['grep -e "${patterns[@]}" -rn foo .', false],
		["find . $PREDICATES", false],
		["find {src,-delete} -name '*.ts'", false],
		['find . -maxdepth "$DEPTH"', false],
		['find "$HOME/Projects" -maxdepth 1 -name "*.ts"', false],
		["find ./src/* -delete", false],
		[`bash "$FLAGS" -c 'grep -rn foo .'`, false],
		[`bash -c "$SCRIPT" 'grep -rn foo .'`, false],
	]);
});

await test("inspects searches scheduled through xargs", async () => {
	await checkSearchCases([
		["echo . | xargs find", true],
		["xargs -I{} find {} -name '*.ts'", true],
		["echo src | xargs grep -rn foo", true],
		["echo . | xargs -I{} find {} -type f -maxdepth 1", false],
		["echo '-maxdepth 1' | xargs find .", false],
		["echo '-d skip' | xargs grep -rn foo .", false],
		["echo . | xargs -I{} find {} -delete", false],
		["echo --recursive | xargs echo grep", false],
		["echo '-r foo .' | xargs -x0 grep", false],
		["echo '-r foo .' | xargs -o0 grep", false],
		["printf -- '-r\\nfoo\\nfile.ts\\n' | xargs -n 1 grep", false],
		["printf -- '-r\\nfoo\\nfile.ts\\n' | xargs -L1 grep", false],
		["printf -- '-r\\nfoo\\nfile.ts\\n' | xargs --max-args=1 grep", false],
		["printf -- '-r\\nfoo\\nfile.ts\\n' | xargs --max-lines=1 grep", false],
		["echo src | xargs -n 1 grep -rn foo", true],
		["xargs -I{} find . -maxdepth {}", false],
		["xargs -I{} echo 'grep -rn foo {}'", false],
	]);
});

await test("recognizes grep's initial-tab switch and recursive rgrep alias", async () => {
	await checkSearchCases([
		["grep -rnT foo .", true],
		["rgrep foo .", true],
		["rgrep -d skip foo .", false],
		["rgrep --help", false],
	]);
});

await test("parses shell flags after -c and honors clustered noexec", async () => {
	await checkSearchCases([
		[`bash -c -- 'grep -rn foo .'`, true],
		[`bash -c -e 'grep -rn foo .'`, true],
		[`bash -c -o errexit -- 'grep -rn foo .'`, true],
		[`bash -eo noexec -c 'grep -rn foo .'`, false],
		[`bash -c -eo noexec 'grep -rn foo .'`, false],
		[`bash -eo errexit -c 'grep -rn foo .'`, true],
		[`bash -oc errexit 'grep -rn foo .'`, true],
		[`bash -oe errexit -c 'grep -rn foo .'`, true],
		[`bash -Oec extglob 'grep -rn foo .'`, true],
		[`bash -oe noexec -c 'grep -rn foo .'`, false],
		[`bash -c - 'grep -rn foo .'`, true],
		[`echo 'echo "$1 $2"' | bash -s - -c 'grep -rn foo .'`, false],
	]);
});

await test("recognizes wrapper-only help and version after other flags", async () => {
	await checkSearchCases([
		["env -i --help find .", false],
		["nice -n 5 --help find .", false],
		["timeout --signal INT --version 5 find .", false],
		["env -u --help find .", true],
		["env -- find . --help", false],
		["env -i find . -name --help", true],
	]);
});

await test("coding-agent hook refuses only bash calls and background launches", async (t) => {
	const cwd = useFoldedWorkspace(t);
	const loaded = await loadFactory(cwd, searchGuard);
	const [extension] = loaded.extensions;
	assert.ok(extension);
	const guard = handlerFor(drivenHandlers(extension), "tool_call");
	const command = "touch should-not-run; find .";
	for (const [toolName, input] of [
		["bash", { command }],
		["background_command", { action: "start", command, cwd }],
		["background_command", { command }],
	] as const) {
		assert.deepEqual(await guard({ type: "tool_call", toolName, input }), {
			block: true,
			reason:
				"Blocked: recursive find. Nothing ran. Use the native find tool, or fd in a shell pipeline.",
		});
	}
	for (const [toolName, input] of [
		["background_command", { action: "status", command }],
		["background_command", { action: "cancel", command }],
		["grep", { command }],
		["find", { command }],
		["bash", { command: "git diff | grep -n bar" }],
		["bash", { command: 42 }],
	] as const) {
		assert.equal(await guard({ type: "tool_call", toolName, input }), undefined);
	}
});
