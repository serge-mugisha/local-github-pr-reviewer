import { describe, it, expect } from "vitest";
import {
  buildReviewInstructions,
  buildReviewPrompt,
} from "../packages/server/src/providers/prompt.js";
import type {
  ReviewContext,
  ReviewInstructionConfig,
} from "../packages/server/src/providers/types.js";
import { DEFAULT_CATEGORIES } from "../packages/server/src/reviewCatalog.js";

function cfg(over: Partial<ReviewInstructionConfig> = {}): ReviewInstructionConfig {
  return {
    categories: [...DEFAULT_CATEGORIES],
    strictness: "balanced",
    globalRules: "",
    repoRules: "",
    perPrRules: "",
    pathInclude: "",
    pathExclude: "",
    ...over,
  };
}

describe("buildReviewInstructions", () => {
  it("lists only enabled categories, in catalog order", () => {
    const out = buildReviewInstructions(cfg({ categories: ["security", "bugs"] }));
    // Catalog order puts Bugs before Security regardless of input order.
    expect(out).toContain("1. **Bugs**");
    expect(out).toContain("2. **Security / data-integrity issues**");
    expect(out).not.toContain("**Code duplication**");
  });

  it("bans style comments by default", () => {
    const out = buildReviewInstructions(cfg());
    expect(out).toContain("Style, formatting, naming preferences");
    expect(out).toMatch(/"nit":\s+reserved/);
  });

  it("un-bans style and frees the nit severity when NITs are enabled", () => {
    const out = buildReviewInstructions(cfg({ categories: [...DEFAULT_CATEGORIES, "nits"] }));
    expect(out).not.toContain("- Style, formatting, naming preferences, import order, whitespace.");
    expect(out).toContain("opted into nits");
  });

  it("applies the selected strictness framing", () => {
    expect(buildReviewInstructions(cfg({ strictness: "minimal" }))).toContain(
      "Be extremely conservative",
    );
    expect(buildReviewInstructions(cfg({ strictness: "pedantic" }))).toContain("Be comprehensive");
  });

  it("emits a Scope block only when path filters are set", () => {
    expect(buildReviewInstructions(cfg())).not.toContain("# Scope");
    const scoped = buildReviewInstructions(
      cfg({ pathInclude: "src/auth/**", pathExclude: "*.lock" }),
    );
    expect(scoped).toContain("# Scope");
    expect(scoped).toContain("src/auth/**");
    expect(scoped).toContain("*.lock");
  });

  it("handles an empty category set without crashing", () => {
    const out = buildReviewInstructions(cfg({ categories: [] }));
    expect(out).toContain("no categories selected");
  });
});

describe("buildReviewPrompt", () => {
  it("states the strict output envelope required by the fail-closed parser", () => {
    const context: ReviewContext = {
      cwd: "/repo",
      prTitle: "Test PR",
      prBody: "",
      prNumber: 1,
      repoSlug: "owner/repo",
      headSha: "head",
      baseSha: "base",
      diff: "+change",
      skills: "",
      config: cfg(),
      existingOpenThreads: [],
    };

    const out = buildReviewPrompt(context);
    expect(out).toContain("Both top-level keys are required");
    expect(out).toContain('"summary" must be a non-empty paragraph');
    expect(out).toContain('return an empty "comments" array');
  });

  it("adds parser feedback to a retry prompt", () => {
    const context: ReviewContext = {
      cwd: "/repo",
      prTitle: "Test PR",
      prBody: "",
      prNumber: 1,
      repoSlug: "owner/repo",
      headSha: "head",
      baseSha: "base",
      diff: "+change",
      skills: "",
      config: cfg(),
      existingOpenThreads: [],
      retryFeedback: "AI reviewer returned malformed JSON.",
    };

    const out = buildReviewPrompt(context);
    expect(out).toContain("# Previous response was rejected");
    expect(out).toContain("AI reviewer returned malformed JSON.");
    expect(out).toContain("Return a corrected final JSON envelope");
  });

  it("asks for a verdict on earlier threads only when there are any", () => {
    const context: ReviewContext = {
      cwd: "/tmp/repo",
      prTitle: "T",
      prBody: "",
      prNumber: 1,
      repoSlug: "a/b",
      headSha: "h",
      baseSha: "b",
      diff: "",
      skills: "",
      config: cfg(),
      existingOpenThreads: [],
    };
    expect(buildReviewPrompt(context)).not.toContain("threadChecks");

    const out = buildReviewPrompt({
      ...context,
      threadsToRecheck: [
        { id: 7, path: "src/a.ts", line: 3, history: [{ author: "ai", body: "Leaks" }] },
      ],
    });
    expect(out).toContain("## Thread 7: src/a.ts:3");
    expect(out).toContain("**ai:** Leaks");
    expect(out).toContain("for each of these thread ids:\n7.");
    // One whole example object: a model once dropped the summary when it was missing here.
    expect(out.slice(out.lastIndexOf('"summary"'))).toContain('"threadChecks"');
  });
});
