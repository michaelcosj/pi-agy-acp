import assert from "node:assert/strict";
import { test } from "node:test";
import { isPiTool, isSubagentTool, updateAgyConfig } from "../src/agy-config.ts";
import { readSubagents, readTranscript, transcriptLines } from "../src/subagents.ts";
import { rosterRows, rowNames } from "../src/subagent-view.ts";
import { isBanNotice } from "../src/ban.ts";
import { budgetFrom } from "../src/gate.ts";
import { parseUsage } from "../src/usage.ts";
import { TurnGate } from "../src/gate.ts";
import { agyLevelFor, catalogFromModelsOutput, catalogFromSession, toPiModel } from "../src/models.ts";
import { describePermission, launchFromEnv } from "../src/runtime.ts";
import { stopReason, usageFrom } from "../src/translate.ts";

const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });

const asst = (stopReason = "stop") => ({ role: "assistant", content: [{ type: "text", text: "ok" }], stopReason });
const userAt = (text: string, timestamp: number) => ({ role: "user", content: [{ type: "text", text }], timestamp });

test("gate: typed text is human and refills the budget", () => {
  const g = new TurnGate(Date.now, 2);
  g.arm("fix the bug");
  const d = g.decide([userAt("old", 1), asst(), userAt("fix the bug", 2)]);
  assert.deepEqual(d, { indexes: [2], human: true, toolResults: false });
});

test("gate: a child result is automatic and uses the budget", () => {
  const g = new TurnGate(Date.now, 2);
  const msgs: any[] = [userAt("go", 1), asst()];
  for (let i = 0; i < 2; i++) {
    msgs.push(userAt(`Agent a finished: ${i}`, 10 + i));
    const d = g.decide(msgs) as any;
    assert.equal(d.human, false);
    g.commit(d.indexes.map((x: number) => msgs[x]), false);
    msgs.push(asst());
  }
  msgs.push(userAt("Agent b finished", 20));
  assert.match((g.decide(msgs) as any).refuse, /did not type/);
  g.arm("continue");
  msgs.push(userAt("continue", 21));
  const d = g.decide(msgs) as any;
  assert.deepEqual(d, { indexes: [msgs.length - 2, msgs.length - 1], human: true, toolResults: false });
  g.commit([], true);
  assert.equal(g.autoTurns, 0);
});

test("gate: messages that agy got are not sent again (retry)", () => {
  const g = new TurnGate();
  g.arm("hi");
  const msgs: any[] = [userAt("hi", 1)];
  const d = g.decide(msgs) as any;
  g.commit([msgs[0]], d.human);
  msgs.push(asst("error"));
  assert.match((g.decide(msgs) as any).refuse, /Nothing new/);
});

test("gate: a /template token matches the expanded text", () => {
  const g = new TurnGate();
  g.arm("/review src");
  assert.equal((g.decide([userAt("Expanded template text", 1)]) as any).human, true);
});

test("gate: tokens expire", () => {
  let now = 0;
  const g = new TurnGate(() => now);
  g.arm("x");
  now = 61 * 60_000;
  assert.equal((g.decide([userAt("x", 1)]) as any).human, false);
});

test("catalog from session/new", () => {
  const c = catalogFromSession({
    models: { availableModels: ["a-low", "a-high", "b"].map((modelId) => ({ modelId, name: modelId })) },
    configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "a", options: [{ value: "a", name: "A" }, { value: "b", name: "B" }] }],
  });
  assert.deepEqual(c, [
    { id: "a", name: "A", levels: ["low", "high"] },
    { id: "b", name: "B", levels: [] },
  ]);
  assert.equal(toPiModel(c[1]).reasoning, false);
});

test("catalog from agy models output", () => {
  const out = "Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-neon-low\tGemini 4 Neon (Low)\ngpt-oss-120b-medium\tGPT-OSS 120B (Medium)\n";
  const c = catalogFromModelsOutput(out)!;
  assert.deepEqual(c[0], { id: "gemini-4-neon", name: "Gemini 4 Neon", levels: ["low", "high"] });
  assert.equal(c[1].id, "gpt-oss-120b");
  assert.equal(catalogFromModelsOutput("Please sign in to view available models"), undefined);
});

test("thinking level mapping picks the nearest level", () => {
  assert.equal(agyLevelFor({ levels: ["low", "medium", "high"] }, "xhigh"), "high");
  assert.equal(agyLevelFor({ levels: ["low", "medium", "high", "xhigh"] }, "max"), "xhigh");
  assert.equal(agyLevelFor({ levels: ["low", "high"] }, "minimal"), "low");
  assert.equal(agyLevelFor({ levels: [] }, "high"), undefined);
});

test("stop reasons and usage", () => {
  assert.equal(stopReason("end_turn"), "stop");
  assert.equal(stopReason("max_tokens"), "length");
  assert.equal(stopReason("cancelled"), "aborted");
  assert.equal(usageFrom({ inputTokens: 3, outputTokens: 4 })?.totalTokens, 7);
  assert.equal(usageFrom({}), undefined);
});

test("launch from env", () => {
  assert.deepEqual(launchFromEnv({}), { command: "agy", args: ["acp"], env: {} });
  assert.deepEqual(launchFromEnv({ PI_ANTIGRAVITY_COMMAND: "/x/agy_acp_server" }).args, []);
  assert.deepEqual(launchFromEnv({ PI_ANTIGRAVITY_ARGS: "acp --agent reviewer" }).args, ["acp", "--agent", "reviewer"]);
});

test("permission title", () => {
  const t = describePermission({
    sessionId: "s",
    toolCall: { toolCallId: "1", title: "Run command", rawInput: { command: "rm -rf build" }, content: [{ type: "diff", path: "a.ts", oldText: "x", newText: "y\nz" }] },
    options: [],
  });
  assert.match(t, /Run command/);
  assert.match(t, /\$ rm -rf build/);
  assert.match(t, /a\.ts \(\+2 −1\)/);
});

test("subagent tool calls are recognized", () => {
  assert.ok(isSubagentTool({ title: "Run invoke_subagent" }));
  assert.ok(isSubagentTool({ title: "Running start_subagent" }));
  assert.ok(isSubagentTool({ title: "Run swarm" }));
  assert.ok(isSubagentTool({ title: "Run swarm_wait" }));
  assert.ok(!isSubagentTool({ title: "Run npm test" }));
});

test("Pi tool titles", () => {
  assert.ok(isPiTool({ title: "Run mcp_pi_agent" }));
  assert.ok(isPiTool({ title: "Running mcp_pi_questionnaire" }));
  assert.ok(!isPiTool({ title: "Run mcp_other_agent" }));
  assert.ok(!isPiTool({ title: "Run npm test" }));
});

test("Pi tools for agy: no default tools, no codemode, plain schemas", async () => {
  const { piToolsFrom, inputSchema, excludedTools } = await import("../src/tools.ts");
  const tools = [
    { name: "read", description: "r", parameters: { type: "object" } },
    { name: "codemode", description: "c", parameters: { type: "object" } },
    { name: "questionnaire", description: "Ask", parameters: { type: "object", properties: { q: { type: ["string", "null"] } } } },
    { name: "bad name", description: "x", parameters: {} },
    { name: "web_search", description: "Search", parameters: { type: "string" } },
  ];
  const out = piToolsFrom({ tools });
  assert.deepEqual(out.map((t) => t.name), ["questionnaire", "web_search"]);
  assert.deepEqual(piToolsFrom({ tools: [...tools, { name: "mcp__doop__x", parameters: {} }, { name: "tool_search", parameters: {} }] }, undefined, ["mcp__doop__"]).map((t) => t.name), ["questionnaire", "web_search"]);
  assert.deepEqual(out[0].inputSchema, { type: "object", properties: { q: { type: "string" } } });
  assert.deepEqual(out[1].inputSchema, { type: "object", properties: {} });
  assert.deepEqual(inputSchema(undefined), { type: "object", properties: {} });
  assert.ok(excludedTools({ PI_ANTIGRAVITY_EXCLUDE_TOOLS: "web_search, x" }).has("web_search"));
  // tools from Pi's transcript system messages
  const msgs = [{ role: "system", content: "p", toolsAdded: tools.slice(2, 3), timestamp: 1 }];
  assert.deepEqual(piToolsFrom({ messages: msgs as any }).map((t) => t.name), ["questionnaire"]);
});

test("updateAgyConfig removes the old allow rule and hook, keeping the rest", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agycfg-"));
  const p = { settingsJson: path.join(dir, "settings.json"), hooksJson: path.join(dir, "hooks.json"), oldStateDir: path.join(dir, "state") };
  fs.writeFileSync(p.settingsJson, JSON.stringify({ trustedWorkspaces: ["/x"], permissions: { allow: ["command(git)", "mcp(pi/*)"] } }));
  fs.writeFileSync(p.hooksJson, JSON.stringify({ mine: { PreToolUse: [] }, "pi-antigravity-guard": { enabled: true } }));
  assert.equal(updateAgyConfig(p).length, 2);
  assert.deepEqual(JSON.parse(fs.readFileSync(p.settingsJson, "utf8")), { trustedWorkspaces: ["/x"], permissions: { allow: ["command(git)"] } });
  assert.deepEqual(JSON.parse(fs.readFileSync(p.hooksJson, "utf8")), { mine: { PreToolUse: [] } });
  assert.deepEqual(updateAgyConfig(p), []);
  fs.writeFileSync(p.settingsJson, JSON.stringify({ trustedWorkspaces: ["/x"], permissions: { allow: ["mcp(pi/*)"] } }));
  updateAgyConfig(p);
  assert.deepEqual(JSON.parse(fs.readFileSync(p.settingsJson, "utf8")), { trustedWorkspaces: ["/x"] });
  fs.rmSync(dir, { recursive: true });
});

test("agy subagents from its records", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const brain = fs.mkdtempSync(path.join(os.tmpdir(), "brain-"));
  const parent = "395cab90-24ad-40ce-8663-cda27baf6ede";
  const a = "faa81dcb-1094-418e-b96d-ac0a0fcc6a0d";
  const b = "0b0b0b0b-1094-418e-b96d-ac0a0fcc6a0d";
  const sg = path.join(brain, parent, ".system_generated");
  fs.mkdirSync(path.join(sg, "subagents"), { recursive: true });
  fs.mkdirSync(path.join(sg, "messages"), { recursive: true });
  fs.writeFileSync(path.join(sg, "subagents", `${a}.json`), JSON.stringify({ conversationId: a, subagentDescriptor: { typeName: "self", role: "counter" }, state: "SUBAGENT_STATE_ALIVE" }));
  fs.writeFileSync(path.join(sg, "subagents", `${b}.json`), JSON.stringify({ conversationId: b, subagentDescriptor: { role: "Tester" }, state: "SUBAGENT_STATE_ALIVE" }));
  fs.writeFileSync(path.join(sg, "messages", "m1.json"), JSON.stringify({ sender: "system", timestamp: new Date(Date.now() + 60_000).toISOString(), content: `Subagent ${a} has gone idle. This was the subagent's most recent response: seven` }));
  fs.writeFileSync(path.join(sg, "messages", "read.json"), "{}");
  const logs = path.join(brain, a, ".system_generated", "logs");
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(
    path.join(logs, "transcript.jsonl"),
    [
      { step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", content: "x\n<SYSTEM_MESSAGE>\n[Message] sender=p content=Reply seven.\n</SYSTEM_MESSAGE>" },
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "seven", tool_calls: [{ name: "view_file" }] },
    ].map((x) => JSON.stringify(x)).join("\n"),
  );
  const list = readSubagents(parent, brain);
  const byRole = Object.fromEntries(list.map((s) => [s.role, s]));
  assert.equal(byRole.counter.status, "idle");
  assert.equal(byRole.counter.lastReply, "seven");
  assert.equal(byRole.Tester.status, "working");
  assert.deepEqual(transcriptLines(readTranscript(a, brain)), ["message: Reply seven.", "▸ view_file", "reply: seven"]);
  const rows = rosterRows(list);
  assert.deepEqual(rosterRows([{ ...list[0], status: "killed" }]), []);
  assert.deepEqual(rows.map((r) => [r.name, r.status]).sort(), [["agy-counter", "idle"], ["agy-tester", "working"]]);
  assert.deepEqual([...rowNames([{ ...list[0], role: "x" }, { ...list[1], role: "x" }]).values()], ["agy-x", "agy-x-2"]);
  assert.deepEqual(readSubagents("not-an-id", brain), []);
  fs.rmSync(brain, { recursive: true });
});

test("ban notice", () => {
  assert.ok(isBanNotice("This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product."));
  assert.ok(isBanNotice('{"error":{"code":403,"details":[{"reason":"TOS_VIOLATION"}]}}'));
  assert.ok(!isBanNotice("All tests pass."));
  assert.ok(!isBanNotice(`${"x".repeat(3000)} TOS_VIOLATION`));
});

test("budget from env", () => {
  assert.equal(budgetFrom(undefined), 2);
  assert.equal(budgetFrom("0"), 0);
  assert.equal(budgetFrom("4"), 4);
  assert.equal(budgetFrom("x"), 2);
});

test("usage from agy -p /usage", () => {
  const rows = parseUsage("Gemini Models\tWeekly Limit Remaining\t100%\t2026-11-28T13:24:16Z\nClaude and GPT models\tFive Hour Limit Remaining\t80%\t1970-01-01T00:00:00Z\nnoise\n");
  assert.deepEqual(rows, [
    { group: "Gemini Models", window: "Weekly Limit Remaining", remaining: "100%", resets: "2026-11-28T13:24:16Z" },
    { group: "Claude and GPT models", window: "Five Hour Limit Remaining", remaining: "80%", resets: undefined },
  ]);
});

test("a blank line separates tool lines from the next thinking block", async () => {
  const { Translator, GAP } = await import("../src/translate.ts");
  const output: any = { content: [] };
  const t = new Translator(output, undefined);
  t.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "plan" } } as any);
  t.update({ sessionUpdate: "tool_call", toolCallId: "1", title: "File a", status: "completed" } as any);
  t.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "next" } } as any);
  t.finish();
  assert.equal(output.content[1].text, `▸ File a ✓${GAP}`);
  assert.ok(output.content[1].text.trim().endsWith("\u200b"));
  assert.equal(t.text, "▸ File a ✓");
});

test("a blank line separates tool lines from agy's text, before and after", async () => {
  const { Translator } = await import("../src/translate.ts");
  const output: any = { content: [] };
  const t = new Translator(output, undefined);
  const say = (text: string) => t.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } } as any);
  const tool = (id: string) => t.update({ sessionUpdate: "tool_call", toolCallId: id, title: `File ${id}`, status: "completed" } as any);
  say("Reading.");
  tool("a");
  tool("b");
  say("Done: ");
  say("two files.");
  tool("c");
  say("\nEnd.");
  t.finish();
  assert.equal(t.text, "Reading.\n\n▸ File a ✓\n▸ File b ✓\n\nDone: two files.\n\n▸ File c ✓\n\nEnd.");
});

test("dirs: inside, too wide, covers, nested folders", async () => {
  const { Dirs, inside, tooWide, requestPaths, readAlways, addAlways } = await import("../src/dirs.ts");
  assert.ok(inside("/a/b/c", "/a/b") && inside("/a/b", "/a/b") && !inside("/a/bc", "/a/b"));
  assert.ok(tooWide("/home/m", "/home/m") && tooWide("/home", "/home/m") && tooWide("/", "/home/m"));
  assert.ok(!tooWide("/home/m/.local/share/worktrees/my-app", "/home/m"));
  const d = new Dirs(() => ["/w/my-app"]);
  assert.ok(!d.add("/w/my-app/feature-x", "/p"));
  assert.ok(d.add("/x/y", "/p") && !d.add("/x/y/z", "/p") && !d.add("/p/sub", "/p"));
  assert.deepEqual(d.list("/p"), ["/w/my-app", "/x/y"]);
  assert.ok(d.covers(["/x/y/f"], "/p") && !d.covers(["/p/f"], "/p") && !d.covers([], "/p") && !d.covers(["/x/y/f", "/z"], "/p"));
  assert.deepEqual(requestPaths({ toolCall: { locations: [{ path: "a.md" }], rawInput: { AbsolutePath: "/b" } } }, "/p"), ["/p/a.md", "/b"]);
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pi-ag-cfg-")), "c.json");
  assert.deepEqual(readAlways(file), []);
  addAlways("/w/a", file);
  addAlways("/w/a", file);
  assert.deepEqual(readAlways(file), ["/w/a"]);
  // A project config: ~ and paths relative to the project.
  fs.writeFileSync(file, JSON.stringify({ additionalDirectories: ["~/wt/my-app", "../my-app-scratch", "/abs", 3] }));
  assert.deepEqual(readAlways(file, "/home/u/p", "/home/u"), ["/home/u/wt/my-app", "/home/u/my-app-scratch", "/abs"]);
  assert.deepEqual(readAlways(file, undefined, "/home/u"), ["/home/u/wt/my-app", "/abs"]);
});

test("project config: read only when Pi trusts the project", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { Runtime } = await import("../src/runtime.ts");
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ag-proj-"));
  fs.mkdirSync(path.join(proj, ".pi"));
  const file = path.join(proj, ".pi", "pi-agy-acp.json");
  fs.writeFileSync(file, JSON.stringify({ sandbox: "off", additionalDirectories: ["../wt"], sandboxReadOnly: ["~/.config/gh"] }));
  const r = new Runtime(() => ({ command: "true", args: [], env: {} }));
  const wt = path.resolve(proj, "..", "wt");
  assert.ok(!r.dirs.list(proj).includes(wt));
  r.projectTrusted = true;
  assert.ok(r.dirs.list(proj).includes(wt));
  fs.rmSync(proj, { recursive: true, force: true });
});

test("prices: Pi's registry first, then the pi.dev list (saved for a day)", async () => {
  const { Prices, pricesFromCatalog, sellerOf } = await import("../src/prices.ts");
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  assert.equal(sellerOf("gemini-4-neon"), "google");
  assert.equal(sellerOf("claude-opus-5-5"), "anthropic");
  assert.equal(sellerOf("gpt-oss-120b"), undefined);
  assert.deepEqual(Object.keys(pricesFromCatalog({ "a": { id: "a", cost: { input: 1, output: 2 } }, "free": { id: "free", cost: { input: 0, output: 0 } } })), ["a"]);

  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pi-ag-prices-")), "p.json");
  let now = 1_000_000;
  const urls: string[] = [];
  let down = false;
  const fake = (async (url: URL) => {
    urls.push(url.pathname);
    if (down) throw new Error("offline");
    const p = url.pathname.split("/").pop();
    const body = p === "google" ? [{ id: "gemini-4-neon", cost: { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 } }] : [{ id: "claude-opus-5-5", cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 } }];
    return new Response(JSON.stringify(body), { status: 200 });
  }) as any;
  const prices = new Prices(file, fake, () => now);
  const registry = (p: string, id: string) => (p === "google" && id === "gemini-4-argon" ? { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 } : undefined);

  // In Pi's registry: no request.
  assert.equal((await prices.price("gemini-4-argon", registry))?.input, 2);
  assert.equal(urls.length, 0);
  // Not in the registry: one fetch of both lists, then from memory.
  assert.equal((await prices.price("gemini-4-neon", registry))?.input, 3);
  assert.equal((await prices.price("claude-opus-5-5", registry))?.output, 20);
  assert.equal(urls.length, 2);
  // No seller: no price, no request.
  assert.equal(await prices.price("gpt-oss-120b", registry), undefined);
  assert.equal(urls.length, 2);
  // A new process reads the saved file.
  const again = new Prices(file, fake, () => now);
  assert.equal((await again.price("gemini-4-neon"))?.input, 3);
  assert.equal(urls.length, 2);
  // After a day it tries again; offline, it keeps the old list.
  now += 25 * 60 * 60 * 1000;
  down = true;
  assert.equal((await again.price("gemini-4-neon"))?.input, 3);
  assert.equal(urls.length, 3);
  // No new try within an hour of a failure.
  assert.equal((await again.price("gemini-4-neon"))?.input, 3);
  assert.equal(urls.length, 3);
});

test("sandbox: setting, auto offered, old keys, Nix rules", async () => {
  const { autoOffered, nixRulesMissing, oldSandboxKeys, saveSandboxOff, sandboxSetting } = await import("../src/sandbox.ts");
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ag-sb-"));
  const file = path.join(dir, "c.json");
  assert.equal(sandboxSetting({}, file), "on");
  assert.equal(sandboxSetting({ PI_ANTIGRAVITY_SANDBOX: "off" }, file), "off");
  fs.writeFileSync(file, JSON.stringify({ additionalDirectories: ["/x"], sandbox: "bwrap", sandboxReadOnly: ["~/a"] }));
  // "bwrap" from an old config is not "off": agy's sandbox stays on.
  assert.equal(sandboxSetting({}, file), "on");
  assert.deepEqual(oldSandboxKeys(file), ['sandbox: "bwrap"', "sandboxReadOnly"]);
  saveSandboxOff(file);
  assert.equal(sandboxSetting({}, file), "off");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).additionalDirectories, ["/x"]);
  assert.equal(sandboxSetting({ PI_ANTIGRAVITY_SANDBOX: "on" }, file), "on");

  assert.equal(autoOffered({ modes: { availableModes: [{ id: "default" }, { id: "auto" }] } }), true);
  assert.equal(autoOffered({ modes: { availableModes: [{ id: "default" }, { id: "accept-edits" }] } }), false);
  assert.equal(autoOffered({ configOptions: [{ id: "mode", options: [{ value: "plan" }] }] }), false);
  assert.equal(autoOffered({}), undefined);

  const settings = path.join(dir, "s.json");
  assert.deepEqual(nixRulesMissing("/usr/bin/agy", settings, "/home/u"), []);
  assert.deepEqual(nixRulesMissing("/nix/store/abc-antigravity-cli-1.5.13/bin/agy", settings, "/home/u"), [
    "read_file(/nix/store)",
    "read_file(/home/u/.nix-profile)",
    "read_file(/home/u/.local/state/nix/profiles)",
  ]);
  // Rules in agy's CLI settings do not count: over ACP, agy's sandbox ignores them.
  fs.writeFileSync(settings, JSON.stringify({ permissions: { allow: ["read_file(/nix/store)"] } }));
  assert.equal(nixRulesMissing("/nix/store/abc-antigravity-cli-1.5.13/bin/agy", settings, "/home/u").length, 3);
  fs.writeFileSync(settings, JSON.stringify({ userSettings: { globalPermissionGrants: { allow: ["read_file(/nix/store)"] } } }));
  assert.deepEqual(nixRulesMissing("/nix/store/abc-antigravity-cli-1.5.13/bin/agy", settings, "/home/u"), []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("sandbox: cause and fix", async () => {
  const { agyLogReason, apparmorProfile, diagnoseSandbox } = await import("../src/sandbox.ts");
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const logs = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ag-log-"));
  fs.writeFileSync(path.join(logs, "cli-1.log"), "W1202 store.go:31] Terminal sandbox unavailable: AppArmor restricts unprivileged user namespaces (kernel.apparmor_restrict_unprivileged_userns = 1)\nI manager.go: auto mode is unavailable\n");
  assert.match(agyLogReason(logs)!, /^AppArmor restricts/);
  assert.equal(agyLogReason(path.join(logs, "none")), undefined);

  const agy = "/nix/store/cv8k21ns2qq67vx29s67fxzjd20zqnnx-antigravity-cli-1.5.13/bin/agy";
  assert.match(apparmorProfile(agy), /profile agy \/nix\/store\/\*-antigravity-cli-\*\/bin\/agy flags=\(unconfined\)/);
  assert.match(apparmorProfile("/usr/bin/agy"), /profile agy \/usr\/bin\/agy /);

  const probe = (files: Record<string, string>, over: object = {}) => ({
    platform: "linux" as NodeJS.Platform,
    read: (f: string) => files[f],
    exists: (f: string) => f in files,
    logDir: path.join(logs, "none"),
    ...over,
  });
  const apparmor = diagnoseSandbox(probe({ "/proc/sys/kernel/apparmor_restrict_unprivileged_userns": "1\n" }, { agyPath: agy }));
  assert.match(apparmor.cause, /AppArmor/);
  assert.ok(apparmor.fix.some((l) => l.includes("apparmor_parser -r /etc/apparmor.d/agy")));
  assert.ok(apparmor.fix.some((l) => l.includes("apparmor_restrict_unprivileged_userns=0")));
  // agy's own reason wins over Pi's checks.
  assert.match(diagnoseSandbox(probe({}, { logDir: logs })).cause, /^AppArmor restricts/);
  assert.match(diagnoseSandbox(probe({ "/proc/sys/user/max_user_namespaces": "0" })).cause, /max_user_namespaces/);
  assert.match(diagnoseSandbox(probe({ "/proc/sys/kernel/unprivileged_userns_clone": "0" })).cause, /unprivileged_userns_clone/);
  assert.match(diagnoseSandbox(probe({ "/.dockerenv": "" })).cause, /container/);
  assert.match(diagnoseSandbox(probe({}, { platform: "win32", windowsBuild: 22631 })).cause, /24H2/);
  assert.match(diagnoseSandbox(probe({}, { platform: "darwin" })).cause, /not rolled out|does not offer/);
  fs.rmSync(logs, { recursive: true, force: true });
});

test("mcp-config: duplicate servers, agy's rules, agy's MCP calls", async () => {
  const m = await import("../src/mcp-config.ts");
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  assert.equal(m.serverKey({ serverUrl: "https://x/mcp/" }), m.serverKey({ url: "https://x/mcp" }));
  assert.equal(m.serverKey({ command: "browse", args: ["mcp"] }), 'cmd:["browse","mcp"]');
  assert.equal(m.serverKey({}), undefined);
  const pi = new Map([["doop", "url:a"], ["my-docs", "url:b"], ["browse", "cmd:c"]]);
  assert.deepEqual(m.duplicatePrefixes(pi, new Map([["d", "url:a"], ["docs", "url:b"]])), ["mcp__doop__", "mcp__my_docs__"]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ag-mcpcfg-"));
  const f = (n: string, d: unknown) => (fs.writeFileSync(path.join(dir, n), JSON.stringify(d)), path.join(dir, n));
  const agy = f("agy.json", { mcpServers: { doop: { serverUrl: "https://d" }, off: { serverUrl: "https://o", disabled: true } } });
  assert.deepEqual([...m.agyServerKeys(agy)], [["doop", "url:https://d"]]);
  const g = f("g.json", { mcpServers: { doop: { url: "https://d" }, x: { url: "https://x" } } });
  const p = f("p.json", { mcpServers: { x: { url: "https://x", enabled: false } } });
  assert.deepEqual([...m.piServerKeys([g, p], [{ name: "doop", config: { url: "https://z" } }, { name: "r", config: { command: "r" } }])], [
    ["doop", "url:https://d"],
    ["r", 'cmd:["r"]'],
  ]);
  const rules = m.readAgyRules(f("s.json", { permissions: { allow: ["mcp(doop/*)", "mcp(*/get_*)", "read_file(*)", "mcp(bad)"], ask: ["mcp(doop/delete_*)"] } }));
  assert.equal(rules.allow.length, 2);
  assert.ok(m.allowedByRules(rules, "doop", "get_canvas") && m.allowedByRules(rules, "other", "get_x"));
  assert.ok(!m.allowedByRules(rules, "doop", "delete_frame") && !m.allowedByRules(rules, "other", "set_x") && !m.allowedByRules(rules, "doopx", "y"));
  // calls: from rawInput, from the title and agy's tool cache, never Pi's server
  fs.mkdirSync(path.join(dir, "cache", "doop"), { recursive: true });
  fs.writeFileSync(path.join(dir, "cache", "doop", "get_guide.json"), "{}");
  const cache = path.join(dir, "cache");
  assert.deepEqual(m.agyMcpCall({ rawInput: { ServerName: '"doop"', ToolName: '"get_frame"' } }, cache), { server: "doop", tool: "get_frame" });
  assert.deepEqual(m.agyMcpCall({ title: "MCP Tool get_guide" }, cache), { server: "doop", tool: "get_guide" });
  assert.equal(m.agyMcpCall({ title: "MCP Tool unknown" }, cache), undefined);
  assert.equal(m.agyMcpCall({ rawInput: { ServerName: "pi", ToolName: "agent" } }, cache), undefined);
  assert.equal(m.agyMcpCall({ title: "Run npm test" }, cache), undefined);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("stableRoot: a linked worktree gives its folder; other folders stay", async () => {
  const { stableRoot } = await import("../src/dirs.ts");
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ag-home-"));
  const main = path.join(home, "Projects", "app");
  const wts = path.join(home, "wt", "app");
  fs.mkdirSync(path.join(main, ".git", "worktrees", "feat"), { recursive: true });
  fs.mkdirSync(path.join(wts, "feat"), { recursive: true });
  fs.writeFileSync(path.join(wts, "feat", ".git"), `gitdir: ${path.join(main, ".git", "worktrees", "feat")}\n`);
  assert.equal(stableRoot(path.join(wts, "feat"), home), wts);
  assert.equal(stableRoot(main, home), main); // main checkout: .git is a folder
  assert.equal(stableRoot(path.join(home, "Projects"), home), path.join(home, "Projects")); // no repo
  // a worktree next to the main checkout: its folder holds the main checkout
  fs.mkdirSync(path.join(home, "Projects", "app-feat"));
  fs.writeFileSync(path.join(home, "Projects", "app-feat", ".git"), `gitdir: ${path.join(main, ".git", "worktrees", "feat")}\n`);
  assert.equal(stableRoot(path.join(home, "Projects", "app-feat"), home), path.join(home, "Projects", "app-feat"));
  // a worktree right in the home folder: too wide
  fs.mkdirSync(path.join(home, "feat2"));
  fs.writeFileSync(path.join(home, "feat2", ".git"), `gitdir: ${path.join(main, ".git", "worktrees", "feat")}\n`);
  assert.equal(stableRoot(path.join(home, "feat2"), home), path.join(home, "feat2"));
  fs.rmSync(home, { recursive: true, force: true });
});

test("cards: diff text, collapsed and expanded", async () => {
  const { fileDiff } = await import("../src/diffs.ts");
  const { diffLines, diffSummary } = await import("../src/cards.ts");
  const a = fileDiff("a.txt", "one\ntwo\n", "one\n2\n")!;
  const n = fileDiff("n.txt", undefined, "x\n")!;
  assert.equal(fileDiff("same.txt", "x", "x"), undefined);
  const card = { files: [a, n] };
  assert.equal(diffSummary(card), "agy changed 2 files +2 −1");
  assert.deepEqual(diffLines(card, false), ["agy changed 2 files +2 −1", "  a.txt +1 −1", "  n.txt (new) +1 −0"]);
  assert.deepEqual(diffLines(card, true), ["agy changed 2 files +2 −1", "  a.txt +1 −1", "     1 one", "    -2 two", "    +2 2", "  n.txt (new) +1 −0", "    +1 x"]);
});

test("cards: subagent text, widget, and click state", async () => {
  const { isOpen, lastStep, subagentLines, widgetLines } = await import("../src/cards.ts");
  const now = 1_000_000;
  const s = { id: "x", role: "researcher", status: "working" as const, startedAt: now - 125_000, updatedAt: now };
  const steps = [
    { index: 0, type: "USER_INPUT", text: "find it" },
    { index: 1, type: "PLANNER_RESPONSE", tools: ["view_file"] },
  ];
  assert.equal(lastStep(steps), "▸ view_file");
  assert.deepEqual(subagentLines(s, { id: "x" }, steps, false, now), ["agy subagent researcher · working · 2m", "  ▸ view_file"]);
  const done = { ...s, status: "idle" as const, lastReply: "found\nmore", updatedAt: now - 5_000 };
  assert.deepEqual(subagentLines(done, { id: "x" }, steps, false, now), ["agy subagent researcher · idle · 2m", "  found"]);
  assert.deepEqual(subagentLines(done, { id: "x" }, steps, true, now).slice(1), ["  input: find it", "  ▸ view_file", "", "  last reply:", "  found", "  more"]);
  assert.deepEqual(subagentLines(undefined, { id: "x", role: "old" }, [], false, now), ["agy subagent old · no longer listed"]);
  assert.deepEqual(widgetLines([s, done], now), ["agy subagents working: researcher (2m)"]);
  assert.equal(widgetLines([done], now), undefined);
  assert.equal(isOpen("never-clicked", false), false);
  assert.equal(isOpen("never-clicked", true), true);
});
