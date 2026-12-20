// One stdio connection owns one coordinator. All tools run in the plugin's normal extension.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { createInterface } from "node:readline";
import { createT3SwarmExtension } from "../extension/index.js";

// AGY may inherit the coordinator's MCP configuration in headless worker sessions.
if (process.env.T3_SWARM_CLI_THREAD) process.exit(0);

const directory = fs.realpathSync(process.argv[2] || process.cwd());
if (!fs.statSync(directory).isDirectory()) throw new Error("Expected a workspace directory.");
const sessionID = `agy:${randomUUID()}`;
const tools = new Map();
const hooks = {};
const pending = new Map();
createT3SwarmExtension({
  bridge: {
    coordinatorRuntime: "agy", directory,
    async getCapabilities() { return { runtimes: ["opencode", "agy"], models: "CLI defaults or specify model on add" }; },
  },
})({
  registerTool(tool) { tools.set(tool.name, tool); },
  on(name, handler) { hooks[name] = handler; },
});

function valid(schema, value) {
  if (schema.enum && !schema.enum.includes(value)) return false;
  if (schema.type === "array") return Array.isArray(value) && value.every(item => valid(schema.items, item));
  if (schema.type === "integer") return Number.isInteger(value) &&
    value >= (schema.minimum ?? -Infinity) && value <= (schema.maximum ?? Infinity);
  if (schema.type === "object") return value && typeof value === "object" && !Array.isArray(value) &&
    (schema.required || []).every(key => Object.hasOwn(value, key)) &&
    Object.entries(value).every(([key, item]) => Object.hasOwn(schema.properties, key) && valid(schema.properties[key], item));
  return typeof value === schema.type;
}

function reply(id, payload) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...payload })}\n`);
}

async function handle(line) {
  let request;
  try { request = JSON.parse(line); } catch {
    return reply(null, { error: { code: -32700, message: "Invalid JSON" } });
  }
  if (request?.jsonrpc !== "2.0" || typeof request.method !== "string") {
    return reply(null, { error: { code: -32600, message: "Invalid request" } });
  }
  const { method, id, params } = request;
  if (id === undefined) {
    if (method === "notifications/cancelled") pending.get(params?.requestId)?.abort();
    return;
  }
  if (method === "initialize") return reply(id, { result: {
    protocolVersion: ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"].includes(params?.protocolVersion)
      ? params.protocolVersion : "2025-06-18",
    capabilities: { tools: {} }, serverInfo: { name: "opencode-t3-swarm", version: "2.3.0" },
    instructions: `You are the sole coordinator in ${directory}. Use swarm title and plan, then add shared workers (default opencode; runtime agy optional). Use swarm_wait, never poll. Read reports, resolve blockers and complete after verified PASS. Use kill or complete to cancel.`,
  } });
  if (method === "ping") return reply(id, { result: {} });
  if (method === "tools/list") return reply(id, { result: {
    tools: Array.from(tools.values(), ({ name, description, parameters }) =>
      ({ name, description, inputSchema: { ...parameters, additionalProperties: false } })),
  } });
  if (method !== "tools/call") return reply(id, { error: { code: -32601, message: "Method not found" } });
  const tool = tools.get(params?.name);
  const input = params?.arguments ?? {};
  if (!tool || !valid(tool.parameters, input) || pending.has(id)) {
    return reply(id, { error: { code: -32602, message: "Invalid tool, arguments or duplicate request ID" } });
  }
  const controller = new AbortController();
  pending.set(id, controller);
  try {
    const result = await tool.execute(id, input, controller.signal, undefined, { sessionID });
    reply(id, { result: { content: result.content, isError: Boolean(result.isError) } });
  } catch (error) {
    reply(id, { error: { code: -32603, message: error.message } });
  } finally {
    pending.delete(id);
  }
}

const lines = createInterface({ input: process.stdin });
lines.on("line", line => void handle(line));
lines.once("close", () => {
  for (const controller of pending.values()) controller.abort();
  hooks.session_shutdown();
  hooks.session_deleted({}, { sessionID });
  process.stdin.destroy();
});
process.once("SIGINT", () => lines.close());
process.once("SIGTERM", () => lines.close());
