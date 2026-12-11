// Role, ownership, and concurrency policy guards (adapted from opencode-swarm/src/policy.ts).

import path from "node:path";

export const DEFAULT_MAX_WORKERS = 6;
export const DEFAULT_MAX_SHARDS_PER_ADD = 8;
export const MAX_AUTO_VERIFIER_SPAWNS = 3;
export const POST_RATE_LIMIT_PER_MINUTE = 60;

const VALID_ROLES = new Set(["worker", "verifier", "monitor", "narrator"]);
const VALID_WORKSPACES = new Set(["inherit", "share", "branch"]);

const WRITE_TOOLS = new Set([
  "edit",
  "write",
  "patch",
  "apply_patch",
  "multiedit",
  "multi_edit",
  "delete",
  "delete_file",
  "write_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
]);

const SHELL_TOOLS = new Set(["shell", "bash", "cmd", "powershell", "exec", "run_command"]);

const READ_ONLY_TOOL_NAMES = new Set([
  "read",
  "read_file",
  "list",
  "list_files",
  "glob",
  "grep",
  "search",
  "find",
  "view",
  "get",
  "show",
  "webfetch",
  "fetch",
  "fetch_content",
  "web_search",
  "source_check",
  "get_search_content",
  "status",
  "lsp_diagnostics",
  "read_board",
  "post_message",
  "swarm",
  "swarm_wait",
  "tool_search",
]);

const WRITE_TOOL_HINT =
  /(write|edit|patch|apply|replace|create_file|delete|remove|rename|move|mkdir|touch|upload|save)/;

function isWriteTool(toolName, input) {
  const name = String(toolName || "").trim().toLowerCase();
  if (!name || READ_ONLY_TOOL_NAMES.has(name)) return false;
  if (name === "lsp_fix") return Boolean(input && input.write === true);
  if (WRITE_TOOLS.has(name)) return true;
  return WRITE_TOOL_HINT.test(name);
}

function isShellTool(toolName) {
  const name = String(toolName || "").trim().toLowerCase();
  return SHELL_TOOLS.has(name);
}

function normalizePosix(p) {
  return String(p || "").replace(/\\/g, "/").replace(/^\.\//, "");
}

function globToRegExp(glob) {
  const g = normalizePosix(glob).trim();
  let re = "^";
  for (let i = 0; i < g.length; i++) {
    const ch = g[i];
    if (ch === "*") {
      if (g[i + 1] === "*") {
        if (g[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else if ("\\.[]{}()+-^$|".includes(ch)) {
      re += `\\${ch}`;
    } else {
      re += ch;
    }
  }
  re += "$";
  return new RegExp(re);
}

export function pathMatchesGlob(filePath, globPattern, cwd = "") {
  const pat = normalizePosix(globPattern).trim();
  if (!pat) return false;
  let candidate = normalizePosix(filePath).trim();
  if (!candidate) return false;
  if (cwd) {
    const absolute = path.resolve(cwd, candidate);
    candidate = normalizePosix(path.isAbsolute(pat) ? absolute : path.relative(cwd, absolute));
    if (candidate === ".." || candidate.startsWith("../")) return false;
  }
  return globToRegExp(pat).test(candidate);
}

function extractTargetPaths(input) {
  if (!input) return [];
  const out = [];
  const patch = typeof input === "string" ? input : input.patchText ?? input.patch ?? input.patch_text;
  if (typeof patch === "string") {
    for (const match of patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to):[ \t]*(.+)$/gm)) {
      out.push(match[1].trim());
    }
  }
  for (const key of ["path", "Path", "file", "file_path", "filePath", "target_file", "TargetFile", "destination", "to"]) {
    const v = input[key];
    if (typeof v === "string" && v.trim()) out.push(v.trim());
  }
  if (Array.isArray(input.paths)) {
    for (const v of input.paths) {
      if (typeof v === "string" && v.trim()) out.push(v.trim());
    }
  }
  return out;
}

function isInsideDir(targetPath, dir, cwd) {
  if (!dir || !targetPath) return false;
  const absTarget = path.resolve(cwd || process.cwd(), targetPath);
  const absDir = path.resolve(dir);
  return absTarget === absDir || absTarget.startsWith(absDir + path.sep);
}

export function evaluateToolCallPolicy({ state, member, toolName, input, cwd = "", swarmDir = "" }) {
  if (!state || !member || state.status !== "running") return { block: false };

  if (member.state === "killed") {
    return {
      block: true,
      reason: `[SWARM] @${member.name} is killed and cannot run '${toolName}'.`,
    };
  }
  if (toolName === "subagent") {
    return { block: true, reason: "Route swarm subagents through swarm {action:'add'} so ownership and limits apply." };
  }
  const writeCapable = isWriteTool(toolName, input);
  const shellCapable = isShellTool(toolName);
  if (!writeCapable && !shellCapable) return { block: false };

  if (member.role === "verifier") {
    if (writeCapable) {
      return {
        block: true,
        reason: `[SWARM] Blocked '${toolName}': @${member.name} (verifier) is read-only and cannot edit workspace files.`,
      };
    }
    return { block: false };
  }

  if (member.role === "monitor") {
    return {
      block: true,
      reason: `[SWARM] Blocked '${toolName}': @${member.name} (monitor) is read-only and cannot modify files or run shell commands.`,
    };
  }

  if (member.role === "narrator") {
    if (shellCapable) {
      return {
        block: true,
        reason: `[SWARM] Blocked '${toolName}': @${member.name} (narrator) cannot run shell commands.`,
      };
    }
    const targets = extractTargetPaths(input);
    const allInSwarmDir = targets.length > 0 && targets.every((t) =>
      ["view.html", "view.json"].includes(path.relative(swarmDir, path.resolve(cwd, t))),
    );
    if (!allInSwarmDir) {
      return {
        block: true,
        reason: `[SWARM] Blocked '${toolName}': @${member.name} (narrator) may only write overview files inside the swarm directory.`,
      };
    }
    return { block: false };
  }

  if (member.role === "worker" && writeCapable) {
    const targets = extractTargetPaths(input);
    if (!targets.length && member.isolation === "shared" &&
        Object.values(state.roster).some((m) => m.isolation === "shared" && m.state !== "killed" && m.ownedGlobs?.length)) {
      return { block: true, reason: `[SWARM] Cannot check '${toolName}' against owned_globs without file paths.` };
    }
    for (const target of targets) {
      if (isInsideDir(target, swarmDir, cwd)) {
        return { block: true, reason: "[SWARM] Use swarm tools to update the board." };
      }
      if (member.isolation !== "shared") continue;

      // 1. Block writes to paths claimed by another live shared-checkout worker.
      for (const peer of Object.values(state.roster)) {
        if (peer.name === member.name || peer.state === "killed" || peer.role !== "worker") continue;
        if (peer.isolation === "worktree") continue;
        for (const glob of peer.ownedGlobs || []) {
          if (pathMatchesGlob(target, glob, cwd)) {
            return {
              block: true,
              reason: `[SWARM] Blocked '${toolName}' on "${target}": path is owned by @${peer.name} (glob "${glob}"). Coordinate via post_message instead.`,
            };
          }
        }
      }

      // 2. If this worker declared owned_globs, enforce staying within them.
      if (Array.isArray(member.ownedGlobs) && member.ownedGlobs.length > 0) {
        const withinOwn = member.ownedGlobs.some((g) => pathMatchesGlob(target, g, cwd));
        if (!withinOwn) {
          return {
            block: true,
            reason: `[SWARM] Blocked '${toolName}' on "${target}": outside @${member.name}'s owned_globs (${member.ownedGlobs.join(", ")}). Claim it with swarm{action:"claim"} first.`,
          };
        }
      }
    }
  }

  return { block: false };
}

export function countWorkerSlots(state) {
  return Object.values(state.roster).filter((m) =>
    m.state !== "killed" && (m.role === "worker" || (m.role === "verifier" && !m.autoVerifier)),
  ).length;
}

export function validateAddRequest({ state, caller, role = "worker", workspace = "inherit", count = 1, maxWorkers = DEFAULT_MAX_WORKERS, maxShards = DEFAULT_MAX_SHARDS_PER_ADD }) {
  if (!caller || caller.state === "killed" || state.status !== "running") {
    return { ok: false, error: "Only active swarm members may launch subagents." };
  }
  if (!VALID_ROLES.has(role)) {
    return { ok: false, error: `Invalid role "${role}". Expected: worker | verifier | monitor | narrator.` };
  }
  if (!VALID_WORKSPACES.has(workspace)) {
    return { ok: false, error: `Invalid workspace "${workspace}". Expected: inherit | share | branch.` };
  }
  if (count < 1 || count > maxShards) {
    return { ok: false, error: `Shard count ${count} exceeds maxShardsPerAdd (${maxShards}). Batch into smaller groups.` };
  }

  // Only coordinator or depth-1 workers may spawn helpers.
  if (caller.role !== "coordinator") {
    if (caller.role !== "worker") {
      return { ok: false, error: `Role "${caller.role}" cannot spawn workers.` };
    }
    if (!caller.allowHelpers) {
      return { ok: false, error: `@${caller.name} does not have helper permission.` };
    }
    if (caller.owner !== "coordinator") {
      return { ok: false, error: `Helper @${caller.name} cannot spawn nested sub-helpers (max helper depth is 1).` };
    }
    if (role !== "worker" && role !== "verifier") {
      return { ok: false, error: `Workers may only spawn helper workers or verifiers, not "${role}".` };
    }
  }

  const liveWorkers = countWorkerSlots(state);
  if ((role === "worker" || role === "verifier") && liveWorkers + count > maxWorkers) {
    return {
      ok: false,
      error: `Live worker cap (${maxWorkers}) exceeded: currently ${liveWorkers}, adding ${count}. Kill finished workers or regroup units.`,
    };
  }

  return { ok: true };
}

export function validateKillRequest({ state, caller, targetName }) {
  const key = String(targetName || "").toLowerCase();
  const target = Object.hasOwn(state.roster, key) && state.roster[key];
  if (!target) return { ok: false, error: `Unknown worker "${targetName}".` };
  if (target.role === "coordinator") return { ok: false, error: "Cannot kill @coordinator." };
  if (target.state === "killed") return { ok: false, error: `@${key} is already killed.` };
  if (caller.role !== "coordinator" && target.owner !== caller.name) {
    return {
      ok: false,
      error: `Permission denied: @${caller.name} may only kill helpers it added (owner of @${key} is @${target.owner}).`,
    };
  }
  return { ok: true, target };
}

export function validatePostPermission({ caller }) {
  if (!caller) return { ok: false, error: "Unknown swarm member." };
  if (caller.state === "killed") return { ok: false, error: `@${caller.name} is killed and cannot post.` };
  if (caller.role === "narrator") {
    return { ok: false, error: "Narrator members never call post_message; read the board via read_board instead." };
  }
  return { ok: true };
}

export function findGlobConflicts(state, callerName, globs) {
  if (!Array.isArray(globs) || globs.length === 0) return [];
  const clean = globs.map((g) => String(g).trim()).filter(Boolean);
  const conflicts = [];
  for (const m of Object.values(state.roster)) {
    if (m.name === callerName || m.state === "killed" || m.role === "coordinator") continue;
    if (m.isolation === "worktree") continue; // Isolated worktrees don't conflict in working dir.
    for (const g of clean) {
      if ((m.ownedGlobs || []).includes(g)) {
        conflicts.push({ glob: g, owner: m.name });
      }
    }
  }
  return conflicts;
}

export function resolveIsolation(role, workspace) {
  // Read-only roles always share the parent checkout.
  if (role === "verifier" || role === "monitor" || role === "narrator") return "shared";
  return workspace === "share" || workspace === "branch" ? "worktree" : "shared";
}

