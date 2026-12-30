import { getDb } from "./db.js";
import type { ProviderProgress, ProviderRunProgress, ProviderUsage } from "./providers/types.js";

export type ProviderRunKind = "review" | "reply" | "revalidate";

/** Store what one provider run consumed. Never fails the run it measures. */
export function recordUsage(
  prId: number,
  kind: ProviderRunKind,
  provider: string,
  headSha: string,
  usage: ProviderUsage,
): void {
  try {
    getDb()
      .prepare(
        `INSERT INTO provider_runs
           (pr_id, kind, provider, model, head_sha, input_tokens, cache_write_tokens,
            cache_read_tokens, output_tokens, cost_usd, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        prId,
        kind,
        provider,
        usage.model ?? null,
        headSha,
        usage.inputTokens,
        usage.cacheWriteTokens,
        usage.cacheReadTokens,
        usage.outputTokens,
        usage.costUsd ?? null,
        new Date().toISOString(),
      );
  } catch (error) {
    console.error("[reviewer] could not record provider usage:", (error as Error).message);
  }
}

/** Record usage events and pass everything else on to the caller's listener. */
export function withUsageRecording(
  run: { prId: number; kind: ProviderRunKind; provider: string; headSha: string },
  onProgress?: ProviderProgress,
): ProviderRunProgress {
  return (event) => {
    if (event.type === "usage") {
      recordUsage(run.prId, run.kind, run.provider, run.headSha, event.usage);
    } else {
      onProgress?.(event);
    }
  };
}
