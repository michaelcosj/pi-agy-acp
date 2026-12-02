// Display-only cards in Pi's transcript: agy's file edits per turn, and agy's
// own subagents. Both are custom entries (pi.appendEntry), which no model sees.
// Ctrl+O (Pi's tool expand) expands them all. In fullscreen mode, a click
// expands one card; that choice lives here, by card key, because Pi builds the
// card again on each expand toggle and on invalidate.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { renderDiff } from "@earendil-works/pi-coding-agent";
import { Box, type Component, MouseRegion, Text, truncateToWidth } from "@earendil-works/pi-tui";
import { counts, DIFF_ENTRY, type DiffCard } from "./diffs.ts";
import { readTranscript, type Subagent, type TranscriptStep, transcriptLines } from "./subagents.ts";

export const SUBAGENT_ENTRY = "agy-subagent";
export const SUBAGENT_WIDGET = "agy-subagents";

/** Diff lines per file when expanded. */
const DIFF_LINES = 60;
/** Subagent transcript lines when expanded. */
const STEP_LINES = 30;

type Theme = { fg(c: string, t: string): string; bg(c: string, t: string): string; bold(t: string): string };

/** Cards that you opened or closed with a click: key → open. */
const clicked = new Map<string, boolean>();

/** Pi's Ctrl+O state at the last render. */
let lastExpanded: boolean | undefined;

/** Expanded: your click on this card, else Pi's Ctrl+O state. Ctrl+O resets the clicks, as for Pi's tool rows. */
export function isOpen(key: string, expanded: boolean): boolean {
  if (lastExpanded !== undefined && expanded !== lastExpanded) clicked.clear();
  lastExpanded = expanded;
  return clicked.get(key) ?? expanded;
}

/** A card that a left click opens and closes. */
function clickable(key: string, expanded: boolean, child: Component, onToggle: () => void): Component {
  return new MouseRegion(child, (e) => {
    if (e.type !== "click" || e.button !== "left") return undefined;
    clicked.set(key, !isOpen(key, expanded));
    onToggle();
    return { handled: true };
  });
}

/** The newest card component for each live card key (subagent id), to rebuild on a change. */
const live = new Map<string, CardHost>();

/** Builds the card again after a click or a subagent change. */
class CardHost implements Component {
  private inner: Component;
  constructor(private readonly build: (host: CardHost) => Component) {
    this.inner = build(this);
  }
  rebuild() {
    this.inner = this.build(this);
  }
  render(width: number) {
    return this.inner.render(width);
  }
  handleMouse(e: any) {
    return (this.inner as any).handleMouse?.(e);
  }
  invalidate() {
    this.inner.invalidate();
  }
}

// ---- diff card ----

export function diffSummary(card: DiffCard): string {
  const a = card.files.reduce((n, f) => n + f.added, 0);
  const r = card.files.reduce((n, f) => n + f.removed, 0);
  return `agy changed ${card.files.length} file${card.files.length === 1 ? "" : "s"} ${counts(a, r)}`;
}

/** The card's text lines (no colors), for tests and the collapsed view. */
export function diffLines(card: DiffCard, open: boolean): string[] {
  const out = [diffSummary(card)];
  for (const f of card.files) {
    out.push(`  ${f.path} ${f.created ? "(new) " : ""}${counts(f.added, f.removed)}`);
    if (!open) continue;
    if (!f.diff) {
      out.push("    (too large to show)");
      continue;
    }
    const lines = f.diff.split("\n");
    const shown = lines.slice(0, DIFF_LINES);
    out.push(...shown.map((l) => `    ${l}`));
    const more = lines.length - shown.length + f.more;
    if (more > 0) out.push(`    … ${more} more lines`);
  }
  return out;
}

function renderDiffCard(card: DiffCard, key: string, expanded: boolean, theme: Theme, hint: string): Component {
  return new CardHost((host) => {
    const open = isOpen(key, expanded);
    const box = new Box(1, 0, (t) => theme.bg("toolSuccessBg", t));
    box.addChild(new Text(`${theme.fg("toolTitle", theme.bold(diffSummary(card)))}${open ? "" : theme.fg("muted", `  ${hint}`)}`, 0, 0));
    for (const f of card.files) {
      box.addChild(
        new Text(
          `${theme.fg("accent", f.path)} ${f.created ? theme.fg("muted", "(new) ") : ""}${theme.fg("toolDiffAdded", `+${f.added}`)} ${theme.fg("toolDiffRemoved", `−${f.removed}`)}`,
          1,
          0,
        ),
      );
      if (!open) continue;
      if (!f.diff) {
        box.addChild(new Text(theme.fg("muted", "(too large to show)"), 2, 0));
        continue;
      }
      const lines = f.diff.split("\n");
      const shown = lines.slice(0, DIFF_LINES);
      box.addChild(new Text(renderDiff(shown.join("\n")), 2, 0));
      const more = lines.length - shown.length + f.more;
      if (more > 0) box.addChild(new Text(theme.fg("muted", `… ${more} more lines`), 2, 0));
    }
    return clickable(key, expanded, box, () => host.rebuild());
  });
}

// ---- subagent card ----

export interface SubagentCardData {
  /** agy's subagent (conversation) id */
  id: string;
  /** role, for when agy's records are gone */
  role?: string;
}

function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ""}`;
}

/** The last thing the subagent did, in one line. */
export function lastStep(steps: TranscriptStep[]): string | undefined {
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i];
    if (s.tools?.length) return `▸ ${s.tools.join(", ")}`;
    if (s.text?.trim() && s.type !== "USER_INPUT" && s.type !== "SYSTEM_MESSAGE") return s.text.trim().split("\n")[0];
  }
  return undefined;
}

export function subagentHead(s: Subagent | undefined, data: SubagentCardData, now = Date.now()): string {
  const role = s?.role ?? data.role ?? "subagent";
  if (!s) return `agy subagent ${role} · no longer listed`;
  const time = s.status === "working" ? ago(now - s.startedAt) : ago(Math.max(0, s.updatedAt - s.startedAt));
  return `agy subagent ${role} · ${s.status} · ${time}`;
}

/** The card's text lines (no colors), for tests. */
export function subagentLines(s: Subagent | undefined, data: SubagentCardData, steps: TranscriptStep[], open: boolean, now = Date.now()): string[] {
  const out = [subagentHead(s, data, now)];
  if (!open) {
    const last = s?.status === "working" ? lastStep(steps) : s?.lastReply?.split("\n")[0];
    if (last) out.push(`  ${last}`);
    return out;
  }
  const body = transcriptLines(steps).flatMap((l) => l.split("\n"));
  const shown = body.slice(-STEP_LINES);
  if (body.length > shown.length) out.push(`  … ${body.length - shown.length} earlier lines (/agy-subagents shows all)`);
  out.push(...shown.map((l) => `  ${l}`));
  if (s?.lastReply) out.push("", "  last reply:", ...s.lastReply.split("\n").map((l) => `  ${l}`));
  if (!body.length && !s?.lastReply) out.push("  (no steps yet)");
  return out;
}

/** Builds the subagent cards again with agy's current state. The caller requests a render. */
export function refreshSubagentCards() {
  for (const host of live.values()) host.rebuild();
}

function renderSubagentCard(
  data: SubagentCardData,
  key: string,
  expanded: boolean,
  theme: Theme,
  hint: string,
  find: (id: string) => Subagent | undefined,
): Component {
  const card = new CardHost((host) => {
    const open = isOpen(key, expanded);
    const s = find(data.id);
    const steps = readTranscript(data.id);
    const [head, ...rest] = subagentLines(s, data, steps, open);
    const bg = s?.status === "working" ? "toolPendingBg" : s?.status === "killed" ? "toolErrorBg" : "toolSuccessBg";
    const box = new Box(1, 0, (t) => theme.bg(bg, t));
    box.addChild(new Text(`${theme.fg("toolTitle", theme.bold(head))}${open ? "" : theme.fg("muted", `  ${hint}`)}`, 0, 0));
    if (rest.length) box.addChild(new Text(rest.map((l) => theme.fg(open ? "toolOutput" : "muted", l)).join("\n"), 0, 0));
    return clickable(key, expanded, box, () => host.rebuild());
  });
  live.set(key, card);
  return card;
}

/** The widget above the editor: subagents that work now. */
export function widgetLines(list: Subagent[], now = Date.now()): string[] | undefined {
  const working = list.filter((s) => s.status === "working");
  if (!working.length) return undefined;
  const row = working.map((s) => `${s.role} (${ago(now - s.startedAt)})`).join(" · ");
  return [`agy subagents working: ${row}`];
}

export function registerCards(pi: ExtensionAPI, find: (id: string) => Subagent | undefined) {
  pi.registerEntryRenderer<DiffCard>(DIFF_ENTRY, (entry, { expanded, keyHint }, theme) => {
    if (!entry.data?.files?.length) return undefined;
    return renderDiffCard(entry.data, entry.id, expanded, theme as any, keyHint("app.tools.expand", "or click to expand"));
  });
  pi.registerEntryRenderer<SubagentCardData>(SUBAGENT_ENTRY, (entry, { expanded, keyHint }, theme) => {
    if (typeof entry.data?.id !== "string") return undefined;
    return renderSubagentCard(entry.data, entry.data.id, expanded, theme as any, keyHint("app.tools.expand", "or click to expand"), find);
  });
}

/**
 * The widget above the editor while subagents work. Every 2 s it updates its
 * time and the subagent cards, and requests a render.
 */
export function widgetComponent(list: () => Subagent[], tui: { requestRender(): void }, theme: Theme): Component & { dispose(): void } {
  let cache: { width: number; text: string; lines: string[] } | undefined;
  const timer = setInterval(() => {
    refreshSubagentCards();
    tui.requestRender();
  }, 2000);
  timer.unref?.();
  return {
    render(width: number) {
      const text = widgetLines(list())?.[0] ?? "";
      if (cache?.width === width && cache.text === text) return cache.lines;
      const lines = text ? [truncateToWidth(` ${theme.fg("muted", text)}`, width)] : [];
      cache = { width, text, lines };
      return lines;
    },
    invalidate() {
      cache = undefined;
    },
    dispose() {
      clearInterval(timer);
    },
  };
}
