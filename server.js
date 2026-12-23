import { Plugin } from "@opencode/plugin";
import { createT3SwarmExtension } from "./extension/index.js";
import { openCodeSessions } from "./extension/opencode.js";
import { COORDINATOR_PROTOCOL } from "./extension/prompts.js";
import { delegatedThreadFor, findMemberByThreadId } from "./extension/store.js";

export default Plugin.define({
  id: "opencode-t3-swarm",
  async setup(ctx) {
    const tools = [];
    const hooks = {};
    const bridge = openCodeSessions(ctx);
    createT3SwarmExtension({
      bridge,
      autoPanel: ctx.options.panel !== false,
      autoSpawnVerifier: ctx.options.autoVerifier !== false,
    })({
      registerTool: (definition) => tools.push(definition),
      on: (name, handler) => { hooks[name] = handler; },
    });

    const cliThread = process.env.T3_SWARM_CLI_THREAD;
    const workerThreads = new Map();
    async function workerThread(sessionID, refresh = false) {
      if (cliThread?.startsWith("cli:")) return cliThread;
      if (refresh || !workerThreads.has(sessionID)) {
        const { permissions } = await ctx.session.get({ sessionID });
        workerThreads.set(sessionID, delegatedThreadFor(permissions));
      }
      return workerThreads.get(sessionID);
    }

    // The built-in general agent denies subagents. Only opted-in workers get a lead profile.
    await ctx.agent.transform((editor) => {
      editor.update("swarm-lead", (agent) => {
        agent.mode = "subagent";
        agent.hidden = true;
        agent.description = "Swarm worker authorized to delegate one level of helpers via swarm.add.";
      });
    });

    await ctx.tool.transform((editor) => {
      for (const tool of tools) {
        editor.add({
          name: tool.name,
          description: tool.description,
          input: { ...tool.parameters, additionalProperties: false },
          options: { codemode: false },
          async execute(input, call) {
            call.signal.throwIfAborted();
            const worker = await workerThread(call.sessionID, !workerThreads.get(call.sessionID));
            if (!worker) bridge.bindCall(call);
            const result = await tool.execute(call.id, input, call.signal, undefined,
              worker ? { sessionID: worker, workerPost: true } : call);
            return { content: result.content };
          },
        });
      }
    });

    await ctx.command.transform((editor) => {
      editor.add({
        name: "swarm",
        description: "Coordinate OpenCode subagents: /swarm <goal> | status | panel",
        async execute({ sessionID, prompt, delivery }) {
          const goal = prompt.text.trim();
          const active = findMemberByThreadId(sessionID);
          let text;
          if (goal === "status" || goal === "panel") {
            text = `Call swarm with {"action":"${goal}"} and report the result, including the board URL if present.`;
          } else if (!goal) {
            text = "Ask me for the swarm goal before starting any workers.";
          } else if (active && active.member.role !== "coordinator") {
            text = goal;
          } else if (active) {
            text = `Continue the current swarm. New instructions:\n${goal}`;
          } else {
            text = `${COORDINATOR_PROTOCOL}\n\n## Swarm goal\n${goal}`;
          }
          // Rewriting the command invalidates inline attachment offsets.
          const input = { ...prompt, sessionID, delivery, text };
          for (const key of ["files", "agents", "skills"]) {
            if (input[key]) input[key] = input[key].map(({ mention, ...value }) => value);
          }
          await ctx.session.prompt(input);
        },
      });
    });

    await ctx.session.hook("context", async (event) => {
      const worker = await workerThread(event.sessionID, true);
      if (worker) {
        delete event.tools.subagent;
        delete event.tools.swarm;
        event.system.push({ type: "text", text: "Use read_board, post_message and swarm_wait for the shared board. Send progress and @peer handoffs directly. Return final reports only in your final reply." });
        return;
      }
      const text = await hooks.before_agent_start(event, event);
      if (!text) return;
      event.system.push({ type: "text", text });
      delete event.tools.subagent;
    });
    await ctx.session.hook("prompt", hooks.prompt);
    await ctx.session.hook("experimental.idle", (event) => hooks.agent_end({ resume: true }, event));
    await ctx.tool.hook("execute.before", async (event) => {
      const verdict = await hooks.tool_call(event, { sessionID: await workerThread(event.sessionID) || event.sessionID, cwd: ctx.location.directory });
      if (verdict?.block) throw new Error(verdict.reason);
    });
    await ctx.tool.hook("execute.after", async (event) => {
      if (event.tool === "question") await hooks.question_end(event, event);
    });

    const controller = new AbortController();
    const types = [
      "session.execution.started", "session.execution.failed", "session.execution.interrupted",
      "session.deleted",
    ];
    const events = ctx.event.subscribe({ types, signal: controller.signal });
    const consume = async () => {
      for await (const { type, data, location } of events) {
        if (location && location.directory !== ctx.location.directory) continue;
        try {
          if (type === "session.deleted") {
            workerThreads.delete(data.sessionID);
            bridge.releaseCall(data.sessionID);
            await hooks.session_deleted({}, data);
          }
          else if (type === "session.execution.started") await hooks.agent_start({}, data);
          else {
            if (type === "session.execution.failed") {
              const errorMessage = `${data.error.status || ""} ${data.error.message}`.trim();
              await hooks.message_end({ message: { role: "assistant", stopReason: "error", errorMessage } }, data);
            }
            await hooks.agent_end({}, data);
          }
        } catch (error) {
          if (!controller.signal.aborted) console.error("Swarm lifecycle:", error.message);
        }
      }
    };
    void consume().catch((error) => {
      if (!controller.signal.aborted) console.error("Swarm event stream:", error.message);
    });
    return () => {
      controller.abort();
      hooks.session_shutdown();
    };
  },
});
