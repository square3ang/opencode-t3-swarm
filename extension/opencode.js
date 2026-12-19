import { spawn } from "node:child_process";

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
    async openPreviewPort(port) {
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid board port.");
      const url = `http://127.0.0.1:${port}/`;
      const [command, ...args] = process.platform === "darwin" ? ["open", url]
        : process.platform === "win32" ? ["explorer.exe", url] : ["xdg-open", url];
      if (command === "xdg-open" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
        throw new Error(`No desktop display. Open ${url} manually.`);
      }
      await new Promise((resolve, reject) => {
        const child = spawn(command, args, { detached: true, stdio: "ignore" });
        child.once("error", reject);
        child.once("spawn", () => {
          child.unref();
          resolve();
        });
      });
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
