# Compliance details

pi-agy-acp follows Google's rules for third-party harnesses (see [Terms of service](../README.md#terms-of-service)). This page lists each thing that Pi sends to agy or starts, and compares it with T3 Code, a popular ACP client for agy.

## Compared with T3 Code

[T3 Code](https://github.com/pingdotgg/t3code) is a popular ACP client for agy. pi-agy-acp does nothing toward agy or Google that T3 Code does not also do, with one exception: the quota (the last row). The table lists each thing that Pi sends to agy or starts. It was checked against T3 Code's source in November 2026.

| pi-agy-acp | T3 Code |
|---|---|
| Starts `agy acp` | Same, with its own profile flags |
| `initialize`: can read files; no file writes, no terminal | Same capabilities |
| `session/new` with the cwd, one MCP server (a stdio bridge to Pi's tools), and a short `systemPrompt.append` | Same: its `t3-code` MCP server and a system prompt append |
| `session/resume`, `session/close` | Same, and also `session/load`, `fork`, and `list` |
| `additionalDirectories` on new and resume; a change resumes the session again between turns (restarts agy if that fails) | Same: tracked folders and worktrees, sent on new, resume, load, and fork |
| `set_config_option`: `mode=auto` (or `accept-edits` without agy's sandbox), `model`, `thought_level` at each turn | Same |
| `session/prompt` with text, images, and files; a prompt during a turn as a steer | Same, also audio and PDF links |
| `session/cancel` on Escape, and when agy calls a Pi tool (Pi runs the tool, and the result is the next prompt) | Same on Escape, then `session/close`; its MCP tools answer in the same turn |
| A scratch session in a temp folder to read the model list | Same (`t3-antigravity-setup-*`) |
| Earlier Pi messages as text in a new session, after you confirm | Same "context handoff", with no question |
| Approves its own MCP tools, shows a dialog for all else | Approves its own MCP tools; in full access, approves all |
| Reads agy's subagent records and transcripts on disk (read-only) | Same, also agy's SQLite files, and deletes old session files |
| A child's result starts a turn (at most 2 per message that you type) | Same, and also "continue" after errors and after a limit reset, with no fixed limit |
| agy's own background output is only shown | Same |
| `/compact` and `/agy <command>` send slash text as a prompt | Same |
| **Quota: runs `agy -p "/usage"`** | **Reads agy's OAuth token and calls Google's quota API (`cloudcode-pa…/v1internal`) with an Antigravity user agent** |

The quota is the one difference. Pi runs agy's own CLI command, which you can also type yourself. Pi does not read agy's credentials and does not call Google's APIs. T3 Code's method reads more.

T3 Code also does things that Pi does not do: its own sign-in flow, a `zed` client name for old agy versions, a download and update of agy, and extra agy prompts in hidden sessions (for example, for commit messages).
