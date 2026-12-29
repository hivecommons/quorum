import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { failure, type ToolResult } from "./errors.js";
import type { Logger } from "./log.js";
import { silentLogger } from "./log.js";
import type { Metrics } from "./metrics.js";
import type { Quorum } from "./service.js";
import { VERSION } from "./version.js";

/**
 * The MCP surface: the contract tools with JSON Schemas. Arguments are validated by the
 * service, not the SDK, so a bad argument still yields the contract error shape. Each result is
 * returned both as `structuredContent` and as JSON text; `isError` is set when `ok` is false.
 */

const meetingId = { type: "string", description: "The meeting_id meeting.join returned" };

export const TOOLS = [
  {
    name: "meeting.join",
    description:
      "Join a meeting. Google Meet, Teams and Zoom are inferred from url; Discord takes " +
      '{platform:"discord", guild_id, channel_id}. Returns {meeting_id, platform, state}.',
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Meeting link (Meet, Teams, Zoom)" },
        display_name: { type: "string", description: "Name the bot shows in the meeting" },
        platform: { type: "string", enum: ["google_meet", "teams", "zoom", "discord"] },
        guild_id: { type: "string", description: "Discord server id" },
        channel_id: { type: "string", description: "Discord voice channel id" },
        voice: { type: "boolean", description: "Start the bot with voice so say works" },
        voice_id: {
          type: "string",
          description: "TTS voice for say (Discord: a Kokoro voice such as af_heart)",
        },
      },
    },
  },
  {
    name: "meeting.leave",
    description: "Leave a meeting. Returns {state}.",
    inputSchema: {
      type: "object",
      properties: { meeting_id: meetingId },
      required: ["meeting_id"],
    },
  },
  {
    name: "meeting.schedule",
    description:
      "Schedule a join: the same arguments as meeting.join plus at, an ISO-8601 time with an " +
      "explicit UTC offset (2027-01-05T16:00:00Z). At that time quorum runs meeting.join and the " +
      "meeting's state events carry schedule_id; a join that fails then raises a failed state " +
      "event keyed by the schedule id. Returns {schedule_id, at_ms}. Schedules are held in memory " +
      "and lost on restart; the caller re-arms what it still needs.",
    inputSchema: {
      type: "object",
      properties: {
        at: {
          type: "string",
          description:
            "Start time, ISO-8601 with an explicit UTC offset, in the future " +
            "(e.g. 2027-01-05T16:00:00Z or 2027-01-05T11:00:00-05:00)",
        },
        url: { type: "string", description: "Meeting link (Meet, Teams, Zoom)" },
        display_name: { type: "string", description: "Name the bot shows in the meeting" },
        platform: { type: "string", enum: ["google_meet", "teams", "zoom", "discord"] },
        guild_id: { type: "string", description: "Discord server id" },
        channel_id: { type: "string", description: "Discord voice channel id" },
        voice: { type: "boolean", description: "Start the bot with voice so say works" },
        voice_id: {
          type: "string",
          description: "TTS voice for say (Discord: a Kokoro voice such as af_heart)",
        },
      },
      required: ["at"],
    },
  },
  {
    name: "schedule.list",
    description:
      "The scheduled joins still pending, earliest first. Returns " +
      "{schedules:[{schedule_id, at_ms, args}]}, where args is the stored meeting.join arguments.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "schedule.cancel",
    description:
      "Cancel a scheduled join before it fires. Pass the schedule_id meeting.schedule returned. " +
      "Returns {cancelled:true}; not_found for an unknown, fired or already-cancelled schedule.",
    inputSchema: {
      type: "object",
      properties: {
        schedule_id: { type: "string", description: "The schedule_id meeting.schedule returned" },
      },
      required: ["schedule_id"],
    },
  },
  {
    name: "meeting.status",
    description: "Current state and participants. Returns {state, participants:[{id,name}]}.",
    inputSchema: {
      type: "object",
      properties: { meeting_id: meetingId },
      required: ["meeting_id"],
    },
  },
  {
    name: "meeting.list",
    description:
      "The meetings quorum holds that have not ended, oldest first. Returns " +
      "{meetings:[{meeting_id, platform, state, schedule_id?}]}. The pull counterpart of the " +
      "unfiltered /events stream's opening states, so a consumer that lost the stream or " +
      "restarted can find its meetings again without one.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "transcript.read",
    description:
      "Final transcript segments with seq greater than after_seq. Returns {segments, next_seq, " +
      "truncated?}; pass next_seq back as after_seq to continue. truncated:true when buffer " +
      "eviction dropped final segments after after_seq, so the caller knows it missed history.",
    inputSchema: {
      type: "object",
      properties: { meeting_id: meetingId, after_seq: { type: "integer", minimum: 0 } },
      required: ["meeting_id"],
    },
  },
  {
    name: "chat.read",
    description:
      "Chat lines with seq greater than after_seq, the lines people typed in the meeting chat " +
      "(the chat events of the /events stream). Returns {lines, next_seq, truncated?}; pass " +
      "next_seq back as after_seq to continue, and truncated:true says the bounded replay ring " +
      "dropped chat lines after after_seq. Chat lines share the transcript's one seq counter per " +
      "meeting.",
    inputSchema: {
      type: "object",
      properties: { meeting_id: meetingId, after_seq: { type: "integer", minimum: 0 } },
      required: ["meeting_id"],
    },
  },
  {
    name: "chat.post",
    description:
      "Post a line in the meeting chat. Returns {posted_at, delivery}. With confirm:true it waits " +
      "for the platform to report the line in the meeting: delivery is confirmed, or unconfirmed " +
      "when no verdict came in time; a send the platform reports as failed is platform_unavailable.",
    inputSchema: {
      type: "object",
      properties: { meeting_id: meetingId, text: { type: "string" }, confirm: { type: "boolean" } },
      required: ["meeting_id", "text"],
    },
  },
  {
    name: "chat.edit",
    description:
      "Edit a line chat.post posted. Pass the message_id chat.post returned. Returns {edited:true}. " +
      "A platform that cannot edit a posted line (Vexa, the companion) answers platform_unavailable; " +
      "the caller keeps its original line.",
    inputSchema: {
      type: "object",
      properties: {
        meeting_id: meetingId,
        message_id: { type: "string", description: "The message_id chat.post returned" },
        text: { type: "string" },
      },
      required: ["meeting_id", "message_id", "text"],
    },
  },
  {
    name: "say",
    description:
      "Speak text aloud in the meeting. Lines of one meeting play one after another, never over " +
      "each other. Returns {queued:true, duration_ms?, first_audio_ms?, synth_ms?, cached?}: " +
      "duration_ms is the clip's real length when the platform reports it, first_audio_ms the " +
      "time from the request to the first audio. A line the platform could not speak (for " +
      "example a muted microphone) is platform_unavailable naming the reason. Default the call " +
      "waits until the line has been spoken; with confirm:false it returns as soon as the line " +
      "is queued for playback, so a caller streaming a reply sentence by sentence can send the " +
      "next line while this one is still speaking - order is kept, and meeting.leave still " +
      "drains every queued line.",
    inputSchema: {
      type: "object",
      properties: { meeting_id: meetingId, text: { type: "string" }, confirm: { type: "boolean" } },
      required: ["meeting_id", "text"],
    },
  },
  {
    name: "say.tone",
    description:
      "Play the listening tone: a short, soft two-note chime that tells the room the bot heard " +
      "its name and is about to answer. Not speech. Returns {played}: true when the bot was " +
      "asked to play it, false when it was dropped on purpose (a line is being spoken, the bot " +
      "has no voice, or the platform has no tone). Never waits for the sound and never queues " +
      "behind speech.",
    inputSchema: {
      type: "object",
      properties: { meeting_id: meetingId },
      required: ["meeting_id"],
    },
  },
  {
    name: "say.cancel",
    description:
      "Barge-in: a person started talking, so stop speaking. Stops the line playing now and " +
      "drops lines queued behind it; each say it cut short returns cancelled:true. Returns " +
      "{cancelled}: how many lines were stopped or dropped, 0 when nothing was being said or " +
      "the platform cannot stop its speech. Call it from the turn detector when a new speaker " +
      "starts.",
    inputSchema: {
      type: "object",
      properties: { meeting_id: meetingId },
      required: ["meeting_id"],
    },
  },
  {
    name: "say.prewarm",
    description:
      "Get fixed lines (an introduction, acknowledgements, a goodbye) ready so a later say of " +
      "the same text starts at once. Returns {queued}: the pieces sent for synthesis in the " +
      "background; 0 when they are ready already or the platform prepares its own speech.",
    inputSchema: {
      type: "object",
      properties: { meeting_id: meetingId, texts: { type: "array", items: { type: "string" } } },
      required: ["meeting_id", "texts"],
    },
  },
  {
    name: "meeting.delete",
    description: "Erase the meeting's transcript upstream and in quorum. Returns {deleted:true}.",
    inputSchema: {
      type: "object",
      properties: { meeting_id: meetingId },
      required: ["meeting_id"],
    },
  },
] as const;

export type ToolName = (typeof TOOLS)[number]["name"];

export function callTool(q: Quorum, name: string, args: unknown): Promise<ToolResult> {
  switch (name) {
    case "meeting.join":
      return q.join(args);
    case "meeting.leave":
      return q.leave(args);
    case "meeting.schedule":
      return q.schedule(args);
    case "schedule.list":
      return q.scheduleList();
    case "schedule.cancel":
      return q.scheduleCancel(args);
    case "meeting.status":
      return q.status(args);
    case "meeting.list":
      return q.meetingList();
    case "transcript.read":
      return q.readTranscript(args);
    case "chat.read":
      return q.chatRead(args);
    case "chat.post":
      return q.chatPost(args);
    case "chat.edit":
      return q.chatEdit(args);
    case "say":
      return q.say(args);
    case "say.tone":
      return q.sayTone(args);
    case "say.cancel":
      return q.sayCancel(args);
    case "say.prewarm":
      return q.sayPrewarm(args);
    case "meeting.delete":
      return q.delete(args);
    default:
      return Promise.resolve(failure("invalid_argument", `unknown tool ${name}`));
  }
}

const TOOL_NAMES: ReadonlySet<string> = new Set(TOOLS.map((t) => t.name));

/** The tool name as a bounded label value: a contract tool, or "unknown" for anything else. */
export function boundedToolName(name: string): string {
  return TOOL_NAMES.has(name) ? name : "unknown";
}

/** A meeting id as quorum mints it (`m_` + base64url, src/meeting.ts). */
const MEETING_ID_SHAPE = /^m_[A-Za-z0-9_-]{1,64}$/;

/**
 * The meeting a tool call is about, for the `tool call` log line only. Every tool but
 * meeting.join names its meeting with a meeting_id argument; meeting.join is logged with the id
 * it returns. The id is quorum-generated, so it is safe as a log field (it stays out of the
 * metric label sets, which src/metrics.ts keeps bounded), but the argument value itself comes
 * from the client, so only a well-shaped id is logged and nothing else from the arguments ever
 * reaches the log.
 */
export function meetingIdForLog(
  name: string,
  args: unknown,
  result: ToolResult,
): string | undefined {
  const v =
    name === "meeting.join"
      ? (result as { meeting_id?: unknown }).meeting_id
      : (args as Record<string, unknown> | null | undefined)?.meeting_id;
  return typeof v === "string" && MEETING_ID_SHAPE.test(v) ? v : undefined;
}

/**
 * One log line per tool call: tool, outcome, error code, duration and, when the call names one,
 * the meeting it is about, so a failure can be attributed to a meeting with several live. The
 * tool name comes from the client, so anything outside the contract list is logged as "unknown"
 * to keep the value set bounded. Arguments and results are otherwise never logged, except
 * say.tone's boolean `played`: a chime that did not play still answers ok.
 */
export function logToolCall(
  log: Logger,
  name: string,
  result: ToolResult,
  durationMs: number,
  meetingId?: string,
): void {
  const fields = {
    tool: boundedToolName(name),
    ok: result.ok,
    ...(meetingId === undefined ? {} : { meeting_id: meetingId }),
    ...(result.ok ? {} : { error_code: result.error.code }),
    ...(name === "say.tone" && result.ok
      ? { played: (result as { played?: unknown }).played === true }
      : {}),
    duration_ms: Math.round(durationMs),
  };
  if (result.ok) {
    log.info("tool call", fields);
  } else {
    log.warn("tool call failed", fields);
  }
}

export function createMcpServer(q: Quorum, log: Logger = silentLogger, metrics?: Metrics): Server {
  const server = new Server({ name: "quorum", version: VERSION }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: TOOLS.map((t) => ({ ...t })) }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const started = performance.now();
    const result = await callTool(q, req.params.name, req.params.arguments);
    const durationMs = performance.now() - started;
    logToolCall(
      log,
      req.params.name,
      result,
      durationMs,
      meetingIdForLog(req.params.name, req.params.arguments, result),
    );
    metrics?.toolCall(boundedToolName(req.params.name), result.ok ? "ok" : "error", durationMs);
    return {
      content: [{ type: "text", text: JSON.stringify(result) }],
      structuredContent: result as unknown as Record<string, unknown>,
      isError: !result.ok,
    };
  });
  return server;
}
