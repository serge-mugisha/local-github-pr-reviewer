export interface ReviewComment {
  path: string | null;
  line: number | null;
  side: "LEFT" | "RIGHT" | null;
  severity: "blocker" | "concern" | "nit" | "praise";
  body: string;
}

/** The verdict of a review on an earlier thread it was asked to re-check. */
export interface ThreadCheck {
  id: number;
  resolved: boolean;
  explanation: string;
}

export interface ThreadToRecheck {
  id: number;
  path: string | null;
  line: number | null;
  history: { author: "ai" | "user"; body: string }[];
}

/** A closed thread the author answered. Later reviews see it so they do not
 *  raise the same point again. */
export interface SettledThread {
  path: string | null;
  line: number | null;
  finding: string;
  authorAnswer: string;
  /** What the reviewer said after that answer, if anything. */
  reviewerReply: string | null;
}

export interface ReviewResult {
  summary: string;
  comments: ReviewComment[];
  threadChecks?: ThreadCheck[];
  rawOutput: string;
  /** Chat session id(s) the CLI persisted for this run, if any. Tracked so
   *  they can be deleted when the PR is purged. */
  sessionIds?: string[];
}

export interface ReviewInstructionConfig {
  categories: string[]; // enabled category keys (see reviewCatalog)
  strictness: string; // strictness key (see reviewCatalog)
  globalRules: string; // custom rules applied to every PR
  repoRules: string; // per-repo rules (the Skills page)
  perPrRules: string; // custom rules for this PR only
  pathInclude: string; // optional focus globs
  pathExclude: string; // optional ignore globs
}

export interface ReviewContext {
  cwd: string; // local working copy of the repo
  prTitle: string;
  prBody: string;
  prNumber: number;
  repoSlug: string; // owner/name
  headSha: string;
  baseSha: string;
  diff: string; // unified diff (may be chunked by caller)
  omittedFiles?: string[]; // changed generated files left out of the diff
  diffRest?: { file: string; paths: string[] }; // diff too long for the prompt, saved to a file
  skills: string; // per-repo notes/rules markdown
  config: ReviewInstructionConfig; // resolved review configuration
  existingOpenThreads: { path: string | null; line: number | null; summary: string }[];
  /** Open threads last checked on an older head; this review judges them too. */
  threadsToRecheck?: ThreadToRecheck[];
  settledThreads?: SettledThread[];
  retryFeedback?: string; // parser feedback supplied only after an invalid provider response
}

export interface ReplyContext {
  cwd: string;
  prTitle: string;
  prNumber: number;
  repoSlug: string;
  headSha: string;
  threadAnchor: { path: string | null; line: number | null };
  threadHistory: { author: "ai" | "user"; body: string }[];
  userMessage: string;
  skills: string;
}

export interface RevalidateContext {
  cwd: string;
  prTitle: string;
  prNumber: number;
  repoSlug: string;
  headSha: string;
  baseSha: string;
  threadAnchor: { path: string | null; line: number | null };
  threadHistory: { author: "ai" | "user"; body: string }[];
  skills: string;
}

export interface RevalidateResult {
  resolved: boolean;
  body: string; // explanation: why resolved, or what's still missing
  rawOutput: string;
  sessionIds?: string[];
}

export interface ReplyResult {
  body: string;
  rawOutput: string;
  sessionIds?: string[];
}

export interface ProviderProgress {
  (event: { type: "log" | "stdout" | "stderr"; data: string }): void;
}

/** Tokens one provider run consumed. `inputTokens` excludes cached tokens. */
export interface ProviderUsage {
  model?: string;
  inputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  /** API-price equivalent, when the CLI reports one. */
  costUsd?: number;
}

/** What a provider reports while it runs. Usage is an event rather than part of
 *  the result so runs whose output is rejected are counted too. */
export interface ProviderRunProgress {
  (
    event:
      | { type: "log" | "stdout" | "stderr"; data: string }
      | { type: "usage"; usage: ProviderUsage },
  ): void;
}

export interface Provider {
  id: "claude" | "antigravity" | "codex" | string;
  displayName: string;
  isAvailable(): Promise<boolean>;
  review(
    ctx: ReviewContext,
    onProgress?: ProviderRunProgress,
    signal?: AbortSignal,
  ): Promise<ReviewResult>;
  reply(
    ctx: ReplyContext,
    onProgress?: ProviderRunProgress,
    signal?: AbortSignal,
  ): Promise<ReplyResult>;
  revalidate(
    ctx: RevalidateContext,
    onProgress?: ProviderRunProgress,
    signal?: AbortSignal,
  ): Promise<RevalidateResult>;
  /** Delete the on-disk chat sessions this provider persisted for the given
   *  session ids (run in `cwd`). Returns how many sessions were removed. */
  deleteSessions?(sessionIds: string[], cwd: string): Promise<number>;
}
