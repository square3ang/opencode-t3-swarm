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
  const settings = JSON.parse(readFileSync(join(data, "client-settings.json"), "utf8"));
  if (settings.browserLinkTarget !== "app") throw new Error("Set T3's Open links in preference to the app.");
  // OpenCode's shared service has no per-session T3CODE_THREAD_ID.
  const db = new DatabaseSync(join(data, "statev2.sqlite"), { readOnly: true });
  const row = db.prepare(`SELECT thread_id FROM orchestration_v2_projection_provider_threads
    WHERE driver = 'opencode' AND json_extract(payload_json, '$.nativeThreadRef.nativeId') = ?
    ORDER BY updated_at DESC LIMIT 1`).get(sessionID);
  db.close();
  if (!row) throw new Error("No matching T3 thread for this OpenCode session.");
  const output = execFileSync(join(base, "bin", process.platform === "win32" ? "t3.exe" : "t3"),
    ["browser", "open", `http://127.0.0.1:${port}/`], {
      env: { ...process.env, T3CODE_THREAD_ID: row.thread_id }, encoding: "utf8", timeout: 10000,
    });
  if (!output.includes("Opened in T3 Code's browser")) throw new Error("T3 did not confirm an in-app preview.");
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
