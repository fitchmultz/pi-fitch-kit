import { globSync } from "node:fs";
import { basename } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import type {
	Extension,
	ExtensionCommandContext,
	ExtensionFactory,
	ExtensionToolContext,
	LoadExtensionsResult,
	SessionManager,
	RegisteredCommand,
} from "@earendil-works/pi-coding-agent";
export {
	isRecord,
	jsonField,
	jsonList,
	jsonNumber,
	jsonString,
	jsonStrings,
	requireRecord,
} from "../../scripts/json-values.ts";

/** A registered event handler as the loose callable a regression drives. */
export type DrivenHandler = (...args: unknown[]) => Promise<unknown>;

export const invisibleReplies = [
	"\u200b",
	"\u2063",
	"\u200c\u200c\n",
	"\u200b \u200b",
	" \u200d",
	"\x1b[31m\x1b[0m",
	"\x1b]0;https://example.com/title\x07",
];

/** The common surface of command fixtures; each scenario supplies its own UI and model. */
type CommandFixture = {
	sessionManager: { getBranch: () => readonly unknown[] };
} & ({ hasUI: false } | { hasUI: boolean; ui: Pick<ExtensionCommandContext["ui"], "notify"> });

type DrivenCommand = Pick<RegisteredCommand, "getArgumentCompletions"> & {
	handler: (args: string, ctx: CommandFixture) => Promise<void>;
};

/** Official Pi disposes synchronously; Fitch Pi can return pending runtime cleanup. */
export async function disposeSession(
	session: { dispose: () => void | Promise<void> } | undefined,
): Promise<void> {
	await session?.dispose();
}

/** A resolved-later gate for sequencing assertions. */
export const gate = (): { promise: Promise<null>; open: () => void } => {
	const { promise, resolve } = Promise.withResolvers<null>();
	return {
		promise,
		open: () => {
			resolve(null);
		},
	};
};

/** The sole loaded extension, failing loudly when the load did not produce one. */
export const soleExtension = (loaded: { extensions: Extension[] }): Extension => {
	const [extension] = loaded.extensions;
	if (loaded.extensions.length !== 1 || extension === undefined) {
		throw new Error(`expected exactly one loaded extension, got ${loaded.extensions.length}`);
	}
	return extension;
};

/** The handlers of a loaded extension, keyed by event name. */
export const drivenHandlers = (extension: Extension): Record<string, DrivenHandler[]> =>
	Object.fromEntries(extension.handlers);

/** Load the same imported factory as the test, with Pi's real registration API. */
export async function loadFactory(
	agentDir: string,
	factory: ExtensionFactory,
): Promise<LoadExtensionsResult> {
	const { DefaultResourceLoader, SettingsManager } =
		await import("@earendil-works/pi-coding-agent");
	const loader = new DefaultResourceLoader({
		cwd: agentDir,
		agentDir,
		settingsManager: SettingsManager.inMemory({}),
		extensionFactories: [factory],
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
	});
	await loader.reload();
	const loaded = loader.getExtensions();
	if (loaded.errors.length > 0) {
		throw new Error(JSON.stringify(loaded.errors));
	}
	return loaded;
}

/** Real tool contexts without loading user settings, credentials or a network catalog. */
export async function offlineToolContext(
	cwd: string,
	callId: string,
	manager?: SessionManager,
): Promise<ExtensionToolContext> {
	const { InMemoryCredentialStore } = await import("@earendil-works/pi-ai");
	const { createExtensionRuntime, ExtensionRunner, ModelRegistry, ModelRuntime, SessionManager } =
		await import("@earendil-works/pi-coding-agent");
	const runtime = createExtensionRuntime();
	runtime.getThinkingLevel = () => "off";
	const models = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const runner = new ExtensionRunner(
		[],
		runtime,
		cwd,
		manager ?? SessionManager.inMemory(cwd),
		new ModelRegistry(models),
	);
	return runner.createToolContext(callId, undefined);
}

/** The sole handler registered for one event, failing loudly when absent. */
export const handlerFor = (
	handlers: Record<string, DrivenHandler[]>,
	name: string,
): DrivenHandler => {
	const handler = handlers[name]?.[0];
	if (handler === undefined) {
		throw new Error(`missing handler registration: ${name}`);
	}
	return handler;
};

/** Sorted prompt template names discovered under prompts/. */
export const discoveredPromptNames = (root: string): string[] => {
	const names = globSync("prompts/**/*.md", { cwd: root })
		.filter((relPath) => relPath.split("/").every((segment) => !segment.startsWith(".")))
		.map((relPath) => basename(relPath, ".md"))
		.sort();
	if (names.length === 0) {
		throw new Error("expected at least one prompt markdown file under prompts/");
	}
	if (new Set(names).size !== names.length) {
		throw new Error(`duplicate prompt template names under prompts/: ${names.join(", ")}`);
	}
	return names;
};

/** The command registered under one name, failing loudly when absent. */
export const commandFor = (commands: Extension["commands"], name: string): DrivenCommand => {
	const command = commands.get(name);
	if (command === undefined) {
		throw new Error(`missing command registration: ${name}`);
	}
	return {
		...command,
		handler: (args, ctx) =>
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- RegisteredCommand.handler requires nominal ExtensionCommandContext/ModelRegistry; scenario fixtures pass partial UI/session/modelRegistry stubs while boundary/smoke suites cover full Pi sessions.
			command.handler(args, ctx as ExtensionCommandContext),
	};
};

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const pngChunk = (type: string, data: Buffer): Buffer => {
	const header = Buffer.alloc(8);
	header.writeUInt32BE(data.length, 0);
	header.write(type, 4, 4, "ascii");
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(data, crc32(header.subarray(4))) >>> 0, 0);
	return Buffer.concat([header, data, crc]);
};

/** Encodes a deterministic noisy RGBA PNG using uncompressed zlib blocks (much faster than WASM deflate). */
export const makeStoredPng = (width: number, height: number, initialSeed = 123456789): string => {
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8;
	ihdr[9] = 6;
	const rowBytes = 1 + width * 4;
	const raw = Buffer.alloc(height * rowBytes);
	let seed = initialSeed | 0;
	for (let y = 0; y < height; y++) {
		const rowOffset = y * rowBytes;
		raw[rowOffset] = 0;
		for (let x = 0; x < width; x++) {
			const pixel = rowOffset + 1 + x * 4;
			seed ^= seed << 13;
			seed ^= seed >>> 17;
			seed ^= seed << 5;
			raw[pixel] = seed & 255;
			raw[pixel + 1] = (seed >>> 8) & 255;
			raw[pixel + 2] = (seed >>> 16) & 255;
			raw[pixel + 3] = 255;
		}
	}
	return Buffer.concat([
		PNG_SIGNATURE,
		pngChunk("IHDR", ihdr),
		pngChunk("IDAT", deflateSync(raw, { level: 0 })),
		pngChunk("IEND", Buffer.alloc(0)),
	]).toString("base64");
};
