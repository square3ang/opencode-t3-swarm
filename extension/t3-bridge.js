// T3 Code MCP bridge supporting both:
// 1. Streamable HTTP MCP (`T3_MCP_URL` + `T3_MCP_BEARER_TOKEN`, used by Pi inside T3 Code)
// 2. ACP CLI fallback (`T3_ACP_MCP_NODE` / `acp-mcp-call`)
// Lets the swarm invoke T3 Code native orchestration tools programmatically
// (orchestrator_capabilities, delegate_task, t3_thread_send, task_cancel, t3_thread_read, preview_open).

import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const DEFAULT_TIMEOUT_MS = 60_000;
const MCP_PROTOCOL_VERSION = "2025-06-18";

export function extractMcpPayload(raw) {
  let parsed = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return { text: trimmed };
    }
  }
  if (!parsed || typeof parsed !== "object") return {};
  if (parsed.isError) {
    const msg =
      parsed.structuredContent?.error ||
      parsed.content?.find((c) => c?.type === "text")?.text ||
      JSON.stringify(parsed);
    throw new Error(String(msg));
  }
  if (parsed.structuredContent && typeof parsed.structuredContent === "object") {
    return parsed.structuredContent;
  }
  const textPart = Array.isArray(parsed.content)
    ? parsed.content.find((c) => c?.type === "text" && typeof c.text === "string")?.text
    : null;
  if (textPart) {
    try {
      return JSON.parse(textPart);
    } catch {
      return { text: textPart };
    }
  }
  return parsed;
}

function parseSseOrJson(body, contentType) {
  if (String(contentType || "").includes("text/event-stream")) {
    for (const rawLine of String(body || "").split(/\r?\n/)) {
      const trimmed = rawLine.startsWith("data:") ? rawLine.slice(5).trim() : "";
      if (!trimmed) continue;
      const parsed = JSON.parse(trimmed);
      if (parsed.id !== undefined || parsed.result !== undefined || parsed.error !== undefined) {
        return parsed;
      }
    }
    throw new Error("MCP SSE response had no JSON-RPC payload.");
  }
  return JSON.parse(body);
}

const httpClients = new Map();

function getHttpMcpClient(endpoint, token) {
  const key = `${endpoint}\0${token}`;
  let client = httpClients.get(key);
  if (client) return client;

  let nextId = 1;
  let sessionId;
  let connectPromise = null;

  const authHeader = token.startsWith("Bearer ") ? token : `Bearer ${token}`;

  const buildHeaders = () => {
    const headers = {
      accept: "application/json, text/event-stream",
      authorization: authHeader,
      "content-type": "application/json",
      "mcp-protocol-version": MCP_PROTOCOL_VERSION,
    };
    if (sessionId !== undefined) headers["mcp-session-id"] = sessionId;
    return headers;
  };

  const rpc = async (method, params, timeoutMs) => {
    const id = nextId++;
    const response = await fetch(endpoint, {
      method: "POST",
      headers: buildHeaders(),
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const nextSession = response.headers.get("mcp-session-id");
    if (nextSession) sessionId = nextSession;
    const body = await response.text();
    if (!response.ok) {
      const err = new Error(`MCP ${method} failed (${response.status}): ${body.slice(0, 400)}`);
      err.status = response.status;
      throw err;
    }
    if (!body) return undefined;
    const parsed = parseSseOrJson(body, response.headers.get("content-type"));
    if (parsed.error) {
      throw new Error(parsed.error.message || `MCP ${method} returned an error`);
    }
    return parsed.result;
  };

  const notify = async (method, params, timeoutMs) => {
    await fetch(endpoint, {
      method: "POST",
      headers: buildHeaders(),
      body: JSON.stringify({ jsonrpc: "2.0", method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  };

  const ensureConnected = async (timeoutMs) => {
    if (sessionId !== undefined) return;
    if (!connectPromise) {
      connectPromise = (async () => {
        await rpc(
          "initialize",
          {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: "opencode-t3-swarm", version: "2.3.0" },
          },
          timeoutMs,
        );
        await notify("notifications/initialized", {}, timeoutMs).catch(() => undefined);
      })().finally(() => {
        connectPromise = null;
      });
    }
    await connectPromise;
  };

  client = {
    async callTool(name, args, timeoutMs) {
      await ensureConnected(timeoutMs);
      try {
        return await rpc("tools/call", { name, arguments: args ?? {} }, timeoutMs);
      } catch (err) {
        if ((err?.status === 400 || err?.status === 404) && sessionId !== undefined) {
          sessionId = undefined;
          await ensureConnected(timeoutMs);
          return rpc("tools/call", { name, arguments: args ?? {} }, timeoutMs);
        }
        throw err;
      }
    },
  };

  httpClients.set(key, client);
  return client;
}

export async function invokeT3Mcp(toolName, args = {}, { env = process.env, timeoutMs = DEFAULT_TIMEOUT_MS, signal } = {}) {
  const mcpUrl = env.T3_MCP_URL;
  const mcpToken = env.T3_MCP_BEARER_TOKEN;
  if (mcpUrl && mcpToken) {
    const client = getHttpMcpClient(mcpUrl, mcpToken);
    const result = await client.callTool(toolName, args ?? {}, timeoutMs);
    return extractMcpPayload(result);
  }

  const nodeBin = env.T3_ACP_MCP_NODE;
  if (!nodeBin) {
    throw new Error(
      `Neither T3_MCP_URL/T3_MCP_BEARER_TOKEN nor T3_ACP_MCP_NODE is set; T3 Code orchestration tool "${toolName}" requires running inside T3 Code.`,
    );
  }
  const entrypoint = env.T3_ACP_MCP_ENTRYPOINT;
  const cliArgs = [
    ...(entrypoint ? [entrypoint] : []),
    "acp-mcp-call",
    toolName,
    JSON.stringify(args ?? {}),
  ];
  const { stdout } = await execFileAsync(nodeBin, cliArgs, {
    env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
    signal, timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  }).catch(error => {
    // execFile's message contains the full assignment, including private board posts.
    throw new Error(`T3 ${toolName} failed (${error.code ?? "transport error"}).`);
  });
  return extractMcpPayload(stdout);
}

export function createT3Bridge({ invoke = invokeT3Mcp, env = process.env } = {}) {
  let cachedCapabilities = null;

  return {
    getCurrentThreadId() {
      return env.T3CODE_THREAD_ID || "";
    },

    isAvailable() {
      return Boolean((env.T3_MCP_URL && env.T3_MCP_BEARER_TOKEN) || env.T3_ACP_MCP_NODE) || invoke !== invokeT3Mcp;
    },

    async getCapabilities({ refresh = false } = {}) {
      if (cachedCapabilities && !refresh) return cachedCapabilities;
      cachedCapabilities = invoke("orchestrator_capabilities", {}, { env }).catch(error => {
        cachedCapabilities = null;
        throw error;
      });
      return cachedCapabilities;
    },

    async delegateTask({ task, title, role, isolation = "shared", target, mode = "async", runtimeMode, interactionMode }) {
      const caps = await this.getCapabilities();
      if (caps.providers && target?.driverKind && !caps.providers.some(provider =>
        provider.driverKind === target.driverKind && provider.canRunChildTask &&
        (provider.providerInstanceId === caps.inheritedProviderInstanceId || provider.canRunCrossProviderChildTask))) {
        throw new Error(`T3 cannot delegate to ${target.driverKind} from this thread.`);
      }
      const payload = {
        task,
        mode,
        isolation,
        clientRequestId: `swarm-${crypto.randomUUID()}`,
      };
      if (title) payload.title = title;
      if (role) payload.role = role;
      if (target && Object.keys(target).length > 0) payload.target = target;
      if (runtimeMode) payload.runtimeMode = runtimeMode;
      if (interactionMode) payload.interactionMode = interactionMode;
      const res = await invoke("delegate_task", payload, { env });
      return {
        taskId: String(res.taskId || res.id || ""),
        childThreadId: String(res.childThreadId || res.threadId || ""),
        link: typeof res.link === "string" ? res.link : "",
        raw: res,
      };
    },

    async sendThread(threadId, message, { mode = "auto", freshContext = false } = {}) {
      const payload = {
        threadId,
        message,
        mode,
        clientRequestId: `swarm-wake-${crypto.randomUUID()}`,
      };
      if (freshContext) payload.freshContext = true;
      const res = await invoke("t3_thread_send", payload, { env });
      return {
        taskId: String(res.taskId || ""),
        threadId: String(res.threadId || threadId),
        link: typeof res.link === "string" ? res.link : "",
        raw: res,
      };
    },

    async result(threadId, taskId, runId, signal) {
      if (!taskId) throw new Error("T3 did not return a task ID.");
      // Block on the T3 run. Only read task_status after settlement, never to poll progress.
      for (;;) {
        signal.throwIfAborted();
        const wait = await invoke("t3_thread_wait", {
          threadId, ...(runId && { runId }), timeoutMs: 40000, untilDelegatedWorkSettled: true,
        }, { env, signal });
        if (wait.timedOut) continue;
        if (wait.status === "waiting") throw new Error("T3 child needs input or approval.");
        if (wait.status !== "completed") throw new Error(`T3 turn ${wait.status}`);
        const result = await invoke("task_status", { taskId }, { env, signal });
        if (result.childThreadId !== threadId || result.status !== "completed" || !result.summary?.trim() ||
            (runId && result.childRunId && result.childRunId !== runId)) throw new Error("Missing or mismatched T3 result.");
        return { id: threadId, text: result.summary.trim() };
      }
    },

    async cancelTask(taskId, reason = "Killed from swarm") {
      return invoke(
        "task_cancel",
        { taskId, reason, clientRequestId: `swarm-cancel-${crypto.randomUUID()}` },
        { env },
      );
    },

    async readThread(threadId, { limit = 10, view = "messages" } = {}) {
      return invoke("t3_thread_read", { threadId, limit, view }, { env });
    },

    async openPreviewPort(port) {
      return invoke(
        "preview_open",
        { target: { kind: "environment-port", port }, open: true },
        { env },
      );
    },
  };
}
