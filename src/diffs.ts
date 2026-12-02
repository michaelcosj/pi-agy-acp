// agy's file edits as one display-only card per turn. agy sends each edit as
// an ACP `diff` item with the whole old and new file text. Like Pi's own edit
// tool, the diff is display only: it is a custom entry, which no model sees.
import path from "node:path";
import { generateDiffString } from "@earendil-works/pi-coding-agent";
import type { ToolCallFields } from "./acp/types.ts";

export const DIFF_ENTRY = "agy-diff";
/** Diff lines kept for each file in the session file. */
const MAX_STORED_LINES = 400;
/** Larger files are not diffed (the counts would cost too much). */
const MAX_TEXT = 2 * 1024 * 1024;

export interface FileDiff {
  path: string;
  /** Pi's display diff: " 1 ctx", "-2 old", "+2 new". Capped. */
  diff: string;
  added: number;
  removed: number;
  /** Diff lines left out of `diff`. */
  more: number;
  created?: boolean;
}

export interface DiffCard {
  files: FileDiff[];
}

/** Collects the edits of one turn: per file, the first old text and the last new text. */
export class DiffSet {
  private readonly files = new Map<string, { oldText: string | undefined; newText: string }>();

  add(tool: ToolCallFields) {
    if (tool.status === "failed") return;
    for (const c of tool.content ?? []) {
      if (c?.type !== "diff" || typeof c.path !== "string" || typeof c.newText !== "string") continue;
      const prev = this.files.get(c.path);
      const oldText = typeof c.oldText === "string" ? c.oldText : undefined;
      this.files.set(c.path, { oldText: prev ? prev.oldText : oldText, newText: c.newText });
    }
  }

  get size() {
    return this.files.size;
  }

  /** The card data, or undefined when nothing changed. Paths are relative to `cwd` when inside it. */
  card(cwd?: string): DiffCard | undefined {
    const files: FileDiff[] = [];
    for (const [p, f] of this.files) {
      const d = fileDiff(displayPath(p, cwd), f.oldText, f.newText);
      if (d) files.push(d);
    }
    return files.length ? { files } : undefined;
  }
}

export function displayPath(p: string, cwd?: string): string {
  if (!cwd) return p;
  const rel = path.relative(cwd, p);
  return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : p;
}

export function fileDiff(p: string, oldText: string | undefined, newText: string): FileDiff | undefined {
  if (oldText === newText) return undefined;
  if ((oldText?.length ?? 0) > MAX_TEXT || newText.length > MAX_TEXT) return { path: p, diff: "", added: 0, removed: 0, more: 0, created: oldText === undefined };
  const { diff } = generateDiffString(oldText ?? "", newText);
  const lines = diff ? diff.split("\n") : [];
  let added = 0;
  let removed = 0;
  for (const l of lines) {
    if (l.startsWith("+")) added++;
    else if (l.startsWith("-")) removed++;
  }
  const kept = lines.slice(0, MAX_STORED_LINES);
  return { path: p, diff: kept.join("\n"), added, removed, more: lines.length - kept.length, ...(oldText === undefined ? { created: true } : {}) };
}

/** "+3 −1" counts for a tool line. */
export function counts(added: number, removed: number): string {
  return `+${added} −${removed}`;
}
