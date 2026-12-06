// pi-emphasis: display-only emphasis for assistant replies in Pi's terminal.
//
//   **anchor term**   bold keeps its weight and takes a theme color (link blue by default)
//   ✓ / ✗             take the success and error colors
//   [[Blocked]]       becomes a rounded status pill colored by its word, with that word's icon
//
// Stored messages, /copy, and HTML exports keep the original Markdown.
// In the terminal interface it also adds a reply_style section to the system prompt, telling the
// model how to write these (PI_EMPHASIS_GUIDANCE=0 turns that off).
import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { hasStandaloneEmphasis } from "./retired-standalone.ts";
import { getDeferredSystemMessages } from "./session-entries.ts";
import { isPreviewSectionsRequest, PREVIEW_SECTIONS_EVENT } from "./system-prompt-preview.ts";

import { decorate } from "./emphasis/markdown.ts";
import { renderDecorator, type RenderDecorator } from "./emphasis/render.ts";
import { createPalette, replyGuidance, type ThemeLike } from "./emphasis/style.ts";

const NOOP_DECORATOR: RenderDecorator = {
	headingPrefix: () => undefined,
	strongPrefix: () => undefined,
	text: () => undefined,
};

function inheritedReplyStyle(ctx: ExtensionContext): string | undefined {
	if (ctx.sessionManager.getHeader()?.parentSession === undefined) {
		return undefined;
	}
	const wrapped = getCurrentSystemMessage(getDeferredSystemMessages(ctx.sessionManager))?.sections
		?.reply_style;
	// Prompt options take the body. Pi adds the same wrapper when constructing the message.
	const open = "<reply_style>\n";
	const close = "\n</reply_style>";
	return wrapped?.startsWith(open) === true && wrapped.endsWith(close)
		? wrapped.slice(open.length, -close.length)
		: undefined;
}

function replyStyle(ctx: ExtensionContext, current: string | undefined): string | undefined {
	if (ctx.mode === "tui") {
		return current ?? (process.env.PI_EMPHASIS_GUIDANCE === "0" ? undefined : replyGuidance());
	}
	// Preserve the parent prompt byte for byte on a headless fork.
	return current ?? inheritedReplyStyle(ctx);
}

export default function emphasis(pi: ExtensionAPI): void {
	let currentTheme: (() => ThemeLike) | undefined;
	let legacy = false;
	registerRenderer(
		pi,
		() => currentTheme?.(),
		() => legacy,
	);
	const start = pi.on("session_start", async (_event, ctx) => {
		start();
		legacy = await hasStandaloneEmphasis(pi, ctx);
	});
	pi.on("session_start", (_event, ctx) => {
		currentTheme = ctx.mode === "tui" ? () => ctx.ui.theme : undefined;
	});
	pi.events.on(PREVIEW_SECTIONS_EVENT, (request) => {
		if (isPreviewSectionsRequest(request)) {
			const { ctx, sections } = request;
			const style =
				legacy && ctx.mode !== "tui" ? undefined : replyStyle(ctx, sections.reply_style);
			if (style !== undefined) {
				sections.reply_style = style;
			} else {
				delete sections.reply_style;
			}
		}
	});
	pi.on("before_agent_start", (event, ctx) => {
		if (legacy) {
			return;
		}
		const { sections } = event.systemPromptOptions;
		const style = replyStyle(ctx, sections.reply_style);
		if (style === undefined) {
			delete sections.reply_style;
		} else {
			sections.reply_style = style;
		}
	});
}

function registerRenderer(
	pi: ExtensionAPI,
	getTheme: () => ThemeLike | undefined,
	isLegacy: () => boolean,
): void {
	const portablePi: ExtensionAPI & {
		registerMarkdownRenderDecorator?: (create: (theme: Theme) => RenderDecorator) => void;
	} = pi;
	const configuredColor = process.env.PI_EMPHASIS_COLOR;
	const boldColor =
		configuredColor === undefined || configuredColor.length === 0 ? "mdLink" : configuredColor;
	if (typeof portablePi.registerMarkdownRenderDecorator === "function") {
		portablePi.registerMarkdownRenderDecorator((theme) =>
			isLegacy() ? NOOP_DECORATOR : renderDecorator(createPalette(theme, boldColor)),
		);
	} else {
		pi.registerMarkdownTransformer(
			(markdown, context) => {
				const currentTheme = getTheme();
				if (isLegacy() || currentTheme === undefined || context.messageType !== "assistant") {
					return markdown;
				}
				// Official Pi's theme is a stable proxy. The current color values can change without a new object.
				return decorate(markdown, createPalette(currentTheme, boldColor));
			},
			{ messageTypes: ["assistant"] },
		);
	}
}
