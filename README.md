# OpenCode T3 Swarm

Coordinate native OpenCode V2 subagents from one session. Workers keep their own conversations, share a board and resume on mentions. OpenCode creates the child sessions, reports their results to the parent and handles interruption. No Pi installation, T3 Code service or MCP bridge is required.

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

The board opens in the coordinator's T3 Code browser regardless of the global link preference. The plugin reads the local T3 session mapping and requests a one-minute `preview:operate` token to call `preview.open` on the loopback server. Use `/swarm panel` to reopen it. Outside T3, open the returned URL manually. Set `panel: false` to skip automatic startup.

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

Boards live in `~/.local/state/opencode-t3-swarm/` by default. Set `T3_SWARM_ROOT` to an absolute directory to override it. The legacy `threadId` field in board files holds an OpenCode session ID.

## Verification

```sh
npm ci
npm test
npm run smoke
```

`npm test` includes the upstream regression suite and V2 plugin tests. The upstream MCP bridge remains a test fixture and is excluded from the runtime package. `npm run smoke` starts an isolated local OpenCode server and a scripted, OpenAI-compatible model on loopback. It tests command dispatch, child sessions, board traffic, a wake, automatic verification and completion without a hosted model.

## Credits

Ported from [square3ang/pi-t3-swarm 2.3.0](https://github.com/square3ang/pi-t3-swarm/tree/8d6a3136f7c4f404c6652a87be4b24763672ffc5). Coordination and board assets derive from [opencode-swarm](https://github.com/aankekek/opencode-swarm) and Antigravity's `swarm_board`. [MIT](LICENSE).
