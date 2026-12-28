import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const outPath = join(root, "types/tts.d.ts");
const tsc = join(root, "node_modules/typescript/bin/tsc");
const oxfmt = join(root, "node_modules/oxfmt/bin/oxfmt");
const HEADER = "// Generated from extensions/tts-core.ts by `npm run types:tts`.\n";

export function renderTtsDeclaration(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-kit-tts-types-"));
	try {
		execFileSync(
			process.execPath,
			[
				tsc,
				"--ignoreConfig",
				"--declaration",
				"--emitDeclarationOnly",
				"--target",
				"ES2024",
				"--module",
				"NodeNext",
				"--moduleResolution",
				"NodeNext",
				"--types",
				"node",
				"--strict",
				"--skipLibCheck",
				"--allowImportingTsExtensions",
				"--outDir",
				dir,
				join(root, "extensions/tts-core.ts"),
			],
			{ cwd: root, stdio: "inherit" },
		);
		const emitted = readFileSync(join(dir, "tts-core.d.ts"), "utf8").replace(
			/^import \{ Buffer \} from "node:buffer";/m,
			'import type { Buffer } from "node:buffer";',
		);
		return execFileSync(process.execPath, [oxfmt, "--stdin-filepath", outPath], {
			cwd: root,
			encoding: "utf8",
			input: `${HEADER}${emitted}`,
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

if (import.meta.main && process.argv.includes("--write")) {
	writeFileSync(outPath, renderTtsDeclaration());
}
