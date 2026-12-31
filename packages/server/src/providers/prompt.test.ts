import { describe, expect, it } from "vitest";
import { buildReviewPrompt } from "./prompt.js";
import type { ReviewContext } from "./types.js";

const ctx: ReviewContext = {
  cwd: "/tmp",
  prTitle: "PR",
  prBody: "",
  prNumber: 1,
  repoSlug: "owner/repo",
  headSha: "head",
  baseSha: "base",
  diff: "diff",
  skills: "",
  config: {
    categories: ["bugs"],
    strictness: "thorough",
    globalRules: "",
    repoRules: "",
    perPrRules: "",
    pathInclude: "",
    pathExclude: "",
  },
  existingOpenThreads: [],
};

describe("buildReviewPrompt", () => {
  it("lists settled threads with the answer and the reviewer's reply", () => {
    const point = { path: "a.ts", line: 3, finding: "Hidden button", authorAnswer: "On purpose" };
    const prompt = buildReviewPrompt({
      ...ctx,
      settledThreads: [
        { ...point, reviewerReply: "Agreed" },
        { ...point, path: null, line: null, reviewerReply: null },
      ],
    });

    expect(prompt).toContain("- a.ts:3: Hidden button\n  Author: On purpose\n  Reviewer: Agreed\n");
    expect(prompt).toContain("- (PR-level): Hidden button");
    expect(prompt).toContain("Reviewer: (did not reply)");
  });

  it("leaves the settled section out when there is nothing settled", () => {
    expect(buildReviewPrompt(ctx)).not.toContain("# Settled threads");
  });
});
