import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isHumanInput } from "./gate.ts";
import { log, LOG_PATH } from "./log.ts";
import { PROVIDER_ID } from "./models.ts";
import { createAntigravityProvider } from "./provider.ts";
import { agyPaths, updateAgyConfig } from "./agy-config.ts";
import { BANNED } from "./ban.ts";
import { type McpServerHandle, startMcpServer } from "./mcp.ts";
import { readUsage, usageLines } from "./usage.ts";
import { registerSubagentView } from "./subagent-view.ts";
import { addChildDir, type Binding, launchFromEnv, Runtime, SESSION_ENTRY, STEER_PREFIX } from "./runtime.ts";
import { configPath, DIRS_ENTRY, projectConfigPath } from "./dirs.ts";
import { nixRulesMissing, oldSandboxKeys, resolveCommand, sharedConfigPath } from "./sandbox.ts";
import { registerRenderers, STEER_MESSAGE } from "./render.ts";
import { DIFF_ENTRY } from "./diffs.ts";

export default function antigravityExtension(pi: ExtensionAPI): void {
  const runtime = new Runtime();
  runtime.pi = pi as any;
  pi.registerProvider(createAntigravityProvider(runtime));
  registerRenderers(pi);
  let mcp: McpServerHandle | undefined;

  // Google's suspension notice: stop all automatic turns and Pi tool calls.
  runtime.onBan = () => {
    if (mcp) mcp.banned = true;
    runtime.ctx?.ui.notify(BANNED, "error");
    runtime.ctx?.ui.setStatus("antigravity", "agy: DISABLED by Google (TOS_VIOLATION)");
  };

  const usingAntigravity = (ctx: ExtensionContext) => ctx.model?.provider === PROVIDER_ID;

  function restore(ctx: ExtensionContext) {
    runtime.ctx = ctx as any;
    try {
      runtime.projectTrusted = (ctx as any).isProjectTrusted?.() === true;
    } catch {
      runtime.projectTrusted = false;
    }
    runtime.gate.clear();
    let binding: Binding | undefined;
    let dirs: string[] = [];
    for (const e of ctx.sessionManager.getBranch()) {
      if (e.type === "custom" && e.customType === SESSION_ENTRY) binding = e.data as Binding;
      if (e.type === "custom" && e.customType === DIRS_ENTRY && Array.isArray((e.data as any)?.dirs)) dirs = (e.data as any).dirs;
    }
    runtime.dirs.session = dirs.filter((d) => typeof d === "string");
    if (binding?.sessionId !== runtime.binding?.sessionId) runtime.unbind();
    runtime.binding = binding ? { ...binding } : undefined;
  }

  // Remove pi-antigravity's earlier changes to agy's config.
  const paths = agyPaths();
  function ensureAgyConfig(ctx?: ExtensionContext) {
    try {
      const changed = updateAgyConfig(paths);
      if (changed.length) ctx?.ui.notify(`pi-antigravity updated agy config:\n${changed.join("\n")}`, "info");
    } catch (e) {
      ctx?.ui.notify(`pi-antigravity could not update agy config: ${(e as Error).message}`, "error");
    }
  }

  // A local child agent's folder (often its own worktree) joins agy's workspace.
  const offs: (() => void)[] = [];
  const offChildCwd = pi.events?.on?.("agent-bridge:child-cwd", (data: any) => {
    const ctx = runtime.ctx;
    if (ctx && addChildDir(runtime, data?.cwd, runtime.binding?.cwd ?? ctx.cwd)) log({ event: "child_dir" });
  });
  if (offChildCwd) offs.push(offChildCwd);

  // agy's own subagents: read-only rows in agent-bridge's list, and a viewer.
  offs.push(registerSubagentView(pi, runtime));

  // One-time notices about the sandbox setup.
  let sandboxNoticesShown = false;
  function sandboxNotices(ctx: ExtensionContext) {
    if (sandboxNoticesShown) return;
    sandboxNoticesShown = true;
    const files = [configPath(), ...(runtime.projectTrusted ? [projectConfigPath(ctx.cwd)] : [])];
    const old = files.flatMap((f) => oldSandboxKeys(f).map((k) => `${k} in ${f}`));
    if (old.length) {
      ctx.ui.notify(
        `pi-agy-acp no longer has its own bubblewrap sandbox; it uses agy's terminal sandbox. These settings do nothing now:\n${old.join("\n")}\nFor extra folders in agy's sandbox, add read_file(/path) or write_file(/path) to userSettings.globalPermissionGrants.allow in ${sharedConfigPath()}.`,
        "warning",
      );
    }
    if (runtime.sandbox === "on") {
      const missing = nixRulesMissing(resolveCommand(launchFromEnv().command));
      if (missing.length) {
        ctx.ui.notify(
          `agy is a Nix build. agy's sandbox does not mount /nix/store, so sandboxed commands fail ("connecting to sandbox server"). Add these to userSettings.globalPermissionGrants.allow in ${sharedConfigPath()}, then restart Pi:\n${missing.map((r) => `  "${r}"`).join(",\n")}`,
          "warning",
        );
      }
    }
  }

  pi.on("session_start", async (_e, ctx) => {
    restore(ctx);
    ensureAgyConfig(ctx);
    sandboxNotices(ctx);
    // Pi's tools for agy, over an in-process MCP server.
    if (process.env.PI_ANTIGRAVITY_PI_TOOLS !== "0" && process.env.PI_ANTIGRAVITY_AGENT_TOOL !== "0") {
      mcp = await startMcpServer().catch(() => undefined);
      const m = mcp;
      runtime.mcp = m;
      if (m) {
        m.banned = runtime.banned;
        runtime.mcpServers = () => [m.acpEntry()];
      }
    }
  });
  pi.on("session_tree", (_e, ctx) => restore(ctx));

  // Pi tool calls from agy (ids start with "agy_"): limits that agy must keep.
  pi.on("tool_call", (event) => {
    if (!event.toolCallId.startsWith("agy_")) return;
    if (runtime.banned) return { block: true, reason: BANNED };
    const input = (event.input ?? {}) as Record<string, unknown>;
    if (event.toolName === "agent" && input.action === "start") {
      const model = typeof input.model === "string" ? input.model : "";
      if (!model.includes("/")) return { block: true, reason: "start needs model as provider/model (a model that is not antigravity/*)" };
      if (model.startsWith(`${PROVIDER_ID}/`)) return { block: true, reason: "children may not run on antigravity/* models; use another provider" };
    }
  });
  // Also on reload: Pi then loads a new copy of this extension, and this copy's
  // pi and ctx are stale. A call on them throws and ends Pi. The new copy
  // resumes the agy session from the session entries.
  pi.on("session_shutdown", () => {
    runtime.stop();
    runtime.pi = undefined;
    runtime.ctx = undefined;
    runtime.onBan = undefined;
    for (const off of offs.splice(0)) off();
  });

  // ---- input: typed text refills the gate's budget; steers go to agy now ----
  pi.on("input", (event, ctx) => {
    runtime.ctx = ctx as any;
    if (!usingAntigravity(ctx)) return { action: "continue" };
    if (!isHumanInput(event, ctx.hasUI)) {
      log({ event: "input_ignored", source: event.source });
      return { action: "continue" };
    }
    // During an Antigravity turn, a steer goes to agy now (agy reads a
    // prompt sent mid-turn as a steer). Pi would hold it until the turn ends.
    if (event.streamingBehavior === "steer" && runtime.activePrompt && runtime.process) {
      const { sessionId } = runtime.activePrompt;
      const agy = runtime.process;
      const blocks: any[] = [{ type: "text", text: event.text }];
      for (const img of event.images ?? []) blocks.push({ type: "image", data: img.data, mimeType: img.mimeType });
      void agy.prompt(sessionId, blocks).catch((err) => ctx.ui.notify(`Steer failed: ${(err as Error).message}`, "error"));
      // Display only. triggerTurn false: during a turn, Pi adds it after the
      // turn ends; the default would steer it and start a model call.
      pi.sendMessage({ customType: STEER_MESSAGE, content: STEER_PREFIX + event.text, display: true }, { triggerTurn: false });
      log({ event: "steer" });
      return { action: "handled" };
    }
    runtime.gate.arm(event.text);
    return { action: "continue" };
  });

  // agy's file edits of the turn, as a display-only card below the reply.
  pi.on("turn_end", () => {
    const card = runtime.pendingDiff;
    runtime.pendingDiff = undefined;
    if (card) pi.appendEntry(DIFF_ENTRY, card);
  });

  pi.on("model_select", (e, ctx) => {
    runtime.ctx = ctx as any;
    if (e.model.provider !== PROVIDER_ID) runtime.ctx?.ui.setStatus("antigravity", undefined);
  });

  // ---- compaction: agy owns the real context ----
  pi.on("session_before_compact", async (event, ctx) => {
    if (!usingAntigravity(ctx)) return;
    if (event.reason !== "manual") {
      log({ event: "compact_cancelled", reason: event.reason });
      return { cancel: true };
    }
    // You ran /compact: run agy's own /compact in the bound session. agy's
    // command list arrives only after a session opens, so it is not checked
    // here; a session that agy has not seen yet has nothing to compact.
    if (!runtime.binding) {
      ctx.ui.notify("Antigravity compacts its own context. Nothing to compact yet: send a message first.", "info");
      return { cancel: true };
    }
    try {
      const s = await runtime.session(ctx.cwd);
      if (s.fresh) {
        ctx.ui.notify("Antigravity started a new session. Nothing to compact yet.", "info");
        return { cancel: true };
      }
      const instructions = event.customInstructions?.trim();
      ctx.ui.setStatus("antigravity", "agy: compacting…");
      const text = await runtime.runCommand(s.sessionId, `/compact${instructions ? ` ${instructions}` : ""}`);
      runtime.markSeen();
      log({ event: "compact_done", chars: text.length });
      return {
        compaction: {
          // Pi shows this collapsed; expand it to read agy's summary.
          summary: compactSummary(text),
          firstKeptEntryId: event.preparation.firstKeptEntryId,
          tokensBefore: event.preparation.tokensBefore,
        },
      };
    } catch (e) {
      ctx.ui.notify(`agy /compact failed: ${(e as Error).message}`, "error");
      return { cancel: true };
    } finally {
      ctx.ui.setStatus("antigravity", undefined);
    }
  });

  // agy keeps its own context, so a Pi branch summary is not useful.
  pi.on("session_before_tree", (event, ctx) => {
    if (!usingAntigravity(ctx) || !event.preparation.userWantsSummary) return;
    return { summary: { summary: "(Branch summaries are off for Antigravity. The next message starts a new Antigravity session.)" } };
  });

  // ---- commands ----
  pi.registerCommand("antigravity-status", {
    description: "Show the Antigravity CLI, sign-in, quota, session, and mode",
    handler: async (_args, ctx) => {
      runtime.ctx = ctx as any;
      try {
        const agy = await runtime.ensure();
        const probe = runtime.catalog.length ? { catalog: runtime.catalog } : await runtime.probe();
        if (probe) runtime.catalog = probe.catalog;
        const command = launchFromEnv().command;
        const usage = command.endsWith("agy_acp_server")
          ? ["  (needs the agy CLI)"]
          : await readUsage(command).then(
              (rows) => (rows.length ? usageLines(rows) : ["  (agy printed no quota)"]),
              (e) => [`  (could not read: ${(e as Error).message.split("\n")[0]})`],
            );
        const lines = [
          ...(runtime.banned ? [BANNED] : []),
          `agy ${agy.version ?? "?"}: ${probe ? "signed in" : "NOT signed in (run agy)"}${runtime.tier ? ` · ${runtime.tier}` : ""}`,
          `Session: ${runtime.binding?.sessionId ?? "none yet"} · mode: ${runtime.mode ?? runtime.wantedMode()}`,
          `Sandbox: ${runtime.sandboxStatus()}`,
          `Extra folders: ${runtime.dirs.list(runtime.binding?.cwd ?? ctx.cwd).join(", ") || "none"}`,
          "Quota:",
          ...usage,
          `Models: ${runtime.catalog.map((e) => e.id).join(", ") || "?"}`,
          `Pi tools for agy (MCP): ${runtime.mcpServers().length ? "on" : "off"}`,
          `Turns that you did not type: ${runtime.gate.budget ? `${runtime.gate.autoTurns}/${runtime.gate.budget} since your last message` : "off"}`,
          `agy subagents: ${runtime.subagents.list.length ? runtime.subagents.list.map((x) => `${x.role} [${x.status}]`).join(", ") : "none"}`,
          process.env.PI_ANTIGRAVITY_LOG === "1" ? `Log: ${LOG_PATH}` : "Log: off (PI_ANTIGRAVITY_LOG=1)",
        ];
        ctx.ui.notify(lines.join("\n"), probe ? "info" : "error");
      } catch (e) {
        ctx.ui.notify(`Antigravity is not ready: ${(e as Error).message}`, "error");
      }
    },
  });

  pi.registerCommand("agy", {
    description: "Run an Antigravity slash command, for example /agy goal <objective>",
    getArgumentCompletions: (prefix) =>
      runtime.commands
        .filter((c) => c.name.startsWith(prefix))
        .map((c) => ({ value: c.name, label: c.name, description: c.description })),
    handler: async (args, ctx) => {
      runtime.ctx = ctx as any;
      const text = args.trim();
      if (!text) {
        const list = runtime.commands.map((c) => `/${c.name}${c.description ? ` — ${c.description}` : ""}`).join("\n");
        return ctx.ui.notify(list || "No Antigravity commands yet. Send a message first.", "info");
      }
      if (!usingAntigravity(ctx)) return ctx.ui.notify("Select an antigravity/... model first.", "error");
      // You typed this command: it counts as typed input.
      runtime.gate.arm(`/${text}`);
      pi.sendUserMessage(`/${text}`, ctx.isIdle() ? undefined : { deliverAs: "followUp" });
    },
  });
}

/** Pi's compaction summary from agy's /compact output: the <summary> part if agy wrapped it. */
export function compactSummary(text: string): string {
  const head = "Antigravity compacted its own context (agy /compact). agy keeps this summary in its session:";
  const m = /<summary>([\s\S]*?)<\/summary>/i.exec(text);
  const body = (m ? m[1] : text).trim();
  return body ? `${head}\n\n${body}` : `${head}\n\n(agy printed no summary)`;
}

export { createAntigravityProvider } from "./provider.ts";
