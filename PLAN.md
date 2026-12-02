# Plan: shareable pi-agy-acp

Goal: anyone with Pi and `agy` can install the extension and use it on Linux, macOS, or Windows, with no tools from Michael's setup (Rex, agent-bridge, Nix). Part A is the sandbox change (decided: native sandbox only). Part B is the rest.

## Facts (checked on this host, agy 1.5.13)

- agy's terminal sandbox does **not** start here:
  `Terminal sandbox unavailable: AppArmor restricts unprivileged user namespaces (kernel.apparmor_restrict_unprivileged_userns = 1)` (agy log, every start).
- Then agy does not offer Auto mode over ACP. `session/new` returns `availableModes: default, accept-edits, plan`. `set_config_option mode=auto` fails with:
  `-32602 Auto mode is not available: it needs the OS terminal sandbox and may not be rolled out to you yet`
- The extension now *requires* Auto (`MODE = "auto"` in `src/runtime.ts`; `setMode` throws). So without the sandbox, every turn fails with "agy would not switch to auto mode". With the change below, this becomes a clear warning and a choice.
- The ACP error does not give the cause. agy writes the cause to its log (`~/.gemini/antigravity-cli/log/acp-server-*.log`, line `Terminal sandbox unavailable: <reason>`).
- Auto mode = edits in the workspace approved, commands in the sandbox, an AI reviewer for commands that leave the sandbox. Without the sandbox, the best mode is `accept-edits`: edits approved, every command asks (shown as a Pi dialog).

## Part A: native sandbox only

### A1. Remove bwrap
- Delete `src/sandbox.ts`.
- `src/runtime.ts`: remove `sandbox`, `scratch`, `launchedFor`, `sandboxLaunch`, `stopSandbox`, the `sandbox_restart` branch in `open()`, and the scratch folder in `probe()` (use `os.tmpdir()`).
- `tests/units.test.ts`: remove the bwrap and `projectSandbox` tests. `tests/runtime.test.ts`: remove `runtime.sandbox = …`.
- Config: `sandboxReadOnly` / `sandboxReadWrite` / `sandbox: "bwrap"` are no longer read. If one is set, show a one-time notice: "pi-agy-acp no longer has a bwrap sandbox. agy's own sandbox is used; see README." For extra folders, point to agy's own `read_file` / `write_file` permission rules, which agy's sandbox mounts.
- README: delete the "Sandbox (Linux)" and "GitHub CLI in the sandbox" sections and the `PI_ANTIGRAVITY_SANDBOX` row.

### A2. Choose the mode from what agy offers
New `src/sandbox.ts` (small, about 100 lines):
- `sandboxState(session)`: `"on"` when `modes.availableModes` (or the `mode` config option) has `auto`, else `"unavailable"`.
- Setting `sandbox` in `~/.pi/agent/pi-agy-acp.json` and `PI_ANTIGRAVITY_SANDBOX`:
  - `"on"` (default): use Auto. If unavailable, warn and ask (A3).
  - `"off"`: never use Auto. Use `accept-edits`. No warning.
  - A project config cannot change it (same rule as today).
- `runtime.ts`: replace the fixed `MODE` with `this.mode` from the rules above. `setMode` sends that mode. `police()` compares with that mode. `/antigravity-status` shows `sandbox: on` / `off (your setting)` / `off (unavailable: <cause>)`.

### A3. Warning, probable cause, and the option to turn it off
When the sandbox is unavailable and the setting is `"on"`, at the first turn of a session:
- Find the cause, in this order:
  1. agy's own reason: the last `Terminal sandbox unavailable: …` line in the newest agy log (read-only, as `subagents.ts` already reads agy's files).
  2. Our checks, when there is no log line:
     - Linux: `/proc/sys/kernel/apparmor_restrict_unprivileged_userns` = 1 (Ubuntu 23.10+); `/proc/sys/user/max_user_namespaces` = 0; `/proc/sys/kernel/unprivileged_userns_clone` = 0 (Debian); in a container (`/.dockerenv`, `/run/.containerenv`).
     - Windows: build below 26100 (Windows 11 24H2).
     - Otherwise: "Auto mode may not be rolled out to your account, or your account is a business account" (agy's own words).
- Show a Pi dialog:
  > **agy's sandbox is not available.** Cause: AppArmor restricts unprivileged user namespaces. Without it, agy runs commands on your system with no sandbox, and it asks before each command.
  > Fix: <fix for the cause, see below>
  - **Continue without sandbox (this session)**
  - **Always continue without sandbox** (writes `"sandbox": "off"` to `~/.pi/agent/pi-agy-acp.json`)
  - **Stop** (the turn ends with the message and the fix)
- No UI (print or RPC mode): the turn fails with the same text. It does not continue without the sandbox silently.
- Fix texts:
  - AppArmor: `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0` (all programs; add to `/etc/sysctl.d/` to keep it), or an AppArmor profile that allows `userns` for the agy binary (narrower). The README shows the profile. Note: on Nix the agy path changes with each version, so the sysctl is simpler there.
  - `max_user_namespaces=0` / `unprivileged_userns_clone=0`: the sysctl for each.
  - Container: run with user namespaces enabled, or use `"sandbox": "off"`.
  - Windows: update to Windows 11 24H2 with the August 2026 update.
- If agy later reports the sandbox as available (for example after the fix and an agy restart), Auto is used again with no question.

### A4. Tests
- `tests/fake-agy.mjs`: a flag to leave `auto` out of `availableModes` and to fail `mode=auto` with agy's error.
- New tests: mode choice (`on` + available, `on` + unavailable, `off`), the three dialog answers, no-UI failure, cause detection with a fake `/proc` and a fake log folder, the old-config notice.

### Effect on this host
After this change, your own setup has no sandbox until you apply the AppArmor fix. Today bwrap contains agy. I recommend that you apply the fix before you update, or choose "Continue without sandbox" with that risk known.

## Part B: the rest (Part A is committed on `native-sandbox`; Part B is on `shareable`)

Out of scope: publishing (git install only), and an approval gate (Pi's
permission extensions see only Pi's own `tool_call`s, not agy's ACP
`session/request_permission`).

Facts that decide the design (checked in Pi 1.6.0 source):
- Custom entries (`pi.appendEntry` + `pi.registerEntryRenderer`) are not in
  LLM context. The renderer gets `expanded` from Ctrl+O (`app.tools.expand`);
  `CustomEntryComponent` reruns the renderer on toggle and on `invalidate()`.
- An entry added while a reply streams goes above that reply
  (`addCustomEntryToChat` inserts before the streaming component).
- Pi's `edit` tool sends the model only "Successfully replaced N block(s)";
  the diff is in `details`, which no provider sends. So diffs stay out of
  context here too.
- Assistant content can only be text, thinking, or `toolCall`, and Pi runs
  every `toolCall`. agy's steps stay `▸` text lines.

### B1. README
- Cite ToS clause 6 (Dec 1, 2026) and Google's four rules; show how the
  extension follows each. Keep a short risk note.
- Move the T3 Code table to `docs/compliance.md`.
- "Optional integrations": Rex (floating viewer), agent-bridge (subagent
  rows, child folders). Everything works without them.
- Platforms: Linux tested; macOS and Windows untested.
- Other options: `pi-antigravity-acp-provider`,
  `@thoth-agents/pi-antigravity-bridge`, Pi PR #12614 (`google-ai-ultra`).

### B2. agy subagents without agent-bridge
- Card: when agy starts a subagent, `appendEntry("agy-subagent", { id })`.
  The renderer reads live state from agy's brain files (`SubagentWatcher`,
  `readTranscript`), so the card updates and survives restarts.
  - Collapsed: `▸ agy-<role> · working · 3m · <last step>`.
  - Expanded (Ctrl+O): recent steps and the last reply, capped.
  - Invalidate the card when the watcher reports a change.
- Click to expand one card: prototype `MouseRegion` in fullscreen mode first;
  the open state lives in the extension, keyed by subagent ID. If clicks do
  not reach transcript entries, Ctrl+O and `/agy-subagents` remain.
- Widget above the editor (`setWidget`): running subagents with status.
  Hidden when none run.
- Keep the agent-bridge event rows and the Rex float when present.
- Remove personal examples (`claude-code/claude-opus-5-5`, `kojama`) from
  code, comments, and tests.

### B3. CI
- GitHub Actions on ubuntu, macos, windows: `npm ci`, `npm test`,
  `tsc --noEmit`. Fix tests that assume Linux paths.

### B4. UI
- Diff card: collect ACP `diff` content items during a turn; at turn end add
  one `agy-diff` entry below the reply. Collapsed: files with +/− counts.
  Expanded: diffs with Pi's `renderDiff`, capped per file.
- Richer `▸` lines: path or command from `locations` / `rawInput`, exit
  status for commands.
- Fewer restarts: test whether `session/resume` on the running agy accepts a
  new `additionalDirectories`. If yes, use it; if no, keep the restart.

## Verification
- `npm test` and `tsc` pass.
- This host, without the fix: the dialog shows the AppArmor cause; each of the three choices works.
- This host, with the fix: Auto mode starts, no dialog, status shows `sandbox: on`.
- Ubuntu container without Nix: install, sign-in check, one prompt.
- macOS and Windows: not tested here; marked "untested" in the README.

## Order
Part A: done. Part B: done on `shareable` (B1 docs, B2+B4 cards, B4 folder
resume, B3 CI).

## Results (Pi 1.7.0, agy 1.5.13, this host)
- Diff card: below the reply; Ctrl+O and a click in fullscreen expand it.
- Subagent card: above the reply when agy starts the subagent during the
  turn (Pi puts entries above a streaming reply). Shows state and the reply.
- Folder change: the running agy took the new list with session/resume
  (same pid); a sandboxed command read the new folder.
- Node 22.23 and 24.22: 58 tests pass. Windows CI does not fail the build
  yet (POSIX paths in tests).
