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

vi.mock("../config.js", () => ({ loadConfig: mocks.loadConfig }));

import { claudeProvider } from "./claude.js";

function reviewContext(): ReviewContext {
  return {
    cwd: "/repo",
    prTitle: "Test PR",
    prBody: "",
    prNumber: 1,
    repoSlug: "owner/repo",
    headSha: "abc123",
    baseSha: "def456",
    diff: "+change",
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

describe("claudeProvider launch", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.spawnCli.mockResolvedValue({
      exitCode: 0,
      stderr: "",
      stdout: JSON.stringify({ result: "reply", session_id: "s" }),
      combinedOutput: "",
    });
  });

  async function launch(claude?: { model?: string; effort?: string }) {
    mocks.loadConfig.mockReturnValue({ claude });
    await claudeProvider.reply({
      cwd: "/repo",
      prTitle: "Test PR",
      prNumber: 1,
      repoSlug: "owner/repo",
      headSha: "abc123",
      threadAnchor: { path: null, line: null },
      threadHistory: [],
      userMessage: "why?",
      skills: "",
    } as Parameters<typeof claudeProvider.reply>[0]);
    return mocks.spawnCli.mock.calls[0]![0] as { args: string[]; env: Record<string, string> };
  }
  const flag = (args: string[], name: string) => args[args.indexOf(name) + 1];

  it("always passes model and effort explicitly", async () => {
    const { args, env } = await launch();
    expect(flag(args, "--model")).toBe("opus");
    expect(flag(args, "--effort")).toBe("medium");
    expect(env.CLAUDE_CODE_EFFORT_LEVEL).toBe("medium");
  });

  it("uses the configured model and effort", async () => {
    const { args, env } = await launch({ model: "sonnet", effort: "high" });
    expect(flag(args, "--model")).toBe("sonnet");
    expect(flag(args, "--effort")).toBe("high");
    expect(env.CLAUDE_CODE_EFFORT_LEVEL).toBe("high");
  });

  it("leaves the personal agent setup out but keeps project instructions and deny rules", async () => {
    const { args, env } = await launch();
    expect(args).toContain("--strict-mcp-config");
    expect(args).toContain("--disable-slash-commands");
    expect(flag(args, "--tools")).toBe("Bash,Read");
    // Limiting the setting sources would also drop the user's deny rules.
    expect(args).not.toContain("--setting-sources");
    expect(args).not.toContain("--bare");
    const settings = JSON.parse(flag(args, "--settings")!);
    expect(settings.claudeMdExcludes).toHaveLength(2);
    expect(settings.claudeMdExcludes.every((p: string) => p.startsWith("/"))).toBe(true);
    expect(settings.permissions.deny).toContain("Bash(git push *)");
    expect(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");
    expect(env.CLAUDE_CODE_PROMPT_CACHE_TTL).toBe("5m");
  });
});

describe("claudeProvider usage", () => {
  it("reports usage over all models even when the output is rejected", async () => {
    vi.resetAllMocks();
    mocks.loadConfig.mockReturnValue({});
    mocks.spawnCli.mockResolvedValue({
      exitCode: 0,
      stderr: "",
      stdout: JSON.stringify({
        result: "no json here",
        total_cost_usd: 0.3,
        modelUsage: {
          small: { inputTokens: 1, outputTokens: 1, costUSD: 0.1 },
          main: {
            inputTokens: 10,
            outputTokens: 20,
            cacheReadInputTokens: 30,
            cacheCreationInputTokens: 40,
            costUSD: 0.2,
          },
        },
      }),
      combinedOutput: "",
    });
    const onProgress = vi.fn();

    await expect(claudeProvider.review(reviewContext(), onProgress)).rejects.toThrow();
    expect(onProgress).toHaveBeenCalledWith({
      type: "usage",
      usage: {
        model: "main",
        inputTokens: 11,
        cacheWriteTokens: 40,
        cacheReadTokens: 30,
        outputTokens: 21,
        costUsd: 0.3,
      },
    });
  });
});

describe("claudeProvider failures", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.loadConfig.mockReturnValue({ claude: undefined });
  });

  it("reports a full stdout-only CLI failure", async () => {
    const cliError = `Authentication expired\n${"detail".repeat(100)}`;
    mocks.spawnCli.mockResolvedValue({
      exitCode: 1,
      stderr: "",
      stdout: cliError,
      combinedOutput: cliError,
    });

    await expect(claudeProvider.review(reviewContext())).rejects.toThrow(
      `claude exited 1\n\n${cliError}`,
    );
  });

  it("rejects unstructured review output and retains the provider session", async () => {
    mocks.spawnCli.mockResolvedValue({
      exitCode: 0,
      stderr: "",
      stdout: JSON.stringify({ result: "No structured result", session_id: "claude-session" }),
      combinedOutput: "",
    });

    await expect(claudeProvider.review(reviewContext())).rejects.toMatchObject({
      name: "ReviewOutputParseError",
      sessionIds: ["claude-session"],
    });
  });
});
