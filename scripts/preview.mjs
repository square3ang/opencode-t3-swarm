import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const [, , sessionID, port] = process.argv;
const base = process.env.T3CODE_HOME || join(homedir(), ".t3");
const data = join(base, "userdata");

try {
  if (!/^\d+$/.test(port) || +port < 1 || +port > 65535) throw new Error("Invalid panel port");
  // OpenCode's shared service has no per-session T3CODE_THREAD_ID.
  const db = new DatabaseSync(join(data, "statev2.sqlite"), { readOnly: true });
  const row = db.prepare(`SELECT thread_id FROM orchestration_v2_projection_provider_threads
    WHERE driver = 'opencode' AND json_extract(payload_json, '$.nativeThreadRef.nativeId') = ?
    ORDER BY updated_at DESC LIMIT 1`).get(sessionID);
  db.close();
  if (!row) throw new Error("No matching T3 thread for this OpenCode session.");
  // `t3 browser open` honors the global link preference and can launch an external browser.
  const { origin } = JSON.parse(readFileSync(join(data, "server-runtime.json"), "utf8"));
  const local = new URL(origin);
  if (local.protocol !== "http:" || !["127.0.0.1", "[::1]", "localhost"].includes(local.hostname)) {
    throw new Error("T3 preview requires a local server.");
  }
  const token = execFileSync(join(base, "bin", process.platform === "win32" ? "t3.exe" : "t3"),
    ["auth", "session", "issue", "--scope", "preview:operate", "--ttl", "1m", "--label", "Swarm preview", "--token-only"],
    { encoding: "utf8", timeout: 5000 }).trim();
  const response = await fetch(new URL("/api/auth/websocket-ticket/rpc", local), {
    method: "POST", headers: { Authorization: `Bearer ${token}` }, redirect: "error", signal: AbortSignal.timeout(3000),
  });
  if (!response.ok) throw new Error(`T3 preview authorization failed (${response.status}).`);
  const url = new URL("/ws?orchestrationProtocol=2", local);
  url.protocol = "ws:";
  url.searchParams.set("wsTicket", (await response.json()).ticket);
  const socket = new WebSocket(url);
  try {
    await new Promise((resolve, reject) => {
      const fail = () => reject(new Error("T3 did not confirm the in-app preview."));
      socket.onerror = socket.onclose = fail;
      socket.onopen = () => socket.send(JSON.stringify({
        _tag: "Request", id: "1", tag: "preview.open", headers: [],
        payload: { threadId: row.thread_id, url: `http://127.0.0.1:${port}/`, runtime: "server", reveal: true },
      }));
      socket.onmessage = ({ data }) => {
        try {
          const msg = JSON.parse(data);
          if (msg._tag !== "Exit" || msg.requestId !== "1") return;
          if (msg.exit._tag === "Success" && msg.exit.value.threadId === row.thread_id) resolve();
          else fail();
        } catch { fail(); }
      };
    });
  } finally {
    socket.close();
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
