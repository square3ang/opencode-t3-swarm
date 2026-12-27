# OpenCode T3 Swarm

Coordinate OpenCode and AGY workers from one session. Workers keep their own conversations, share a board and resume on mentions. Standalone use does not require T3 Code.

### Worker threads in T3 Code

Inside local T3 Code, shared workers and verifiers appear as child threads of the coordinator. Use `workspace:"inherit"` and omit `allow_helpers`. This applies to new assignments. Existing native sessions and CLI jobs stay on their original route. OpenCode worktrees, helper-enabled leads, monitors and narrators use native sessions.

Use T3-managed OpenCode (leave the external server URL empty) or AGY with T3 MCP. OpenCode uses the current session's permitted T3 tools. AGY uses its T3 MCP transport. Both check `orchestrator_capabilities` before `delegate_task`. The plugin waits via `t3_thread_wait`, reads the settled report via `task_status`, resumes via `t3_thread_send`, and cancels via `task_cancel`. Each resumed turn has a new task ID on the same thread. No worker database polling or private dispatch RPC is required.

Check `status` for `thread:delegated-task:` IDs and child links. A failed T3 dispatch reports an error without launching a duplicate worker. Outside T3, the native OpenCode and standalone CLI paths remain available. Verifiers request plan mode. T3's project and workspace apply to delegated threads.

## Install

Tested with OpenCode **2.5.1**. Use Node.js **22.19+** for local installation, tests and the board server.

### GitHub

```sh
opencode plugin add 'github:square3ang/opencode-t3-swarm#main'
```

Use `/reload` if needed. To pin a revision, replace `main` with a commit SHA.

### Local checkout (alternative)

Run `npm ci` in the directory containing `server.js`. Add this entry to `plugins` in `~/.config/opencode/opencode.jsonc`, replacing the example path with that directory:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-t3-swarm",
      "options": { "panel": true, "autoVerifier": true }
    }
  ]
}
```

Use a directory, not the `server.js` file. Global configuration makes the plugin available to workers in separate worktrees. For a single shared checkout, a project config with a relative path also works. Use `/reload` if needed.

## Run

```text
/swarm Review auth and session expiry independently. Report findings with file and line references.
/swarm status
/swarm panel
```

The first command gives the current session the coordinator protocol. Further goals in that session steer the same swarm. The coordinator names the swarm, records a plan and assigns independent units. The panel starts on `127.0.0.1` by default. Open the returned URL to see Overview, Board, Members, Graph and Raw. On a remote server the URL is local to that server.

The board opens in the coordinator's T3 Code browser regardless of the global link preference. Native T3 sessions use `preview_open`. For legacy OpenCode previews the plugin reads the local T3 session mapping and requests a one-minute `preview:operate` token to call `preview.open` on the loopback server. Use `/swarm panel` to reopen it. Outside T3, open the returned URL manually. Set `panel: false` to skip automatic startup.

While the coordinator is loaded, it checks an enabled panel every 30 seconds by default. If the server exits, it tries to restore the same URL without opening another tab. After an OpenCode restart, recovery resumes with the coordinator session. If another process took the port, the plugin opens the new URL. Completing the swarm stops the panel.

### Tool calls

| Tool | Behavior |
| --- | --- |
| `swarm` | `title`, `plan`, `add`, `status`, `models`, `model`, `channel`, `claim`, `kill`, `panel`, `complete` |
| `post_message` | Post a `body` to `main` or a topic `channel`. Address `@name`, `@all` or `@#channel`; cite a board entry as `#12`. |
| `read_board` | Read visible posts, optionally filtered by `channel`, `since`, `tail` or `mentions_only`. Advances the reader's cursor. |
| `swarm_wait` | The coordinator stays in the original user turn for board activity, completion, steering or timeout. If children already stopped, it gets `review_needed` or `ready_to_complete`. Only workers park on `waiting`. A premature coordinator exit gets at most one same-execution reminder per board revision. |

Example coordinator calls, in order:

```json
{"action":"title","title":"Login review","panel":false}
{"action":"plan","tasks":["Token validation","Session expiry"]}
{"action":"add","name":"audit","brief":"Review and cite findings. Do not edit files.","tasks":["Token validation","Session expiry"],"task_ids":[1,2]}
{"action":"channel","op":"create","channel":"auth","members":["audit-1","audit-2"]}
```

`tasks` assigns distinct slices to `audit-1` and `audit-2`. `n` repeats one brief. Use one `task_ids` entry per shard, or several for one worker. The default cap is six live workers and manually added verifiers combined; `monitor` and `narrator` have separate roles. Each add accepts at most eight shards. A failed batch reports the sessions already started. Check `status` before retrying.

- **Subagents:** `general` is the default. A coordinator can grant `allow_helpers:true` to a worker, which uses the `swarm-lead` profile and can delegate one level. The parent session's `subagent` permission still applies. Workers can kill only their own helpers. While a swarm is active, use `swarm` to add members.
- **Models:** Children inherit the parent's model and variant by default. Explicit selections are checked against the enabled chat models listed by `models`. To change a live worker's model for subsequent requests, use `{"action":"model","name":"audit-1","model":"provider/model#variant"}`. Check `status` for worker errors and quota pauses.
- **Files:** `workspace:"inherit"` shares the checkout. Declare disjoint `owned_globs`, for example `["src/auth/**"]`, or claim them with `{"action":"claim","globs":["src/auth/**"]}`. With authorization, `share` and `branch` each create an isolated OpenCode worktree for a worker. The first assignment runs through `/swarm` in the destination, so the command must be installed there. Check the returned `directory`. Review and integrate changes explicitly. Completion leaves worktrees intact.
- **Channels:** Use `create`, `subscribe`, `unsubscribe`, `list` and `archive`. Topic subscriptions filter board reads and wake feeds. The coordinator sees all topics and receives direct mentions and completion alerts. The loopback panel shows the whole swarm.
- **Verification:** Start a completion report with `[done]` on `main` to start or wake the coordinator's verifier. Reports on other topics defer automatic review unless an existing verifier can read them. Post a shareable summary on `main` in that case. `FAIL @audit-1 …` reopens that track. A leading uppercase `PASS` counts only from a verifier. A new worker update or `FAIL` invalidates it. `ready_to_complete` requires all units assigned, workers done and idle, and a fresh pass. This is a readiness signal; the coordinator can also explicitly end a run early. Set `auto_verifier:false` on `title`, `plan` or `add` for manual review.
- **Roles and limits:** Verifiers can run checks but cannot use file-edit tools. Monitors cannot edit or run a shell. Narrators can update `view.html` and `view.json` in the board directory. Tool guards and globs coordinate editors; they do not sandbox shell commands or external tools. Use OpenCode permissions for access control.
- **User decisions:** While the coordinator has an open question, status reports `awaiting_user: true` and the stall monitor pauses. Answer or dismiss the question in OpenCode. Dismissal does not grant approval.
- **Lifecycle:** The stall monitor nudges only the intended recipient, at most three times until worker, assignment or verification progress changes. `kill` interrupts one session. `complete` interrupts remaining members, stops the panel and removes board data by default. Pass `cleanup:false` to retain the board. OpenCode session history is retained.

Boards live in `~/.local/state/opencode-t3-swarm/` by default. Set `T3_SWARM_ROOT` to an absolute directory to override it.

## Cross-runtime swarms

### OpenCode coordinates AGY

Make the authenticated `agy` CLI available on the OpenCode server's `PATH`. Ask for the split explicitly:

```text
/swarm Have AGY review authentication and OpenCode review expiry. Use an AGY verifier. Report findings with evidence.
```

The coordinator can use these `swarm` calls after naming the board:

```json
{"action":"plan","tasks":["Authentication","Expiry"]}
{"action":"add","runtime":"agy","role":"verifier","name":"review","brief":"Verify the reports independently."}
{"action":"add","runtime":"agy","name":"auth","task_ids":[1],"brief":"Review authentication."}
{"action":"add","name":"expiry","task_ids":[2],"brief":"Review expiry."}
```

Omitting `runtime` selects OpenCode. A worker's `[done]` wakes the existing verifier or starts an OpenCode verifier by default. Add an AGY verifier first to select it. The plugin checks OpenCode `subagent` permission and also checks `shell` before launching the standalone AGY CLI.

### AGY coordinates OpenCode

Use a checkout of this package and an authenticated `opencode` CLI. Register the optional stdio MCP server in AGY, specifying the checkout where workers should run:

```sh
agy mcp add t3swarm node /absolute/path/to/opencode-t3-swarm/scripts/agy-mcp.mjs /absolute/path/to/workspace
```

In AGY, ask:

```text
Use t3swarm as coordinator. Plan an auth review, assign one OpenCode worker and one AGY worker, then use swarm_wait and complete after a verifier PASS.
```

One MCP connection owns one coordinator identity. Keep that connection open for the run. The four tools above operate on the plugin's board. `swarm_wait` blocks on board changes. The returned panel URL opens in a local browser. Outside T3, `runtime:"opencode"` (default) uses `opencode run --standalone` for each worker or verifier. No OpenCode coordinator runs. The workspace argument defaults to the MCP process's working directory. Disconnecting stops active CLI jobs and the panel. A new connection starts fresh.

### Cross-runtime board access

Install the OpenCode plugin and register `t3swarm` in AGY on the same machine. Both must use the same board directory. A worker can call `read_board` and `post_message` during a turn. For example, `post_message({"kind":"handoff","body":"@api I updated the schema. Please check the parser."})` publishes immediately under the worker's own name.

The coordinator watches board changes. For a running T3 worker, it batches mentions for 150 ms and sends them via `t3_thread_send` in `steer` mode. This does not interrupt a running shell command. For a worker marked idle, `auto` lets T3 steer a still-running turn or start a new one. T3 may queue a message when steering is unavailable. The swarm does not resend accepted queued messages. Unconfirmed deliveries remain unread for `swarm_wait` or the next idle wake. Verifier rechecks and standalone CLI handoffs wait for the current turn to finish. Removed members receive nothing.

Do not poll. Return final markers (`[done]`, `[blocked]`, `PASS`, `FAIL`) in the final reply only. The coordinator posts that reply once and handles verification. Without worker-side tools only the final reply is forwarded.

### CLI member behavior

For `add`, omit `model` for CLI defaults. To select an OpenCode variant from AGY, pass one string, e.g. `"model":"provider/model#variant"`. Replace each part with the actual ID. For AGY workers use the AGY model ID alone. Omit `provider` and `variant` as separate fields. CLI members never support `allow_helpers`, regardless of model or variant.

- CLI members receive the assignment, recent visible board posts and targeted wakes. Their final response posts to **main** under their own name. Keep private details out of replies. A `[done]` or `[blocked]` worker report, `FAIL @owner` or `PASS @coordinator` verifier report goes through the same board rules. Mention peers only when they should act.
- A new CLI worker turn reopens the track. A verifier recheck invalidates its previous PASS. Interrupted work needs a new mention after a plugin reload. When a prompt exceeds 120,000 bytes, the plugin shortens long board posts and marks them as truncated. Keep assignments and handoffs concise.
- `status` shows `runtime`, a stable `cli:` routing ID in `threadId`, and `conversationId` after the first successful CLI response. Mentions resume that ID via `agy --conversation` or `opencode run --session`. A busy member handles pending mentions after the current turn. Failed or mismatched results report a blocker; replace a member that lacks a conversation ID.
- Use `workspace:"inherit"` and role `worker` or `verifier`. CLI members use their own model defaults. Set `model` at add time if needed. CLI helpers, isolated worktrees and live model changes are unsupported. `kill` and `complete` terminate active CLI turns.
- CLI permissions remain in force. Verifiers use plan mode. OpenCode tool hooks cannot enforce AGY edits or globs. Use trusted workspaces and configure permissions in each runtime. No auto-approval flags are passed. Board text and assignments go to the selected CLI and its model provider.

## Verification

```sh
npm ci
npm test
npm run smoke
```

`npm test` includes the upstream regression suite, V2 plugin tests and cross-process board handoffs. `npm run smoke` starts an isolated local OpenCode server and a scripted, OpenAI-compatible model on loopback. It tests command dispatch, child sessions, board traffic, a wake, automatic verification and completion without a hosted model.

## Credits

Ported from [square3ang/pi-t3-swarm 2.3.0](https://github.com/square3ang/pi-t3-swarm/tree/8d6a3136f7c4f404c6652a87be4b24763672ffc5). Coordination and board assets derive from [opencode-swarm](https://github.com/aankekek/opencode-swarm) and Antigravity's `swarm_board`. [MIT](LICENSE).
