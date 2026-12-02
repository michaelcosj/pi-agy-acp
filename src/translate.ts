// ACP session/update → Pi assistant message events.
import type { AssistantMessage, AssistantMessageEventStream, TextContent, ThinkingContent } from "@earendil-works/pi-ai";
import type { SessionUpdate, ToolCallFields } from "./acp/types.ts";
import { isPiTool } from "./agy-config.ts";
import { counts, DiffSet, fileDiff } from "./diffs.ts";

type Block = TextContent | ThinkingContent;

export interface TurnSink {
  /** Called when a tool starts or ends, for a status line. */
  onToolStatus?: (running: string[]) => void;
  /** Called when the agent sets a session title. */
  onTitle?: (title: string) => void;
  onCommands?: (commands: { name: string; description?: string }[]) => void;
  onMode?: (modeId: string) => void;
}

/** A line that trim() keeps, so Pi shows a blank line before the next thinking block. */
export const GAP = "\n\u200b";

const TOOL_ICON: Record<string, string> = { completed: "✓", failed: "✗" };

/** A command's exit code, from agy's rawOutput. */
function exitCode(tool: ToolCallFields): number | undefined {
  const code = (tool.rawOutput as any)?.exit_code ?? (tool.rawOutput as any)?.exitCode;
  return typeof code === "number" ? code : undefined;
}

/** "+3 −1" for an edit, from its ACP diff items. */
function editCounts(tool: ToolCallFields): string | undefined {
  let added = 0;
  let removed = 0;
  let any = false;
  for (const c of tool.content ?? []) {
    if (c?.type !== "diff" || typeof c.newText !== "string") continue;
    const d = fileDiff(c.path ?? "", typeof c.oldText === "string" ? c.oldText : undefined, c.newText);
    if (!d) continue;
    any = true;
    added += d.added;
    removed += d.removed;
  }
  return any ? counts(added, removed) : undefined;
}

export function toolLine(tool: ToolCallFields): string {
  const title = (tool.title ?? tool.kind ?? "tool").replace(/\s+/g, " ").trim();
  const code = exitCode(tool);
  const failed = tool.status === "failed" || (code !== undefined && code !== 0);
  const icon = failed && tool.status === "completed" ? "✗" : (TOOL_ICON[tool.status ?? ""] ?? "…");
  const short = title.length > 160 ? `${title.slice(0, 157)}…` : title;
  const extra = [tool.status === "completed" ? editCounts(tool) : undefined, code ? `exit ${code}` : undefined].filter(Boolean).join(" · ");
  return `▸ ${short} ${icon}${extra ? ` ${extra}` : ""}`;
}

function planText(entries: { content: string; status?: string }[]): string {
  const mark = (s?: string) => (s === "completed" ? "[x]" : s === "in_progress" ? "[~]" : "[ ]");
  return entries.map((e) => `- ${mark(e.status)} ${e.content}`).join("\n");
}

/**
 * Builds one Pi assistant message from agy updates. Text and thoughts stream
 * as they arrive. Tool calls become one text line when they end, because a
 * Pi `toolCall` block would make Pi run the tool itself.
 */
export class Translator {
  private current: { kind: "text" | "thinking"; index: number } | undefined;
  private readonly tools = new Map<string, ToolCallFields>();
  /** agy's file edits in this turn, for the diff card. */
  readonly diffs = new DiffSet();
  private readonly reported = new Set<string>();
  /** The current text block ends with a tool line (prose after it needs a blank line). */
  private afterTool = false;
  private plan: { content: string; status?: string }[] | undefined;
  private planShown = "";

  constructor(
    private readonly output: AssistantMessage,
    private readonly stream: AssistantMessageEventStream | undefined,
    private readonly sink: TurnSink = {},
  ) {}

  /** All text so far (used for wakes and /compact). */
  get text(): string {
    return this.output.content
      .filter((b): b is TextContent => b.type === "text")
      .map((b) => b.text.split(GAP).join(""))
      .join("");
  }

  update(u: SessionUpdate) {
    switch (u.sessionUpdate) {
      case "agent_message_chunk": {
        const c = (u as any).content;
        if (c?.type === "text" && c.text) this.prose(c.text);
        else if (c?.type === "image") this.prose("[image]\n");
        break;
      }
      case "agent_thought_chunk": {
        const c = (u as any).content;
        if (c?.type === "text" && c.text) this.append("thinking", c.text);
        break;
      }
      case "tool_call":
      case "tool_call_update": {
        const f = u as ToolCallFields & { sessionUpdate: string };
        const prev = this.tools.get(f.toolCallId) ?? { toolCallId: f.toolCallId };
        const merged: ToolCallFields = { ...prev };
        for (const [k, v] of Object.entries(f)) if (v !== undefined && v !== null && k !== "sessionUpdate") (merged as any)[k] = v;
        this.tools.set(f.toolCallId, merged);
        // A Pi tool: Pi shows the call and its result itself.
        if (isPiTool(merged)) {
          this.reported.add(merged.toolCallId);
          this.sink.onToolStatus?.(this.running());
          break;
        }
        if ((merged.status === "completed" || merged.status === "failed") && !this.reported.has(merged.toolCallId)) {
          this.reported.add(merged.toolCallId);
          this.diffs.add(merged);
          this.line(toolLine(merged));
        }
        this.sink.onToolStatus?.(this.running());
        break;
      }
      case "plan": {
        this.plan = (u as any).entries ?? [];
        break;
      }
      case "available_commands_update":
        this.sink.onCommands?.((u as any).availableCommands ?? []);
        break;
      case "current_mode_update":
        this.sink.onMode?.((u as any).currentModeId);
        break;
      case "session_info_update": {
        const t = (u as any).title;
        if (typeof t === "string" && t.trim()) this.sink.onTitle?.(t.trim());
        break;
      }
    }
  }

  running(): string[] {
    return [...this.tools.values()]
      .filter((t) => t.status !== "completed" && t.status !== "failed" && !isPiTool(t))
      .map((t) => t.title ?? t.kind ?? "tool");
  }

  /** Ends open blocks, reports tools that never ended, shows the last plan. */
  finish(cancelled = false) {
    for (const t of this.tools.values()) {
      if (this.reported.has(t.toolCallId)) continue;
      this.reported.add(t.toolCallId);
      this.line(toolLine({ ...t, status: cancelled ? "failed" : t.status }));
    }
    if (this.plan?.length) {
      const text = planText(this.plan);
      if (text !== this.planShown) {
        this.planShown = text;
        this.line(`\nPlan:\n${text}`);
      }
    }
    this.close();
    this.sink.onToolStatus?.([]);
  }

  /** The current text block's text, or undefined after thinking or at the start. */
  private lastText(): string | undefined {
    return this.current?.kind === "text" ? (this.output.content[this.current.index] as TextContent).text : undefined;
  }

  /** Newlines that end `last` with a blank line (Markdown paragraph break). */
  private static breakAfter(last: string | undefined): string {
    if (!last?.trim()) return "";
    return last.endsWith("\n\n") ? "" : last.endsWith("\n") ? "\n" : "\n\n";
  }

  /** agy's reply text. A blank line separates it from tool lines before it. */
  private prose(text: string) {
    if (this.afterTool) {
      this.afterTool = false;
      text = Translator.breakAfter(this.lastText()) + text.replace(/^\n+/, "");
    }
    this.append("text", text);
  }

  /** A tool or plan line. Tool lines stay together; a blank line separates them from prose before. */
  private line(text: string) {
    const last = this.lastText();
    const prefix = this.afterTool ? (last === undefined || last.endsWith("\n") ? "" : "\n") : Translator.breakAfter(last);
    this.append("text", `${prefix}${text}\n`);
    this.afterTool = true;
  }

  private append(kind: "text" | "thinking", delta: string) {
    if (this.current?.kind !== kind) {
      // Pi puts a blank line after thinking but not before it, and it trims
      // text, so a plain newline does not show. End the text with an invisible line.
      if (kind === "thinking" && this.current?.kind === "text") {
        const last = (this.output.content[this.current.index] as TextContent).text;
        if (last.trim()) this.append("text", last.endsWith("\n") ? GAP.slice(1) : GAP);
      }
      this.close();
      this.afterTool = false;
      const block: Block = kind === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "" };
      this.output.content.push(block);
      const index = this.output.content.length - 1;
      this.current = { kind, index };
      this.stream?.push({ type: kind === "text" ? "text_start" : "thinking_start", contentIndex: index, partial: this.output });
    }
    const index = this.current.index;
    const block = this.output.content[index] as Block;
    if (block.type === "text") {
      block.text += delta;
      this.stream?.push({ type: "text_delta", contentIndex: index, delta, partial: this.output });
    } else {
      block.thinking += delta;
      this.stream?.push({ type: "thinking_delta", contentIndex: index, delta, partial: this.output });
    }
  }

  private close() {
    if (!this.current) return;
    const { index } = this.current;
    const block = this.output.content[index] as Block;
    if (block.type === "text") this.stream?.push({ type: "text_end", contentIndex: index, content: block.text, partial: this.output });
    else this.stream?.push({ type: "thinking_end", contentIndex: index, content: block.thinking, partial: this.output });
    this.current = undefined;
  }
}

/** ACP stop reason → Pi stop reason. */
export function stopReason(reason: string | undefined): AssistantMessage["stopReason"] {
  switch (reason) {
    case "end_turn":
    case "max_turn_requests":
      return "stop";
    case "max_tokens":
      return "length";
    case "cancelled":
      return "aborted";
    case "refusal":
      return "error";
    default:
      return "stop";
  }
}

/** Reads token counts from agy's prompt result, whatever the field names. */
export function usageFrom(raw: Record<string, unknown> | undefined): AssistantMessage["usage"] | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const n = (...keys: string[]) => {
    for (const k of keys) {
      const v = raw[k];
      if (typeof v === "number" && Number.isFinite(v)) return v;
    }
    return 0;
  };
  const input = n("inputTokens", "input_tokens", "promptTokens", "prompt_tokens");
  const output = n("outputTokens", "output_tokens", "completionTokens", "candidatesTokens");
  const cacheRead = n("cachedReadTokens", "cacheReadTokens", "cachedTokens", "cache_read_input_tokens");
  const cacheWrite = n("cachedWriteTokens", "cacheWriteTokens", "cache_creation_input_tokens");
  const reasoning = n("thoughtTokens", "reasoningTokens", "thoughtsTokens");
  const total = n("totalTokens", "total_tokens") || input + output + cacheRead + cacheWrite;
  if (!total) return undefined;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    ...(reasoning ? { reasoning } : {}),
    totalTokens: total,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}
