import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

await test("ordinary shell calls leave the Bash parser unloaded", async (t) => {
	let parserResolved = false;
	const hook = registerHooks({
		resolve(specifier, context, next) {
			if (specifier === "unbash") {
				parserResolved = true;
			}
			return next(specifier, context);
		},
	});
	t.after(() => hook.deregister());
	const { inspectBacktickCommand } = await import("../extensions/backtick-guard.ts");
	assert.equal(await inspectBacktickCommand("git status"), undefined);
	assert.equal(parserResolved, false);
});

await test("detects backticks in code passed to a shell, not just in outer expansions", async () => {
	const { inspectBacktickCommand } = await import("../extensions/backtick-guard.ts");
	for (const command of [
		"bash -lc 'echo `date`'",
		"eval 'echo `date`'",
		"sh <<'EOF'\necho `date`\nEOF",
		"printf '%s' 'echo `date`' | sh",
		"cat <<'EOF' | sh\necho `date`\nEOF",
	]) {
		const reason = await inspectBacktickCommand(command);
		assert.match(reason ?? "", /Blocked: backtick command substitution/, command);
	}
});

await test("leaves literal backticks and unused shell input alone", async () => {
	const { inspectBacktickCommand } = await import("../extensions/backtick-guard.ts");
	for (const command of [
		"echo '`date`'",
		"printf '%s' \"\\`date\\`\" # `comment`",
		"cat <<'EOF'\n`literal`\nEOF",
		"echo 'cat <<\"EOF\"\n`literal`\nEOF' | sh",
		"sh <<'EOF' < /dev/null\necho `ignored`\nEOF",
		"echo 'echo `ignored`' | sh < /dev/null",
		"echo 'echo `ignored`' > /dev/null | sh",
	]) {
		assert.equal(await inspectBacktickCommand(command), undefined, command);
	}
});
