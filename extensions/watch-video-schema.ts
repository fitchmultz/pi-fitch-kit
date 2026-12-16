import { StringEnum } from "@earendil-works/pi-ai";
import { type Static, Type } from "typebox";

export const parameters = Type.Object(
	{
		path: Type.String({
			description:
				"Path to a local video file, relative to the working directory or absolute (~ is supported).",
		}),
		question: Type.Optional(
			Type.String({
				description: "What to look for. Defaults to a timestamped summary of the video and audio.",
			}),
		),
		start: Type.Optional(
			Type.Union([Type.Number(), Type.String()], {
				description: "Clip start in seconds (e.g. 12.5), MM:SS or HH:MM:SS.",
			}),
		),
		end: Type.Optional(
			Type.Union([Type.Number(), Type.String()], {
				description: "Clip end (same format as start).",
			}),
		),
		fps: Type.Optional(
			Type.Number({
				exclusiveMinimum: 0,
				description:
					"Frames per second. Native Astra: override automatic sampling up to source FPS (e.g. 60 or 120). Gemini static: up to 24 (default 1).",
			}),
		),
		resolution: Type.Optional(
			Type.Enum(["low", "high"], {
				type: "string",
				description:
					"Per-frame detail on Gemini 3/4: 'low' (default, 70 tok/frame) for general scenes; 'high' (280 tok/frame) for dense text, code, or small UI elements.",
			}),
		),
		layers: Type.Optional(
			Type.Array(Type.Enum(["frames", "audio", "transcript"], { type: "string" }), {
				description:
					"Gemini 4 / supported 3.5+ only. Defaults to ['frames', 'audio']; use ['frames'] for silent UI or ['transcript'] for cheap scans of long recordings.",
			}),
		),
		processing: Type.Optional(
			Type.Enum(["static", "agentic"], {
				type: "string",
				description:
					"Only Gemini supports start, end, layers and processing. Use 'static' (default, one pass, fastest for short clips) or 'agentic' (navigate long recordings over 5 min or target specific moments). Do not combine 'agentic' with start, end, fps or layers.",
			}),
		),
		thinking: Type.Optional(
			Type.Enum(["low", "medium", "high", "xhigh"], {
				type: "string",
				description:
					"Reasoning level for delegated video analysis (default 'medium'). Use 'low' for fast checks, 'high'/'xhigh' for deep inspection.",
			}),
		),
		model: Type.Optional(
			Type.String({
				description:
					"Optional video model override for delegated analysis: bare ID (e.g. 'gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-carbon') or exact 'provider/id'. Passing model on a native-video session runs an isolated delegated sub-call.",
			}),
		),
	},
	{ additionalProperties: false },
);
export type WatchVideoParams = Static<typeof parameters>;

export const metadataParameters = Type.Object(
	{ video_id: Type.String() },
	{ additionalProperties: false },
);
const dimension = Type.Integer({ minimum: 1 });
export const readParameters = Type.Object(
	{
		video_id: Type.String(),
		start_seconds: Type.Number({ minimum: 0 }),
		end_seconds: Type.Number({ exclusiveMinimum: 0 }),
		modalities: Type.Array(StringEnum(["frames", "audio"]), { minItems: 1 }),
		frames: Type.Optional(
			Type.Object(
				{
					fps: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
					size: Type.Optional(
						Type.Object({ width: dimension, height: dimension }, { additionalProperties: false }),
					),
					crop: Type.Optional(
						Type.Object(
							{
								x: Type.Integer({ minimum: 0 }),
								y: Type.Integer({ minimum: 0 }),
								width: dimension,
								height: dimension,
							},
							{ additionalProperties: false },
						),
					),
				},
				{ additionalProperties: false },
			),
		),
		compression: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
	},
	{ additionalProperties: false },
);
