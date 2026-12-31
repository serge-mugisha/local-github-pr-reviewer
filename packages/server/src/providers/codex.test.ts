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

import { codexProvider } from "./codex.js";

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

describe("codexProvider failures", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.loadConfig.mockReturnValue({ codex: undefined });
  });

  it("retains the original auth error before suggesting a fix", async () => {
    const cliError = "401 Unauthorized: run `codex login` to continue";
    mocks.spawnCli.mockResolvedValue({
      exitCode: 1,
      stderr: cliError,
      stdout: "",
      combinedOutput: cliError,
    });

    await expect(codexProvider.review(reviewContext())).rejects.toThrow(
      `codex exited 1\n\n${cliError}\n\nCodex authentication failed.`,
    );
  });

  it("rejects unstructured review output and retains the provider session", async () => {
    mocks.spawnCli.mockResolvedValue({
      exitCode: 0,
      stderr: "",
      stdout: `${JSON.stringify({ type: "thread.started", thread_id: "codex-session" })}\n${JSON.stringify(
        {
          type: "item.completed",
          item: { type: "agent_message", text: "No structured result" },
        },
      )}\n`,
      combinedOutput: "",
    });

    await expect(codexProvider.review(reviewContext())).rejects.toMatchObject({
      name: "ReviewOutputParseError",
      sessionIds: ["codex-session"],
    });
  });
});

describe("codexProvider invocation", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.loadConfig.mockReturnValue({ codex: undefined });
  });

  it("disables the shared remote models cache for non-interactive reviews", async () => {
    mocks.spawnCli.mockResolvedValue({
      exitCode: 0,
      stderr: "",
      stdout: `${JSON.stringify({ type: "thread.started", thread_id: "session-123" })}\n${JSON.stringify(
        {
          type: "item.completed",
          item: {
            type: "agent_message",
            text: '```json\n{"summary":"Looks good.","comments":[]}\n```',
          },
        },
      )}\n`,
      combinedOutput: "",
    });

    await codexProvider.review(reviewContext());

    expect(mocks.spawnCli).toHaveBeenCalledOnce();
    expect(mocks.spawnCli.mock.calls[0]?.[0].args).toEqual(
      expect.arrayContaining(["-c", "features.remote_models=false"]),
    );
  });

  it("starts without the features a review does not use", async () => {
    mocks.spawnCli.mockResolvedValue({ exitCode: 1, stderr: "x", stdout: "", combinedOutput: "x" });

    await expect(codexProvider.review(reviewContext())).rejects.toThrow();
    const { args } = mocks.spawnCli.mock.calls[0]![0] as { args: string[] };
    for (const feature of ["apps", "plugins", "image_generation", "browser_use", "computer_use"]) {
      expect(args[args.indexOf(`features.${feature}=false`) - 1]).toBe("-c");
    }
    expect(args).toContain("--no-subagents");
    expect(args[args.indexOf("--web-search") + 1]).toBe("disabled");
    expect(args[args.indexOf("--effort") + 1]).toBe("medium");
  });

  it("passes the configured reasoning effort", async () => {
    mocks.loadConfig.mockReturnValue({ codex: { effort: "high" } });
    mocks.spawnCli.mockResolvedValue({ exitCode: 1, stderr: "x", stdout: "", combinedOutput: "x" });

    await expect(codexProvider.review(reviewContext())).rejects.toThrow();
    const { args } = mocks.spawnCli.mock.calls[0]![0] as { args: string[] };
    expect(args[args.indexOf("--effort") + 1]).toBe("high");
  });

  it("reports token usage without counting cached input twice", async () => {
    const events = [
      { type: "item.completed", item: { type: "agent_message", text: "no json" } },
      {
        type: "turn.completed",
        usage: { input_tokens: 100, cached_input_tokens: 60, output_tokens: 7 },
      },
    ];
    mocks.spawnCli.mockResolvedValue({
      exitCode: 0,
      stderr: "",
      stdout: events.map((event) => JSON.stringify(event)).join("\n"),
      combinedOutput: "",
    });
    const onProgress = vi.fn();

    await expect(codexProvider.review(reviewContext(), onProgress)).rejects.toThrow();
    expect(onProgress).toHaveBeenCalledWith({
      type: "usage",
      usage: { inputTokens: 40, cacheWriteTokens: 0, cacheReadTokens: 60, outputTokens: 7 },
    });
  });
});
