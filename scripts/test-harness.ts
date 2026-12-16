import { globSync } from "node:fs";
import { basename } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import type {
	Extension,
	ExtensionToolContext,
	ExtensionUIContext,
	RegisteredCommand,
} from "@earendil-works/pi-coding-agent";

/** A registered event handler as the loose callable a regression drives. */
export type DrivenHandler = (...args: unknown[]) => Promise<unknown>;

/** A registered slash command as the loose callable a regression drives. */
export type DrivenCommand = {
	handler: (args: string, ctx: unknown) => Promise<void>;
	getArgumentCompletions?: RegisteredCommand["getArgumentCompletions"];
};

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

/** The value as a string-keyed record, failing loudly with the label when not. */
export const requireRecord = (value: unknown, label: string): Record<string, unknown> => {
	if (!isRecord(value)) {
		throw new Error(`expected ${label} to be an object`);
	}
	return value;
};

/** A JSON array, failing loudly with its label when the value is not one. */
export const jsonList = (value: unknown, label: string): unknown[] => {
	if (!Array.isArray(value)) {
		throw new Error(`expected ${label} to be an array`);
	}
	return value;
};

/** A JSON string, failing loudly with its label when the value is not one. */
export const jsonString = (value: unknown, label: string): string => {
	if (typeof value !== "string") {
		throw new Error(`expected ${label} to be a string`);
	}
	return value;
};

/** A JSON number, failing loudly with its label when the value is not one. */
export const jsonNumber = (value: unknown, label: string): number => {
	if (typeof value !== "number") {
		throw new Error(`expected ${label} to be a number`);
	}
	return value;
};

/** A JSON array of strings, failing loudly with its label on any non-string item. */
export const jsonStrings = (value: unknown, label: string): string[] =>
	jsonList(value, label).map((item, index) => jsonString(item, `${label}[${index}]`));

/** A JSON object field, failing loudly when the field is not an object. */
export const jsonField = (
	record: Record<string, unknown>,
	key: string,
	label: string,
): Record<string, unknown> => requireRecord(record[key], label);

/** True when the value is a plain string-keyed record. */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** The sole loaded extension, failing loudly when the load did not produce one. */
export const soleExtension = (loaded: { extensions: Extension[] }): Extension => {
	const extension = loaded.extensions[0];
	if (extension === undefined) {
		throw new Error("expected exactly one loaded extension");
	}
	return extension;
};

/** The handlers of a loaded extension, keyed by event name. */
export const drivenHandlers = (extension: Extension): Record<string, DrivenHandler[]> =>
	Object.fromEntries(extension.handlers);

/* oxlint-disable typescript/no-unsafe-type-assertion -- QX-002: Pi's command and tool contexts
 * are structurally complete or nominal (ModelRegistry's private runtime), so unit-style
 * regressions drive them with deliberate partial fixtures. The narrowing casts live only in
 * this module; scripts pass raw partial objects instead of casting at call sites. */

/** The commands of a loaded extension, keyed by command name. */
export const drivenCommands = (extension: Extension): Record<string, DrivenCommand> =>
	Object.fromEntries(extension.commands) as unknown as Record<string, DrivenCommand>;

/** A partial Pi tool-execute context fixture carrying only the confirm UI a
 * tool reads; executed paths must not touch the remaining members. */
export const toolContext = (ui?: Pick<ExtensionUIContext, "confirm">): ExtensionToolContext =>
	(ui === undefined ? {} : { hasUI: true, ui }) as unknown as ExtensionToolContext;

/** A richer partial tool-execute context fixture a regression builds itself. */
export const toolContextFrom = (fixture: Record<string, unknown>): ExtensionToolContext =>
	fixture as unknown as ExtensionToolContext;

/* oxlint-enable typescript/no-unsafe-type-assertion */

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
export const commandFor = (
	commands: Record<string, DrivenCommand>,
	name: string,
): DrivenCommand => {
	const command = commands[name];
	if (command === undefined) {
		throw new Error(`missing command registration: ${name}`);
	}
	return command;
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
