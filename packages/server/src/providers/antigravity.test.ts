import { existsSync, readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReviewContext } from "./types.js";

const mocks = vi.hoisted(() => ({
  spawnCli: vi.fn(),
  commandExists: vi.fn(),
  loadConfig: vi.fn(),
}));

vi.mock("./spawn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./spawn.js")>()),
  spawnCli: mocks.spawnCli,
  commandExists: mocks.commandExists,
}));

vi.mock("../config.js", () => ({
  loadConfig: mocks.loadConfig,
}));

import { antigravityProvider, MAX_PROMPT_BYTES, parsePrintTimeoutMs } from "./antigravity.js";
import { CliTimeoutError } from "./spawn.js";

function reviewContext(): ReviewContext {
  return {
    cwd: "/repo",
    prTitle: "Test PR",
    prBody: "",
    prNumber: 12,
    repoSlug: "owner/repo",
    headSha: "abc123",
    baseSha: "def456",
    diff: "diff --git a/src/a.ts b/src/a.ts\n+const value = 1;\n",
    skills: "",
    config: {
      categories: ["correctness"],
      strictness: "normal",
      globalRules: "",
      repoRules: "",
      perPrRules: "",
      pathInclude: "",
      pathExclude: "",
    },
    existingOpenThreads: [],
  };
}

describe("antigravityProvider", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.loadConfig.mockReturnValue({
      provider: "antigravity",
      port: 47823,
      host: "127.0.0.1",
      repos: [],
      antigravity: undefined,
      codex: undefined,
    });
  });

  const section = (path: string, size: number) =>
    `diff --git a/${path} b/${path}\n+${"x".repeat(size)}\n`;

  it("moves what agy would cut from a long prompt to a file it can read", async () => {
    const big = section("src/big.ts", 170_000);
    let rest = "";
    let file = "";
    mocks.spawnCli.mockImplementation(async ({ args }: { args: string[] }) => {
      const prompt = args.at(-1)!;
      expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(MAX_PROMPT_BYTES);
      expect(prompt).toContain("diff --git a/src/a.ts");
      expect(prompt).toContain("- src/big.ts");
      expect(prompt).toContain('"summary"');
      file = /The rest is in (.+)/.exec(prompt)![1]!;
      rest = readFileSync(file, "utf8");
      return {
        exitCode: 0,
        stdout: '```json\n{"summary":"Fine","comments":[]}\n```',
        stderr: "",
        combinedOutput: "",
      };
    });
    const ctx = reviewContext();
    ctx.diff = section("src/a.ts", 20_000) + big;

    await antigravityProvider.review(ctx, () => {}, new AbortController().signal);

    expect(rest).toBe(big);
    expect(existsSync(file)).toBe(false);
  });

  it("refuses a prompt that stays too long instead of letting agy cut it", async () => {
    const ctx = reviewContext();
    ctx.prBody = "x".repeat(MAX_PROMPT_BYTES);
    await expect(
      antigravityProvider.review(ctx, () => {}, new AbortController().signal),
    ).rejects.toThrow("too long for agy");
    expect(mocks.spawnCli).not.toHaveBeenCalled();
  });

  it("checks availability with the agy binary", async () => {
    mocks.commandExists.mockResolvedValue(true);

    await expect(antigravityProvider.isAvailable()).resolves.toBe(true);
    expect(mocks.commandExists).toHaveBeenCalledWith("agy");
  });

  it("runs reviews through agy print mode", async () => {
    mocks.spawnCli.mockResolvedValue({
      exitCode: 0,
      stderr: "",
      stdout:
        '```json\n{"summary":"ok","comments":[{"path":"src/a.ts","line":1,"side":"RIGHT","severity":"nit","body":"Check this."}]}\n```',
    });

    const result = await antigravityProvider.review(reviewContext());

    expect(result.summary).toBe("ok");
    expect(result.comments).toHaveLength(1);
    expect(mocks.spawnCli).toHaveBeenCalledTimes(1);
    const call = mocks.spawnCli.mock.calls[0]![0];
    expect(call.cmd).toBe("agy");
    expect(call.cwd).toBe("/repo");
    expect(call.timeoutMs).toBe(16 * 60 * 1000);
    expect(call.args).toEqual([
      "--dangerously-skip-permissions",
      "--print-timeout",
      "15m",
      "--output-format",
      "json",
      "--print",
      expect.stringContaining("Test PR"),
    ]);
  });

  it("passes configured model, timeout, and sandbox flags", async () => {
    mocks.loadConfig.mockReturnValue({
      provider: "antigravity",
      port: 47823,
      host: "127.0.0.1",
      repos: [],
      antigravity: {
        model: "Gemini 3.1 Pro (High)",
        printTimeout: "45s",
        sandbox: true,
      },
      codex: undefined,
    });
    mocks.spawnCli.mockResolvedValue({ exitCode: 0, stderr: "", stdout: "done\n" });

    await antigravityProvider.reply({
      cwd: "/repo",
      prTitle: "Test PR",
      prNumber: 12,
      repoSlug: "owner/repo",
      headSha: "abc123",
      threadAnchor: { path: "src/a.ts", line: 1 },
      threadHistory: [{ author: "ai", body: "Review comment" }],
      userMessage: "Why?",
      skills: "",
    });

    expect(mocks.spawnCli.mock.calls[0]![0].timeoutMs).toBe(105_000);
    expect(mocks.spawnCli.mock.calls[0]![0].args).toEqual([
      "--dangerously-skip-permissions",
      "--print-timeout",
      "45s",
      "--output-format",
      "json",
      "--sandbox",
      "--model",
      "Gemini 3.1 Pro (High)",
      "--print",
      expect.stringContaining("Why?"),
    ]);
  });

  const envelope = (fields: object) => ({
    exitCode: 0,
    stderr: "",
    combinedOutput: "",
    stdout: JSON.stringify({ status: "SUCCESS", response: "", ...fields }),
  });

  it("reads the review out of agy's JSON and reports its token usage", async () => {
    mocks.spawnCli.mockResolvedValue(
      envelope({
        response: '```json\n{"summary":"ok","comments":[]}\n```',
        usage: { input_tokens: 40, cache_read_tokens: 60, output_tokens: 7, thinking_tokens: 5 },
      }),
    );
    const onProgress = vi.fn();

    const result = await antigravityProvider.review(reviewContext(), onProgress);

    expect(result.summary).toBe("ok");
    expect(result.rawOutput).not.toContain("SUCCESS");
    expect(onProgress).toHaveBeenCalledWith({
      type: "usage",
      usage: { inputTokens: 40, cacheWriteTokens: 0, cacheReadTokens: 60, outputTokens: 7 },
    });
  });

  it("does not accept the partial answer of a run that did not finish", async () => {
    mocks.spawnCli.mockResolvedValue(
      envelope({ status: "INTERRUPTED", response: '{"summary":"ok","comments":[]}' }),
    );

    await expect(antigravityProvider.review(reviewContext())).rejects.toThrow(
      "agy ended as INTERRUPTED",
    );
  });

  it("fails clearly when the finished run has an empty answer", async () => {
    mocks.spawnCli.mockResolvedValue(envelope({}));

    await expect(antigravityProvider.review(reviewContext())).rejects.toThrow(
      "agy produced no assistant output",
    );
  });

  it("retains the original auth error before suggesting a fix", async () => {
    const cliError = "OAuth token source expired; login required";
    mocks.spawnCli.mockResolvedValue({
      exitCode: 1,
      stderr: "",
      stdout: cliError,
      combinedOutput: cliError,
    });

    await expect(antigravityProvider.review(reviewContext())).rejects.toThrow(
      `agy exited 1\n\n${cliError}\n\nAntigravity authentication failed.`,
    );
  });

  it("fails clearly when agy exits 0 without any output", async () => {
    mocks.spawnCli.mockResolvedValue({ exitCode: 0, stderr: "", stdout: "", combinedOutput: "" });

    await expect(antigravityProvider.review(reviewContext())).rejects.toThrow(
      "agy produced no assistant output. The CLI wrote nothing to stdout or stderr.",
    );
    expect(mocks.spawnCli).toHaveBeenCalledTimes(1);
  });

  it("names a hung agy instead of reporting a bare timeout", async () => {
    mocks.spawnCli.mockRejectedValue(new CliTimeoutError("agy timed out after 960000ms"));

    await expect(antigravityProvider.review(reviewContext())).rejects.toThrow(
      "agy did not finish within 960s (--print-timeout 15m plus a grace period) and was stopped.",
    );
    expect(mocks.spawnCli).toHaveBeenCalledTimes(1);
  });

  it("parses Go-style print timeouts", () => {
    expect(parsePrintTimeoutMs("15m")).toBe(900_000);
    expect(parsePrintTimeoutMs("1h30m")).toBe(5_400_000);
    expect(parsePrintTimeoutMs("45s")).toBe(45_000);
    expect(parsePrintTimeoutMs("soon")).toBeUndefined();
    expect(parsePrintTimeoutMs("15")).toBeUndefined();
  });

  it("rejects unstructured review output instead of returning a clean review", async () => {
    mocks.spawnCli.mockResolvedValue({
      exitCode: 0,
      stderr: "",
      stdout: "No structured result",
      combinedOutput: "No structured result",
    });

    await expect(antigravityProvider.review(reviewContext())).rejects.toMatchObject({
      name: "ReviewOutputParseError",
      sessionIds: [],
    });
  });
});
