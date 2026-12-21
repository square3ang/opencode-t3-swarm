import { Effect } from "effect";
import { createT3Bridge, extractMcpPayload } from "./t3-bridge.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const run = promisify(execFile);
const preview = fileURLToPath(new URL("../scripts/preview.mjs", import.meta.url));

// OpenCode V2 parentID creates a background subagent with native idle reports.
function selectedModel(input, inherited) {
  if (input.model === undefined && input.provider === undefined && input.variant === undefined) return inherited;
  const [model, suffix, ...extra] = String(input.model || "").trim().split("#");
  const slash = model.indexOf("/");
  const qualified = slash > 0 && !input.provider;
  const providerID = input.provider || (qualified ? model.slice(0, slash) : inherited?.providerID);
  const id = qualified ? model.slice(slash + 1) : model;
  const variant = input.variant || suffix;
  if (!id || !providerID || slash === 0 || extra.length || suffix === "" ||
      /\s/.test(`${providerID}${id}${variant || ""}`) || (suffix && input.variant && suffix !== input.variant)) {
    throw new Error("Specify a model as provider/model or provider/model#variant.");
  }
  return { providerID, id, ...(variant ? { variant } : {}) };
}

function modelName(model) {
  return model ? `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}` : "inherit";
}

export function openCodeSessions(ctx) {
  const { session } = ctx;
  const calls = new Map();
  const bridges = new Map();
  async function resolveModel(input, current, signal) {
    const model = selectedModel(input, current.model);
    if (model === current.model) return model;
    // OpenCode admits unavailable models and fails only on the first provider request.
    const { data } = await ctx.model.list({ types: ["chat"], location: current.location }, { signal });
    const match = data.find((m) => m.enabled && m.providerID === model.providerID && m.id === model.id);
    if (!match || (model.variant && model.variant !== "default" && !match.variants.some((v) => v.id === model.variant))) {
      throw new Error(`Unavailable chat model or variant: ${modelName(model)}. Check swarm{action:"models"}.`);
    }
    return model;
  }

  return {
    directory: ctx.location.directory,
    bindCall(call) {
      if (call.tool?.call) calls.set(call.sessionID, call.tool);
    },
    releaseCall(id) {
      calls.delete(id);
      bridges.delete(id);
    },
    async t3For(id) {
      if (!calls.has(id)) return null;
      if (bridges.has(id)) return bridges.get(id);
      // A shared server can list many T3 namespaces. Only the session's own allow rule is authoritative.
      const { permissions = [] } = await session.get({ sessionID: id });
      const matches = permissions.filter(r => r.effect === "allow" && /^t3-code-[a-f0-9]{16}_\*$/.test(r.action));
      if (!matches.length) return null;
      if (matches.length !== 1) throw new Error("Ambiguous T3 thread permissions.");
      const prefix = matches[0].action.slice(0, -1);
      const bridge = createT3Bridge({ invoke: async (name, input, { signal }) => {
        const tool = calls.get(id);
        if (!tool) throw new Error("T3 coordinator is no longer available.");
        const call = tool.call(prefix + name, input);
        const result = await (Effect.isEffect(call) ? Effect.runPromise(call, { signal }) : call);
        return result.output ?? extractMcpPayload(result);
      } });
      bridges.set(id, bridge);
      return bridge;
    },
    async authorizeT3(sessionID, target, signal) {
      await ctx.permission.assert({ sessionID, action: "subagent", resources: ["general"] }, { signal });
      const parent = await session.get({ sessionID }, { signal });
      const model = await resolveModel(target, parent, signal);
      return model && modelName(model);
    },
    async authorizeAgy(sessionID, signal, cli = true) {
      await ctx.permission.assert({ sessionID, action: "subagent", resources: ["agy"] }, { signal });
      if (cli) await ctx.permission.assert({ sessionID, action: "shell", resources: ["agy --no-server --print"] }, { signal });
    },
    async openPreviewPort(port, sessionID) {
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid board port.");
      const t3 = await this.t3For(sessionID);
      if (t3) return t3.openPreviewPort(port);
      await run("node", [preview, sessionID, String(port)], { timeout: 12000 });
    },

    async getCapabilities() {
      const { data } = await ctx.model.list({ types: ["chat"] });
      return {
        models: data.filter((m) => m.enabled).map(({ providerID, id, variants }) => ({
          providerID, id, variants: variants.map((v) => v.id),
        })),
      };
    },

    async delegateTask({ parentID, name, title, task, isolation, allowHelpers, target = {}, signal }) {
      const agent = allowHelpers ? "swarm-lead" : "general";
      const parent = await session.get({ sessionID: parentID }, { signal });
      const model = await resolveModel(target, parent, signal);
      await ctx.permission.assert({ sessionID: parentID, action: "subagent", resources: [agent] }, { signal });
      signal?.throwIfAborted();
      const child = await session.create({ parentID, title, agent, ...(model && { model }) }, { signal });
      const sessionID = child.id;
      let directory;
      const discard = async () => {
        // Only a newly allocated session whose first prompt failed admission.
        await session.remove({ sessionID });
        if (directory) await ctx.worktree.remove({ projectID: parent.projectID, directory, force: false });
      };
      try {
        if (isolation === "worktree") {
          const tree = await ctx.worktree.create({
            projectID: parent.projectID, from: ctx.location.project.directory, name: `swarm-${name}`,
          }, { signal });
          directory = tree.directory;
          // V2 ignores location in create when parentID is set. Move before the first prompt.
          await session.move({ sessionID, directory, delivery: "queue" }, { signal });
          await session.wait({ sessionID }, { signal });
          const moved = await session.get({ sessionID }, { signal });
          if (moved.location.directory !== directory) throw new Error("OpenCode did not enter the requested worktree.");
        }
        return {
          childThreadId: sessionID,
          taskId: sessionID,
          model: modelName(model),
          directory,
          async start() {
            signal?.throwIfAborted();
            const prompt = { sessionID, text: task, delivery: "queue" };
            if (!directory) return session.prompt(prompt, { signal });
            // Commands resolve at the child's location; plugin.list is pinned to the caller.
            try {
              await session.command({ ...prompt, name: "swarm" }, { signal });
            } catch (error) {
              if (signal?.aborted || error?._tag === "Tool.Error") throw error;
              throw new Error(`Cannot run /swarm in ${directory}. Check global plugin configuration: ${error.message}`);
            }
          },
          discard,
        };
      } catch (error) {
        await discard();
        throw error;
      }
    },

    async switchModel(sessionID, input, signal) {
      if (!input.model) throw new Error("model is required.");
      const model = await resolveModel(input, await session.get({ sessionID }, { signal }), signal);
      await session.switchModel({ sessionID, model }, { signal });
      return modelName(model);
    },

    async sendThread(sessionID, text) {
      await session.prompt({ sessionID, text, delivery: "queue" });
    },

    remindCoordinator(sessionID, text) {
      return session.synthetic({ sessionID, text });
    },

    cancelTask(sessionID) {
      return session.interrupt({ sessionID, resume: false });
    },
  };
}
