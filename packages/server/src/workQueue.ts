import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { getDb, type PrRow, type WorkItemRow } from "./db.js";
import { launchDetached } from "./detachedLaunch.js";
import { DURABLE_WAIT_TIMEOUT_MS } from "./timing.js";
import type { ReviewInstructionConfig } from "./providers/types.js";

const configuredHeartbeatMs = Number(process.env.REVIEWER_HEARTBEAT_MS);
const HEARTBEAT_MS =
  Number.isFinite(configuredHeartbeatMs) && configuredHeartbeatMs >= 25
    ? configuredHeartbeatMs
    : 5_000;
const configuredStaleAfterMs = Number(process.env.REVIEWER_STALE_AFTER_MS);
const STALE_AFTER_MS =
  Number.isFinite(configuredStaleAfterMs) && configuredStaleAfterMs >= 250
    ? configuredStaleAfterMs
    : 30_000;
const MAX_ATTEMPTS = 3;
const MAX_LAUNCH_ATTEMPTS = 3;
const LAUNCH_RETRY_AFTER_MS = 5_000;
const POLL_INTERVAL_MS = 250;
const FINISHED_EVENT_RETENTION_MS = 24 * 60 * 60 * 1_000;
const FINISHED_WORK_RETENTION_MS = 24 * 60 * 60 * 1_000;
const SUPERVISOR_STALE_AFTER_MS = 5_000;

export interface ReviewThreadSnapshot {
  id: number;
  path: string | null;
  line: number | null;
  summary: string;
  lastSeenSha: string;
}

export interface ReviewExecutionSnapshot {
  pr: PrRow;
  providerId: string;
  skills: string;
  config: ReviewInstructionConfig;
  openThreads: ReviewThreadSnapshot[];
  configFingerprint: string;
}

export type WorkPayload =
  | { kind: "review"; prId: number; snapshot?: ReviewExecutionSnapshot }
  | { kind: "reply"; threadId: number; message: string; headSha?: string; providerId?: string }
  | { kind: "revalidate"; threadId: number; headSha?: string; providerId?: string };

export interface EnqueuedWork {
  workId: string;
  created: boolean;
}

export interface EnqueueWorkOptions {
  beforeCreate?: () => void;
  idempotencyKey?: string;
}

export interface WorkEvent {
  type: "log" | "stdout" | "stderr";
  data: string;
}

export interface WorkEventRow {
  id: number;
  work_id: string;
  event: string;
  created_at: string;
}

function now(): string {
  return new Date().toISOString();
}

function dedupeKey(payload: WorkPayload): string {
  if (payload.kind === "review") return `review:${payload.prId}`;
  return `thread:${payload.threadId}`;
}

export function getWorkItem(workId: string): WorkItemRow | undefined {
  return getDb().prepare("SELECT * FROM work_items WHERE id = ?").get(workId) as
    | WorkItemRow
    | undefined;
}

export function listWorkItems(): WorkItemRow[] {
  return getDb()
    .prepare("SELECT * FROM work_items ORDER BY created_at DESC")
    .all() as WorkItemRow[];
}

function listActiveWorkIds(): string[] {
  return (
    getDb().prepare("SELECT id FROM work_items WHERE status IN ('queued', 'running')").all() as {
      id: string;
    }[]
  ).map((row) => row.id);
}

export function findLatestWorkItem(
  kind: WorkPayload["kind"],
  targetId: number,
): WorkItemRow | undefined {
  return getDb()
    .prepare(
      "SELECT * FROM work_items WHERE kind = ? AND target_id = ? ORDER BY created_at DESC LIMIT 1",
    )
    .get(kind, targetId) as WorkItemRow | undefined;
}

function disappearedWorkerError(work: WorkItemRow): string {
  return (
    "Reviewer worker repeatedly disappeared before completion: " +
    `${work.attempt_count} attempts each stopped heartbeating without reporting a result ` +
    `(last worker pid ${work.worker_pid ?? "unknown"}, last heartbeat ${work.heartbeat_at ?? "none"}). ` +
    "Something outside Reviewer ended the worker process; start a new review once it is fixed."
  );
}

export function reconcileInterruptedWorkItems(): number {
  const db = getDb();
  const staleBefore = new Date(Date.now() - STALE_AFTER_MS).toISOString();
  const candidates = db
    .prepare(
      `SELECT * FROM work_items
       WHERE status = 'running' AND (heartbeat_at IS NULL OR heartbeat_at < ?)`,
    )
    .all(staleBefore) as WorkItemRow[];
  let changed = 0;
  for (const work of candidates) {
    if (work.attempt_count < MAX_ATTEMPTS) {
      changed += getDb()
        .prepare(
          `UPDATE work_items
           SET status = 'queued', started_at = NULL, heartbeat_at = NULL,
               worker_token = NULL, worker_pid = NULL,
               launch_count = 0, last_launch_at = NULL,
               error = 'Worker disappeared; retrying safely.'
           WHERE id = ? AND status = 'running' AND worker_token = ?`,
        )
        .run(work.id, work.worker_token).changes;
    } else {
      changed += getDb()
        .prepare(
          `UPDATE work_items
           SET status = 'error', finished_at = ?, error = ?
           WHERE id = ? AND status = 'running' AND worker_token = ?`,
        )
        .run(now(), disappearedWorkerError(work), work.id, work.worker_token).changes;
    }
  }
  return changed;
}

export function pruneFinishedWorkEvents(retentionMs = FINISHED_EVENT_RETENTION_MS): number {
  const cutoff = new Date(Date.now() - retentionMs).toISOString();
  return getDb()
    .prepare(
      `DELETE FROM work_events
       WHERE work_id IN (
         SELECT id FROM work_items
         WHERE status IN ('done', 'error', 'cancelled') AND finished_at < ?
       )`,
    )
    .run(cutoff).changes;
}

export function pruneExpiredWorkItems(): number {
  return getDb()
    .prepare(
      `DELETE FROM work_items
       WHERE status IN ('done', 'error', 'cancelled')
         AND expires_at IS NOT NULL AND expires_at < ?`,
    )
    .run(now()).changes;
}

function operationMetadata(payload: WorkPayload): {
  targetId: number;
  headSha: string | null;
  baseSha: string | null;
  provider: string | null;
  configFingerprint: string | null;
} {
  if (payload.kind === "review") {
    return {
      targetId: payload.prId,
      headSha: payload.snapshot?.pr.head_sha ?? null,
      baseSha: payload.snapshot?.pr.base_sha ?? null,
      provider: payload.snapshot?.providerId ?? null,
      configFingerprint: payload.snapshot?.configFingerprint ?? null,
    };
  }
  return {
    targetId: payload.threadId,
    headSha: payload.headSha ?? null,
    baseSha: null,
    provider: payload.providerId ?? null,
    configFingerprint: null,
  };
}

export function enqueueWork(payload: WorkPayload, options: EnqueueWorkOptions = {}): EnqueuedWork {
  const db = getDb();
  const key = dedupeKey(payload);
  const metadata = operationMetadata(payload);
  const result = db
    .transaction(() => {
      pruneFinishedWorkEvents();
      pruneExpiredWorkItems();
      reconcileInterruptedWorkItems();
      const serializedPayload = JSON.stringify(payload);
      if (options.idempotencyKey) {
        const existing = db
          .prepare(
            `SELECT id FROM work_items
             WHERE idempotency_key = ? AND status IN ('queued', 'running', 'done')`,
          )
          .get(options.idempotencyKey) as { id: string } | undefined;
        if (existing) {
          return { workId: existing.id, created: false };
        }
      }
      const active = db
        .prepare(
          `SELECT id, payload, config_fingerprint FROM work_items
           WHERE dedupe_key = ? AND status IN ('queued', 'running')
           ORDER BY created_at DESC LIMIT 1`,
        )
        .get(key) as { id: string; payload: string; config_fingerprint: string | null } | undefined;
      if (active) {
        const sameReviewInput =
          payload.kind === "review" &&
          metadata.configFingerprint !== null &&
          active.config_fingerprint === metadata.configFingerprint;
        if (active.payload === serializedPayload || sameReviewInput) {
          return { workId: active.id, created: false };
        }
        const target =
          payload.kind === "review" ? `PR ${payload.prId}` : `Thread ${payload.threadId}`;
        throw new Error(
          `${target} already has another active Reviewer action. Wait for its task result before starting a new one.`,
        );
      }
      options.beforeCreate?.();
      const workId = randomUUID();
      db.prepare(
        `INSERT INTO work_items
           (id, kind, dedupe_key, payload, status, created_at, target_id, head_sha,
            base_sha, provider, config_fingerprint, idempotency_key, phase)
         VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, 'queued')`,
      ).run(
        workId,
        payload.kind,
        key,
        serializedPayload,
        now(),
        metadata.targetId,
        metadata.headSha,
        metadata.baseSha,
        metadata.provider,
        metadata.configFingerprint,
        options.idempotencyKey ?? null,
      );
      return { workId, created: true };
    })
    .immediate();
  ensureWorkItemRunning(result.workId);
  if (result.created) launchQueueSupervisor();
  return result;
}

export function enqueueReplyWork(
  threadId: number,
  message: string,
  headSha: string,
  options: { providerId?: string; idempotencyKey?: string } = {},
): EnqueuedWork {
  return enqueueWork(
    { kind: "reply", threadId, message, headSha, providerId: options.providerId },
    {
      idempotencyKey: options.idempotencyKey,
      beforeCreate: () => {
        const db = getDb();
        const latest = db
          .prepare(
            `SELECT author, body, head_sha
             FROM comments WHERE thread_id = ? ORDER BY id DESC LIMIT 1`,
          )
          .get(threadId) as { author: string; body: string; head_sha: string } | undefined;
        // A terminally failed reply releases its operation key for one safe
        // retry, but its user input was already persisted transactionally.
        if (latest?.author === "user" && latest.body === message && latest.head_sha === headSha) {
          return;
        }
        db.prepare(
          `INSERT INTO comments (thread_id, author, body, head_sha, kind, created_at)
             VALUES (?, 'user', ?, ?, 'normal', ?)`,
        ).run(threadId, message, headSha, now());
      },
    },
  );
}

export function setWorkPhase(workId: string, phase: string): void {
  getDb()
    .prepare("UPDATE work_items SET phase = ? WHERE id = ? AND status IN ('queued', 'running')")
    .run(phase, workId);
}

const compiledWorkerEntrypoint = fileURLToPath(new URL("./worker.js", import.meta.url));
const sourceWorkerEntrypoint = fileURLToPath(new URL("./worker.ts", import.meta.url));
const compiledSupervisorEntrypoint = fileURLToPath(new URL("./supervisor.js", import.meta.url));
const sourceSupervisorEntrypoint = fileURLToPath(new URL("./supervisor.ts", import.meta.url));
const requireFromHere = createRequire(import.meta.url);

export function resolveWorkerLaunch(
  workId: string,
  fileExists: (path: string) => boolean = existsSync,
): { command: string; args: string[] } {
  if (fileExists(compiledWorkerEntrypoint)) {
    return { command: process.execPath, args: [compiledWorkerEntrypoint, workId] };
  }
  if (fileExists(sourceWorkerEntrypoint)) {
    let tsxCli: string;
    try {
      tsxCli = requireFromHere.resolve("tsx/cli");
    } catch {
      throw new Error(
        "Reviewer source worker requires installed dependencies. Run npm install, or npm run build before starting Reviewer.",
      );
    }
    return {
      command: process.execPath,
      args: [tsxCli, sourceWorkerEntrypoint, workId],
    };
  }
  throw new Error(
    "Reviewer worker entrypoint is missing. Run npm run build before starting Reviewer.",
  );
}

export function resolveSupervisorLaunch(fileExists: (path: string) => boolean = existsSync): {
  command: string;
  args: string[];
} {
  if (fileExists(compiledSupervisorEntrypoint)) {
    return { command: process.execPath, args: [compiledSupervisorEntrypoint] };
  }
  if (fileExists(sourceSupervisorEntrypoint)) {
    let tsxCli: string;
    try {
      tsxCli = requireFromHere.resolve("tsx/cli");
    } catch {
      throw new Error("Reviewer source supervisor requires installed dependencies.");
    }
    return { command: process.execPath, args: [tsxCli, sourceSupervisorEntrypoint] };
  }
  throw new Error(
    "Reviewer supervisor entrypoint is missing. Run npm run build before starting Reviewer.",
  );
}

export function launchQueueSupervisor(): void {
  let launch: ReturnType<typeof resolveSupervisorLaunch>;
  try {
    launch = resolveSupervisorLaunch();
  } catch {
    return;
  }
  // A failed launch is not fatal: the operation's directly launched worker
  // remains authoritative, and a later recovery starts another supervisor.
  launchDetached(launch.command, launch.args);
}

function acquireSupervisorLease(token: string): boolean {
  const timestamp = now();
  const staleBefore = new Date(Date.now() - SUPERVISOR_STALE_AFTER_MS).toISOString();
  const row = getDb()
    .prepare(
      `INSERT INTO queue_supervisor_lease (id, token, heartbeat_at)
       VALUES (1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET token = excluded.token, heartbeat_at = excluded.heartbeat_at
       WHERE queue_supervisor_lease.heartbeat_at < ?
       RETURNING token`,
    )
    .get(token, timestamp, staleBefore) as { token: string } | undefined;
  return row?.token === token;
}

function heartbeatSupervisorLease(token: string): boolean {
  return (
    getDb()
      .prepare("UPDATE queue_supervisor_lease SET heartbeat_at = ? WHERE id = 1 AND token = ?")
      .run(now(), token).changes === 1
  );
}

function releaseSupervisorLease(token: string): void {
  getDb().prepare("DELETE FROM queue_supervisor_lease WHERE id = 1 AND token = ?").run(token);
}

export async function superviseWorkQueue(pollIntervalMs = 1_000): Promise<void> {
  const token = randomUUID();
  if (!acquireSupervisorLease(token)) return;
  try {
    pruneExpiredWorkItems();
    for (;;) {
      if (!heartbeatSupervisorLease(token)) return;
      reconcileInterruptedWorkItems();
      const activeIds = listActiveWorkIds();
      if (activeIds.length === 0) return;
      for (const workId of activeIds) ensureWorkItemRunningWithoutReconcile(workId);
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }
  } finally {
    releaseSupervisorLease(token);
  }
}

export function ensureWorkItemRunning(workId: string): WorkItemRow {
  const recovered = reconcileInterruptedWorkItems();
  const work = ensureWorkItemRunningWithoutReconcile(workId);
  // A disappeared worker usually took the supervisor with it. Restart one so
  // recovery does not wait for the next client call; a duplicate exits at once
  // because the supervisor lease is held.
  if (recovered > 0) launchQueueSupervisor();
  return work;
}

/** Records why a launch did not produce a worker, unless one already claimed the work. */
export function recordWorkerStartupFailure(workId: string, message: string): void {
  try {
    getDb()
      .prepare("UPDATE work_items SET error = ? WHERE id = ? AND status = 'queued'")
      .run(message, workId);
  } catch {
    // Diagnostic only: the launch-attempt limit still fails the work visibly.
  }
}

function ensureWorkItemRunningWithoutReconcile(workId: string): WorkItemRow {
  let work = getWorkItem(workId);
  if (!work) throw new Error(`Reviewer work item ${workId} not found.`);
  if (work.status === "queued") {
    const lastLaunch = work.last_launch_at ? Date.parse(work.last_launch_at) : 0;
    if (Date.now() - lastLaunch < LAUNCH_RETRY_AFTER_MS) return work;
    if (work.launch_count >= MAX_LAUNCH_ATTEMPTS) {
      getDb()
        .prepare(
          `UPDATE work_items SET status = 'error', finished_at = ?,
             error = 'Reviewer worker could not be launched after repeated launch failures.'
           WHERE id = ? AND status = 'queued'`,
        )
        .run(now(), workId);
      return getWorkItem(workId)!;
    }
    const launchAt = now();
    const reserved = getDb()
      .prepare(
        `UPDATE work_items
         SET launch_count = launch_count + 1, last_launch_at = ?
         WHERE id = ? AND status = 'queued'
           AND (last_launch_at IS NULL OR last_launch_at < ?)`,
      )
      .run(launchAt, workId, new Date(Date.now() - LAUNCH_RETRY_AFTER_MS).toISOString());
    if (reserved.changes !== 1) return getWorkItem(workId)!;
    let launch: ReturnType<typeof resolveWorkerLaunch>;
    try {
      launch = resolveWorkerLaunch(workId);
    } catch (error) {
      getDb()
        .prepare("UPDATE work_items SET status = 'error', error = ?, finished_at = ? WHERE id = ?")
        .run(error instanceof Error ? error.message : String(error), now(), workId);
      return getWorkItem(workId)!;
    }
    launchDetached(launch.command, launch.args, (message) => {
      recordWorkerStartupFailure(workId, `Reviewer worker ${message}`);
    });
    work = getWorkItem(workId)!;
  }
  return work;
}

export function appendWorkEvent(workId: string, event: WorkEvent): void {
  try {
    getDb()
      .prepare("INSERT INTO work_events (work_id, event, created_at) VALUES (?, ?, ?)")
      .run(workId, JSON.stringify(event), now());
  } catch {
    // Progress is diagnostic, never authoritative. A transient DB lock may
    // drop a line, but must not interrupt the review that produces the result.
  }
}

export function listWorkEvents(workId: string, afterId = 0): WorkEventRow[] {
  return getDb()
    .prepare("SELECT * FROM work_events WHERE work_id = ? AND id > ? ORDER BY id")
    .all(workId, afterId) as WorkEventRow[];
}

export interface ClaimedWork {
  row: WorkItemRow;
  workerToken: string;
}

export function claimWorkItem(workId: string): ClaimedWork | undefined {
  const db = getDb();
  const workerToken = randomUUID();
  const timestamp = now();
  const claimed = db
    .prepare(
      `UPDATE work_items
       SET status = 'running', phase = 'starting', started_at = ?, heartbeat_at = ?,
           worker_token = ?, worker_pid = ?, attempt_count = attempt_count + 1,
           error = NULL
       WHERE id = ? AND status = 'queued'`,
    )
    .run(timestamp, timestamp, workerToken, process.pid, workId);
  if (claimed.changes !== 1) return undefined;
  return { row: getWorkItem(workId)!, workerToken };
}

export function startWorkHeartbeat(workId: string, workerToken: string): () => void {
  const statement = getDb().prepare(
    "UPDATE work_items SET heartbeat_at = ? WHERE id = ? AND worker_token = ? AND status = 'running'",
  );
  const timer = setInterval(() => {
    try {
      statement.run(now(), workId, workerToken);
    } catch {
      // A transient SQLite lock must not kill the detached worker. If writes
      // remain unavailable past the lease window, another process fences this
      // token and the final publication below is rejected safely.
    }
  }, HEARTBEAT_MS);
  return () => clearInterval(timer);
}

export function completeWorkItem(workId: string, workerToken: string, result: unknown): void {
  const relatedId =
    typeof result === "object" && result !== null
      ? Number(
          "reviewId" in result
            ? result.reviewId
            : "actionId" in result
              ? result.actionId
              : Number.NaN,
        )
      : Number.NaN;
  const expiresAt = new Date(new Date().getTime() + FINISHED_WORK_RETENTION_MS).toISOString();
  const updated = getDb()
    .prepare(
      `UPDATE work_items
       SET status = 'done', phase = 'completed', result = ?, error = NULL,
           related_id = ?, finished_at = ?, heartbeat_at = ?, expires_at = ?
       WHERE id = ? AND worker_token = ? AND status = 'running'`,
    )
    .run(
      JSON.stringify(result),
      Number.isFinite(relatedId) ? relatedId : null,
      now(),
      now(),
      expiresAt,
      workId,
      workerToken,
    );
  if (updated.changes !== 1) throw new Error(`Work item ${workId} lost its worker lease.`);
}

export function failWorkItem(workId: string, workerToken: string, error: unknown): void {
  const expiresAt = new Date(new Date().getTime() + FINISHED_WORK_RETENTION_MS).toISOString();
  getDb()
    .prepare(
      `UPDATE work_items
       SET status = 'error', phase = 'failed', error = ?, finished_at = ?, heartbeat_at = ?,
           expires_at = ?
       WHERE id = ? AND worker_token = ? AND status = 'running'`,
    )
    .run(
      error instanceof Error ? error.message : String(error),
      now(),
      now(),
      expiresAt,
      workId,
      workerToken,
    );
}

export async function waitForWorkItem(
  workId: string,
  options: {
    signal?: AbortSignal;
    /** Null waits until completion or caller cancellation. */
    timeoutMs?: number | null;
    onEvent?: (event: WorkEvent) => void;
    onProgress?: (work: WorkItemRow) => void;
    /** Return the latest non-terminal row when the bounded wait expires. */
    returnOnTimeout?: boolean;
  } = {},
): Promise<WorkItemRow> {
  const started = Date.now();
  const timeoutMs = options.timeoutMs === undefined ? DURABLE_WAIT_TIMEOUT_MS : options.timeoutMs;
  let eventCursor = 0;
  for (;;) {
    const work = ensureWorkItemRunning(workId);
    options.onProgress?.(work);
    for (const row of listWorkEvents(workId, eventCursor)) {
      eventCursor = row.id;
      options.onEvent?.(JSON.parse(row.event) as WorkEvent);
    }
    if (work.status === "done") return work;
    if (work.status === "error" || work.status === "cancelled") {
      throw new Error(work.error ?? `Reviewer work item ${workId} failed.`);
    }
    if (timeoutMs !== null && Date.now() - started >= timeoutMs) {
      if (options.returnOnTimeout) return work;
      throw new Error(`Timed out waiting for Reviewer work item ${workId}.`);
    }
    await new Promise<void>((resolve, reject) => {
      const finish = () => {
        options.signal?.removeEventListener("abort", abort);
        resolve();
      };
      const timer = setTimeout(finish, POLL_INTERVAL_MS);
      const abort = () => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", abort);
        reject(options.signal?.reason ?? new Error("Reviewer wait cancelled."));
      };
      options.signal?.addEventListener("abort", abort, { once: true });
    });
  }
}
