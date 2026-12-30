import type {
  Provider,
  ReviewResult,
  ReplyResult,
  RevalidateResult,
  ProviderRunProgress,
  ProviderUsage,
} from "./types.js";
import { buildReviewPrompt, buildReplyPrompt, buildRevalidatePrompt } from "./prompt.js";
import { parseReviewOutput, parseRevalidateOutput } from "./parser.js";
import { spawnCli, commandExists, formatCliFailure } from "./spawn.js";
import { loadConfig } from "../config.js";
import { homedir } from "node:os";
import { join } from "node:path";
import { readdir, rm } from "node:fs/promises";

/**
 * Runs `claude -p` inside the local working copy. The model brings its own
 * Read/Grep/Bash tools — we just hand it a prompt and a cwd.
 */

const DEFAULT_MODEL = "opus";
const DEFAULT_EFFORT = "medium";

/**
 * Keep the user's personal agent setup out of review runs. MCP servers, skills
 * and global instruction files add tens of thousands of tokens to every run and
 * a review only needs to read files and run shell commands. The reviewed
 * repository's own CLAUDE.md / AGENTS.md files still load, and so do the user's
 * permission rules.
 */
function leanLaunchArgs(): string[] {
  const settings = {
    claudeMdExcludes: [join(homedir(), ".claude", "CLAUDE.md"), join(homedir(), ".agents", "**")],
    permissions: { deny: ["Bash(git push)", "Bash(git push *)"] },
  };
  return [
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--tools",
    "Bash,Read",
    "--settings",
    JSON.stringify(settings),
  ];
}

interface ClaudeJsonResult {
  result?: string;
  is_error?: boolean;
  error?: string;
  session_id?: string;
  total_cost_usd?: number;
  modelUsage?: Record<
    string,
    {
      inputTokens?: number;
      cacheCreationInputTokens?: number;
      cacheReadInputTokens?: number;
      outputTokens?: number;
      costUSD?: number;
    }
  >;
}

/** Total over every model the run used, labelled with the most expensive one. */
function claudeUsage(parsed: ClaudeJsonResult): ProviderUsage | null {
  const models = Object.entries(parsed.modelUsage ?? {});
  if (models.length === 0) return null;
  models.sort(([, a], [, b]) => (b.costUSD ?? 0) - (a.costUSD ?? 0));
  const usage: ProviderUsage = {
    model: models[0]![0],
    inputTokens: 0,
    cacheWriteTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    costUsd: parsed.total_cost_usd,
  };
  for (const [, m] of models) {
    usage.inputTokens += m.inputTokens ?? 0;
    usage.cacheWriteTokens += m.cacheCreationInputTokens ?? 0;
    usage.cacheReadTokens += m.cacheReadInputTokens ?? 0;
    usage.outputTokens += m.outputTokens ?? 0;
  }
  return usage;
}

interface ClaudeRun {
  text: string;
  sessionIds: string[];
}

async function runClaude(
  prompt: string,
  cwd: string,
  onProgress?: ProviderRunProgress,
  signal?: AbortSignal,
): Promise<ClaudeRun> {
  onProgress?.({ type: "log", data: `[claude] running in ${cwd}\n` });
  const cfg = loadConfig().claude;
  const effort = cfg?.effort ?? DEFAULT_EFFORT;
  const args = [
    "-p",
    "--output-format",
    "json",
    "--permission-mode",
    "bypassPermissions",
    "--model",
    cfg?.model ?? DEFAULT_MODEL,
    "--effort",
    effort,
    ...leanLaunchArgs(),
  ];
  const res = await spawnCli({
    cmd: "claude",
    args,
    cwd,
    stdin: prompt,
    env: {
      // An agent session that started the reviewer may export its own effort.
      CLAUDE_CODE_EFFORT_LEVEL: effort,
      // Personal notes from past sessions are not part of a review.
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
      // Runs finish within minutes and never share a cache, so the default
      // one-hour cache only makes each write more expensive.
      CLAUDE_CODE_PROMPT_CACHE_TTL: "5m",
    },
    onProgress,
    signal,
    timeoutMs: 15 * 60 * 1000,
  });
  if (res.exitCode !== 0) {
    throw new Error(formatCliFailure("claude", res));
  }
  // With --output-format json, stdout is a JSON object containing `result`.
  // Parse first; check is_error *after* the catch so a reported error isn't
  // swallowed and mistaken for successful output.
  let parsed: ClaudeJsonResult | null = null;
  try {
    parsed = JSON.parse(res.stdout) as ClaudeJsonResult;
  } catch {
    parsed = null;
  }
  if (parsed) {
    const usage = claudeUsage(parsed);
    if (usage) onProgress?.({ type: "usage", usage });
    if (parsed.is_error) throw new Error(parsed.error || "claude reported an error");
    return {
      text: parsed.result ?? "",
      sessionIds: parsed.session_id ? [parsed.session_id] : [],
    };
  }
  // Not JSON for some reason — fall back to raw stdout (no id to track).
  if (res.stdout.trim()) return { text: res.stdout, sessionIds: [] };
  throw new Error(formatCliFailure("claude", res, "produced no parseable output"));
}

/**
 * Claude Code persists each session as
 * `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl`, where the directory
 * is the cwd with non-alphanumeric chars replaced by `-`. We check that
 * project dir first, then fall back to other dirs in case the encoding
 * differs (session ids are UUIDs, so the filename match stays unambiguous).
 */
async function deleteClaudeSessions(sessionIds: string[], cwd: string): Promise<number> {
  const wanted = new Set(sessionIds.filter(Boolean).map((id) => `${id}.jsonl`));
  if (wanted.size === 0) return 0;
  const projectsDir = join(homedir(), ".claude", "projects");
  let dirs: string[];
  try {
    dirs = (await readdir(projectsDir, { withFileTypes: true }))
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return 0; // no projects dir → nothing to clean
  }
  const preferred = cwd.replace(/[^a-zA-Z0-9]/g, "-");
  dirs.sort((a, b) => (a === preferred ? -1 : b === preferred ? 1 : 0));
  let removed = 0;
  for (const dir of dirs) {
    if (wanted.size === 0) break; // found them all
    let files: string[];
    try {
      files = await readdir(join(projectsDir, dir));
    } catch {
      continue;
    }
    for (const file of files) {
      if (!wanted.has(file)) continue;
      try {
        await rm(join(projectsDir, dir, file), { force: true });
        removed++;
        wanted.delete(file);
      } catch {
        /* best-effort */
      }
    }
  }
  return removed;
}

export const claudeProvider: Provider = {
  id: "claude",
  displayName: "Claude (CLI)",

  async isAvailable() {
    return commandExists("claude");
  },

  async review(ctx, onProgress, signal) {
    const prompt = buildReviewPrompt(ctx);
    const { text, sessionIds } = await runClaude(prompt, ctx.cwd, onProgress, signal);
    const { summary, comments } = parseReviewOutput(text, sessionIds);
    return { summary, comments, rawOutput: text, sessionIds } satisfies ReviewResult;
  },

  async reply(ctx, onProgress, signal) {
    const prompt = buildReplyPrompt(ctx);
    const { text, sessionIds } = await runClaude(prompt, ctx.cwd, onProgress, signal);
    return { body: text.trim(), rawOutput: text, sessionIds } satisfies ReplyResult;
  },

  async revalidate(ctx, onProgress, signal) {
    const prompt = buildRevalidatePrompt(ctx);
    const { text, sessionIds } = await runClaude(prompt, ctx.cwd, onProgress, signal);
    const parsed = parseRevalidateOutput(text);
    if (!parsed) {
      return {
        resolved: false,
        body: text.trim() || "Could not parse revalidation result.",
        rawOutput: text,
        sessionIds,
      };
    }
    return {
      resolved: parsed.resolved,
      body: parsed.explanation,
      rawOutput: text,
      sessionIds,
    } satisfies RevalidateResult;
  },

  async deleteSessions(sessionIds, cwd) {
    return deleteClaudeSessions(sessionIds, cwd);
  },
};
