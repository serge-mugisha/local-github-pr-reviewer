import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  Provider,
  ReviewContext,
  ReviewResult,
  ReplyResult,
  RevalidateResult,
  ProviderRunProgress,
  ProviderUsage,
} from "./types.js";
import { buildReviewPrompt, buildReplyPrompt, buildRevalidatePrompt } from "./prompt.js";
import { parseReviewOutput, parseRevalidateOutput } from "./parser.js";
import { spawnCli, commandExists, formatCliFailure, CliTimeoutError } from "./spawn.js";
import { loadConfig } from "../config.js";
import { splitDiff } from "../reviewDiff.js";

/**
 * Runs `agy --print` inside the local working copy. Antigravity replaced the
 * old Gemini CLI and uses its own authenticated local app state.
 */

interface AntigravityRun {
  text: string;
  sessionIds: string[];
}

/** What `--output-format json` prints once the run ends. */
interface AntigravityEnvelope {
  status: string;
  response?: string;
  usage?: { input_tokens?: number; cache_read_tokens?: number; output_tokens?: number };
}

/** Null when stdout is not the envelope, for example plain text from an older agy. */
function parseEnvelope(stdout: string): AntigravityEnvelope | null {
  try {
    const parsed = JSON.parse(stdout) as Partial<AntigravityEnvelope> | null;
    return typeof parsed?.status === "string" ? (parsed as AntigravityEnvelope) : null;
  } catch {
    return null;
  }
}

function antigravityUsage(
  usage: NonNullable<AntigravityEnvelope["usage"]>,
  model: string | undefined,
): ProviderUsage {
  return {
    ...(model ? { model } : {}),
    // agy leaves cached tokens out of input_tokens and counts thinking in output_tokens.
    inputTokens: usage.input_tokens ?? 0,
    cacheWriteTokens: 0,
    cacheReadTokens: usage.cache_read_tokens ?? 0,
    outputTokens: usage.output_tokens ?? 0,
  };
}

function isAuthError(text: string): boolean {
  return /not logged into Antigravity|authenticat|OAuth|token source|login/i.test(text);
}

const AUTH_HELP =
  "Antigravity authentication failed. Open Antigravity or run `agy` locally, " +
  "complete login, then re-run the review.";

const DEFAULT_PRINT_TIMEOUT = "15m";
const DEFAULT_PRINT_TIMEOUT_MS = 15 * 60 * 1000;
// agy enforces its own --print-timeout; this backstop only stops a CLI that
// ignores it, so it leaves agy time to report its own timeout first.
const PRINT_TIMEOUT_GRACE_MS = 60 * 1000;
const DURATION_UNITS_MS: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 };

/** Parses a Go-style duration such as "15m", "45s" or "1h30m"; undefined if malformed. */
export function parsePrintTimeoutMs(value: string): number | undefined {
  const parts = [...value.trim().matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h)/g)];
  if (parts.length === 0 || parts.map((part) => part[0]).join("") !== value.trim())
    return undefined;
  const total = parts.reduce(
    (sum, [, amount, unit]) => sum + Number(amount) * DURATION_UNITS_MS[unit!]!,
    0,
  );
  return total > 0 ? total : undefined;
}

// agy silently cuts a prompt at about 192,000 characters (measured with 1.5.31), which
// loses the output contract at its end. Counted in bytes, so that errs on the short side.
export const MAX_PROMPT_BYTES = 180_000;

/** Review with a prompt agy reads whole: diff files that do not fit go to a temporary file. */
async function withFittingPrompt<T>(
  ctx: ReviewContext,
  run: (prompt: string) => Promise<T>,
): Promise<T> {
  const whole = buildReviewPrompt(ctx);
  if (Buffer.byteLength(whole) <= MAX_PROMPT_BYTES) return run(whole);
  const dir = await mkdtemp(join(tmpdir(), "pr-review-diff-"));
  try {
    const file = join(dir, "rest-of-diff.diff");
    const allPaths = splitDiff(ctx.diff, 0).restFiles;
    const frame = buildReviewPrompt({ ...ctx, diff: "", diffRest: { file, paths: allPaths } });
    const room = Math.max(0, MAX_PROMPT_BYTES - Buffer.byteLength(frame));
    const { diff, rest, restFiles } = splitDiff(ctx.diff, room);
    await writeFile(file, rest);
    return await run(buildReviewPrompt({ ...ctx, diff, diffRest: { file, paths: restFiles } }));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function runAntigravity(
  prompt: string,
  cwd: string,
  onProgress?: ProviderRunProgress,
  signal?: AbortSignal,
): Promise<AntigravityRun> {
  const promptBytes = Buffer.byteLength(prompt);
  if (promptBytes > MAX_PROMPT_BYTES) {
    throw new Error(
      `The prompt is too long for agy (${promptBytes} bytes, limit ${MAX_PROMPT_BYTES}), which would ` +
        "silently cut its end. Shorten the rules or description, or use another provider.",
    );
  }
  onProgress?.({ type: "log", data: `[antigravity] running in ${cwd}\n` });
  const cfg = loadConfig().antigravity;
  const printTimeout = cfg?.printTimeout ?? DEFAULT_PRINT_TIMEOUT;
  const args = [
    "--dangerously-skip-permissions",
    "--print-timeout",
    printTimeout,
    "--output-format",
    "json",
  ];
  if (cfg?.sandbox ?? false) args.push("--sandbox");
  if (cfg?.model) args.push("--model", cfg.model);
  args.push("--print", prompt);
  const timeoutMs =
    (parsePrintTimeoutMs(printTimeout) ?? DEFAULT_PRINT_TIMEOUT_MS) + PRINT_TIMEOUT_GRACE_MS;
  let res;
  try {
    res = await spawnCli({ cmd: "agy", args, cwd, onProgress, signal, timeoutMs });
  } catch (error) {
    if (!(error instanceof CliTimeoutError)) throw error;
    throw new Error(
      `agy did not finish within ${Math.round(timeoutMs / 1000)}s (--print-timeout ${printTimeout} ` +
        "plus a grace period) and was stopped. It ignored its own print timeout, so it is likely " +
        "hung; run `agy --print` by hand in this checkout to see where it stops.",
    );
  }
  const envelope = parseEnvelope(res.stdout);
  if (envelope?.usage) {
    onProgress?.({ type: "usage", usage: antigravityUsage(envelope.usage, cfg?.model) });
  }
  if (res.exitCode !== 0) {
    const failure = formatCliFailure("agy", res);
    throw new Error(isAuthError(res.combinedOutput) ? `${failure}\n\n${AUTH_HELP}` : failure);
  }
  const text = envelope ? (envelope.response ?? "") : res.stdout;
  const finished = !envelope || envelope.status === "SUCCESS";
  if (finished && text.trim()) return { text, sessionIds: [] };
  const reason = finished ? "produced no assistant output" : `ended as ${envelope?.status}`;
  const failure = formatCliFailure("agy", res, reason);
  throw new Error(isAuthError(res.combinedOutput) ? `${failure}\n\n${AUTH_HELP}` : failure);
}

export const antigravityProvider: Provider = {
  id: "antigravity",
  displayName: "Antigravity (agy)",

  async isAvailable() {
    return commandExists("agy");
  },

  async review(ctx, onProgress, signal) {
    const { text, sessionIds } = await withFittingPrompt(ctx, (prompt) =>
      runAntigravity(prompt, ctx.cwd, onProgress, signal),
    );
    const parsed = parseReviewOutput(text, sessionIds);
    return { ...parsed, rawOutput: text, sessionIds } satisfies ReviewResult;
  },

  async reply(ctx, onProgress, signal) {
    const prompt = buildReplyPrompt(ctx);
    const { text, sessionIds } = await runAntigravity(prompt, ctx.cwd, onProgress, signal);
    return { body: text.trim(), rawOutput: text, sessionIds } satisfies ReplyResult;
  },

  async revalidate(ctx, onProgress, signal) {
    const prompt = buildRevalidatePrompt(ctx);
    const { text, sessionIds } = await runAntigravity(prompt, ctx.cwd, onProgress, signal);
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

  async deleteSessions() {
    // Antigravity keeps its conversations in a shared store with no documented way
    // to delete a single one, and that store also holds unrelated user history.
    return 0;
  },
};
