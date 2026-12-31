import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { dataDir } from "./config.js";

let dbInstance: Database.Database | null = null;

export function getDb(): Database.Database {
  if (dbInstance) return dbInstance;
  mkdirSync(dataDir(), { recursive: true });
  const db = new Database(resolve(dataDir(), "reviewer.db"));
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  migrateDatabase(db);
  dbInstance = db;
  return db;
}

export function migrateDatabase(db: Database.Database): void {
  // UI and MCP processes can open the same database simultaneously after an
  // upgrade. An IMMEDIATE transaction serializes the check-then-ALTER steps,
  // so every later process re-reads the schema only after the winner commits.
  db.pragma("busy_timeout = 5000");
  db.transaction(() => {
    db.exec(`
    CREATE TABLE IF NOT EXISTS repos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      owner TEXT NOT NULL,
      name TEXT NOT NULL,
      local_path TEXT NOT NULL,
      reviewer_provider TEXT,
      UNIQUE(owner, name)
    );

    CREATE TABLE IF NOT EXISTS prs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      repo_id INTEGER NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
      number INTEGER NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      head_sha TEXT NOT NULL,
      base_sha TEXT NOT NULL,
      head_ref TEXT NOT NULL,
      base_ref TEXT NOT NULL,
      state TEXT NOT NULL,
      url TEXT NOT NULL,
      author TEXT,
      assignees TEXT NOT NULL DEFAULT '[]',
      review_requests TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL,
      reviewer_provider TEXT,
      UNIQUE(repo_id, number)
    );

    CREATE TABLE IF NOT EXISTS reviews (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pr_id INTEGER NOT NULL REFERENCES prs(id) ON DELETE CASCADE,
      head_sha TEXT NOT NULL,
      provider TEXT NOT NULL,
      status TEXT NOT NULL,
      summary TEXT,
      started_at TEXT NOT NULL,
      heartbeat_at TEXT,
      finished_at TEXT,
      error TEXT,
      worker_token TEXT,
      worker_pid INTEGER,
      added_threads INTEGER,
      stale_marked INTEGER,
      result TEXT
    );

    CREATE TABLE IF NOT EXISTS threads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pr_id INTEGER NOT NULL REFERENCES prs(id) ON DELETE CASCADE,
      file_path TEXT,
      line INTEGER,
      side TEXT,
      severity TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      first_seen_sha TEXT NOT NULL,
      last_seen_sha TEXT NOT NULL,
      stale INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS comments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      author TEXT NOT NULL,
      body TEXT NOT NULL,
      head_sha TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'normal',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS thread_actions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      pr_id INTEGER NOT NULL REFERENCES prs(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      input TEXT NOT NULL DEFAULT '',
      provider TEXT NOT NULL,
      status TEXT NOT NULL,
      result TEXT,
      started_at TEXT NOT NULL,
      heartbeat_at TEXT,
      finished_at TEXT,
      error TEXT,
      worker_token TEXT,
      worker_pid INTEGER
    );

    -- Durable execution envelope shared by the UI and every MCP bridge. The
    -- process accepting a request only enqueues one of these rows; a detached
    -- Reviewer worker owns the provider CLI and may outlive that request.
    CREATE TABLE IF NOT EXISTS work_items (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      dedupe_key TEXT NOT NULL,
      payload TEXT NOT NULL,
      status TEXT NOT NULL,
      result TEXT,
      error TEXT,
      created_at TEXT NOT NULL,
      started_at TEXT,
      heartbeat_at TEXT,
      finished_at TEXT,
      worker_token TEXT,
      worker_pid INTEGER,
      attempt_count INTEGER NOT NULL DEFAULT 0,
      launch_count INTEGER NOT NULL DEFAULT 0,
      last_launch_at TEXT,
      target_id INTEGER,
      head_sha TEXT,
      base_sha TEXT,
      provider TEXT,
      config_fingerprint TEXT,
      idempotency_key TEXT,
      phase TEXT NOT NULL DEFAULT 'queued',
      related_id INTEGER,
      expires_at TEXT
    );

    CREATE TABLE IF NOT EXISTS work_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      work_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
      event TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    -- Cross-process lease for the lightweight recovery supervisor. Every
    -- enqueue may launch a candidate, but only one candidate polls the queue.
    CREATE TABLE IF NOT EXISTS queue_supervisor_lease (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      token TEXT NOT NULL,
      heartbeat_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS skills (
      repo_id INTEGER PRIMARY KEY REFERENCES repos(id) ON DELETE CASCADE,
      body TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS viewed_files (
      pr_id INTEGER NOT NULL REFERENCES prs(id) ON DELETE CASCADE,
      file_path TEXT NOT NULL,
      head_sha TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (pr_id, file_path)
    );

    -- Per-PR review configuration. Absent row = inherit global defaults.
    CREATE TABLE IF NOT EXISTS pr_review_settings (
      pr_id INTEGER PRIMARY KEY REFERENCES prs(id) ON DELETE CASCADE,
      categories TEXT NOT NULL,
      strictness TEXT NOT NULL DEFAULT 'balanced',
      custom_rules TEXT NOT NULL DEFAULT '',
      path_include TEXT NOT NULL DEFAULT '',
      path_exclude TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    );

    -- Singleton (id = 1): default categories/strictness for new PRs plus
    -- custom rules applied to every review in every repo.
    CREATE TABLE IF NOT EXISTS global_review_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      categories TEXT NOT NULL,
      strictness TEXT NOT NULL DEFAULT 'balanced',
      custom_rules TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    );

    -- Named, reusable bundles of (categories + strictness + custom rules).
    CREATE TABLE IF NOT EXISTS rule_presets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      categories TEXT NOT NULL,
      strictness TEXT NOT NULL DEFAULT 'balanced',
      custom_rules TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    -- AI CLI chat sessions spawned while reviewing/replying on a PR. The
    -- provider CLIs (Claude, Antigravity, Codex) may persist a conversation per invocation in
    -- the user's home dir; we track them here so they can be deleted when the
    -- PR is purged, keeping the user's real coding sessions uncluttered.
    CREATE TABLE IF NOT EXISTS ai_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pr_id INTEGER NOT NULL REFERENCES prs(id) ON DELETE CASCADE,
      provider TEXT NOT NULL,
      session_id TEXT NOT NULL,
      cwd TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(pr_id, provider, session_id)
    );

    -- Tokens each provider run consumed, for measuring what reviews cost. No
    -- foreign key: this history must outlive the PR row, which is deleted once
    -- the PR closes. repo and pr_number say which PR it was after that.
    CREATE TABLE IF NOT EXISTS provider_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pr_id INTEGER NOT NULL,
      repo TEXT,
      pr_number INTEGER,
      kind TEXT NOT NULL,
      provider TEXT NOT NULL,
      model TEXT,
      head_sha TEXT NOT NULL,
      input_tokens INTEGER NOT NULL,
      cache_write_tokens INTEGER NOT NULL,
      cache_read_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL,
      cost_usd REAL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_threads_pr ON threads(pr_id);
    CREATE INDEX IF NOT EXISTS idx_comments_thread ON comments(thread_id);
    CREATE INDEX IF NOT EXISTS idx_thread_actions_thread ON thread_actions(thread_id);
    CREATE INDEX IF NOT EXISTS idx_work_items_status ON work_items(status);
    CREATE INDEX IF NOT EXISTS idx_work_events_work ON work_events(work_id, id);
    CREATE INDEX IF NOT EXISTS idx_prs_repo ON prs(repo_id);
    CREATE INDEX IF NOT EXISTS idx_ai_sessions_pr ON ai_sessions(pr_id);
  `);

    // The first version of provider_runs was deleted along with its PR. SQLite
    // cannot drop a foreign key in place, so copy the rows into a new table.
    if ((db.pragma("foreign_key_list(provider_runs)") as unknown[]).length > 0) {
      db.exec(`
      CREATE TABLE provider_runs_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        pr_id INTEGER NOT NULL,
        repo TEXT,
        pr_number INTEGER,
        kind TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT,
        head_sha TEXT NOT NULL,
        input_tokens INTEGER NOT NULL,
        cache_write_tokens INTEGER NOT NULL,
        cache_read_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        cost_usd REAL,
        created_at TEXT NOT NULL
      );
      INSERT INTO provider_runs_new
        (id, pr_id, repo, pr_number, kind, provider, model, head_sha, input_tokens,
         cache_write_tokens, cache_read_tokens, output_tokens, cost_usd, created_at)
      SELECT run.id, run.pr_id, repos.owner || '/' || repos.name, prs.number, run.kind,
             run.provider, run.model, run.head_sha, run.input_tokens, run.cache_write_tokens,
             run.cache_read_tokens, run.output_tokens, run.cost_usd, run.created_at
      FROM provider_runs run
      LEFT JOIN prs ON prs.id = run.pr_id
      LEFT JOIN repos ON repos.id = prs.repo_id;
      DROP TABLE provider_runs;
      ALTER TABLE provider_runs_new RENAME TO provider_runs;
      `);
    }
    db.exec("CREATE INDEX IF NOT EXISTS idx_provider_runs_pr ON provider_runs(pr_id)");

    // Older releases allowed separate MCP/UI processes to start overlapping
    // reviews for the same PR. Retire every older duplicate before installing
    // the cross-process invariant that prevents that from happening again.
    db.exec(`
    UPDATE reviews
    SET status = 'error',
        finished_at = COALESCE(finished_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        error = COALESCE(error, 'Superseded duplicate review from an older Reviewer release.')
    WHERE status = 'running'
      AND id NOT IN (
        SELECT MAX(id)
        FROM reviews
        WHERE status = 'running'
        GROUP BY pr_id
      );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_reviews_one_running_per_pr
      ON reviews(pr_id)
      WHERE status = 'running';

    CREATE UNIQUE INDEX IF NOT EXISTS idx_thread_actions_one_running_per_thread
      ON thread_actions(thread_id)
      WHERE status = 'running';

    CREATE UNIQUE INDEX IF NOT EXISTS idx_work_items_one_active_dedupe
      ON work_items(dedupe_key)
      WHERE status IN ('queued', 'running');
  `);

    const reviewColumns = db.pragma("table_info(reviews)") as { name: string }[];
    if (!reviewColumns.some((column) => column.name === "heartbeat_at")) {
      db.exec("ALTER TABLE reviews ADD COLUMN heartbeat_at TEXT");
    }
    if (!reviewColumns.some((column) => column.name === "worker_token")) {
      db.exec("ALTER TABLE reviews ADD COLUMN worker_token TEXT");
    }
    if (!reviewColumns.some((column) => column.name === "worker_pid")) {
      db.exec("ALTER TABLE reviews ADD COLUMN worker_pid INTEGER");
    }
    if (!reviewColumns.some((column) => column.name === "added_threads")) {
      db.exec("ALTER TABLE reviews ADD COLUMN added_threads INTEGER");
    }
    if (!reviewColumns.some((column) => column.name === "stale_marked")) {
      db.exec("ALTER TABLE reviews ADD COLUMN stale_marked INTEGER");
    }
    if (!reviewColumns.some((column) => column.name === "result")) {
      db.exec("ALTER TABLE reviews ADD COLUMN result TEXT");
    }

    const workColumns = db.pragma("table_info(work_items)") as { name: string }[];
    if (!workColumns.some((column) => column.name === "launch_count")) {
      db.exec("ALTER TABLE work_items ADD COLUMN launch_count INTEGER NOT NULL DEFAULT 0");
    }
    if (!workColumns.some((column) => column.name === "last_launch_at")) {
      db.exec("ALTER TABLE work_items ADD COLUMN last_launch_at TEXT");
    }
    const operationColumns = [
      ["target_id", "INTEGER"],
      ["head_sha", "TEXT"],
      ["base_sha", "TEXT"],
      ["provider", "TEXT"],
      ["config_fingerprint", "TEXT"],
      ["idempotency_key", "TEXT"],
      ["phase", "TEXT NOT NULL DEFAULT 'queued'"],
      ["related_id", "INTEGER"],
      ["expires_at", "TEXT"],
    ] as const;
    for (const [column, definition] of operationColumns) {
      if (!workColumns.some((candidate) => candidate.name === column)) {
        db.exec(`ALTER TABLE work_items ADD COLUMN ${column} ${definition}`);
      }
    }
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_work_items_idempotency
        ON work_items(idempotency_key)
        WHERE idempotency_key IS NOT NULL
          AND status IN ('queued', 'running', 'done');
      CREATE INDEX IF NOT EXISTS idx_work_items_target
        ON work_items(kind, target_id, created_at);

      UPDATE work_items
      SET target_id = CASE
        WHEN kind = 'review' THEN json_extract(payload, '$.prId')
        ELSE json_extract(payload, '$.threadId')
      END
      WHERE target_id IS NULL AND json_valid(payload);

      UPDATE work_items
      SET related_id = json_extract(result, '$.reviewId')
      WHERE kind = 'review' AND status = 'done' AND related_id IS NULL
        AND result IS NOT NULL AND json_valid(result);

      UPDATE work_items
      SET expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', finished_at, '+1 day')
      WHERE status IN ('done', 'error', 'cancelled')
        AND expires_at IS NULL AND finished_at IS NOT NULL;
    `);

    const repoColumns = db.pragma("table_info(repos)") as { name: string }[];
    if (!repoColumns.some((column) => column.name === "reviewer_provider")) {
      db.exec("ALTER TABLE repos ADD COLUMN reviewer_provider TEXT");
    }

    const prColumns = db.pragma("table_info(prs)") as { name: string }[];
    if (!prColumns.some((column) => column.name === "reviewer_provider")) {
      db.exec("ALTER TABLE prs ADD COLUMN reviewer_provider TEXT");
    }
    if (!prColumns.some((column) => column.name === "assignees")) {
      db.exec("ALTER TABLE prs ADD COLUMN assignees TEXT NOT NULL DEFAULT '[]'");
    }
    if (!prColumns.some((column) => column.name === "review_requests")) {
      db.exec("ALTER TABLE prs ADD COLUMN review_requests TEXT NOT NULL DEFAULT '[]'");
    }
    if (!prColumns.some((column) => column.name === "created_at")) {
      db.exec("ALTER TABLE prs ADD COLUMN created_at TEXT NOT NULL DEFAULT ''");
      db.exec("UPDATE prs SET created_at = updated_at WHERE created_at = ''");
    }
  }).immediate();
}

// --- Row types ---

export interface RepoRow {
  id: number;
  owner: string;
  name: string;
  local_path: string;
  reviewer_provider: string | null;
}
export interface PrRow {
  id: number;
  repo_id: number;
  number: number;
  title: string;
  body: string;
  head_sha: string;
  base_sha: string;
  head_ref: string;
  base_ref: string;
  state: string;
  url: string;
  author: string | null;
  assignees: string;
  review_requests: string;
  created_at: string;
  updated_at: string;
  reviewer_provider: string | null;
}
export interface ReviewRow {
  id: number;
  pr_id: number;
  head_sha: string;
  provider: string;
  status: string;
  summary: string | null;
  started_at: string;
  heartbeat_at: string | null;
  finished_at: string | null;
  error: string | null;
  worker_token: string | null;
  worker_pid: number | null;
  added_threads: number | null;
  stale_marked: number | null;
  result?: string | null;
}
export interface ThreadRow {
  id: number;
  pr_id: number;
  file_path: string | null;
  line: number | null;
  side: string | null;
  severity: string | null;
  status: string;
  first_seen_sha: string;
  last_seen_sha: string;
  stale: number;
  created_at: string;
}
export interface CommentRow {
  id: number;
  thread_id: number;
  author: string;
  body: string;
  head_sha: string;
  kind: string;
  created_at: string;
}
export interface ThreadActionRow {
  id: number;
  thread_id: number;
  pr_id: number;
  kind: "reply" | "revalidate";
  input: string;
  provider: string;
  status: "running" | "done" | "error";
  result: string | null;
  started_at: string;
  heartbeat_at: string | null;
  finished_at: string | null;
  error: string | null;
  worker_token: string | null;
  worker_pid: number | null;
}
export interface WorkItemRow {
  id: string;
  kind: "review" | "reply" | "revalidate";
  dedupe_key: string;
  payload: string;
  status: "queued" | "running" | "done" | "error" | "cancelled";
  result: string | null;
  error: string | null;
  created_at: string;
  started_at: string | null;
  heartbeat_at: string | null;
  finished_at: string | null;
  worker_token: string | null;
  worker_pid: number | null;
  attempt_count: number;
  launch_count: number;
  last_launch_at: string | null;
  target_id?: number | null;
  head_sha?: string | null;
  base_sha?: string | null;
  provider?: string | null;
  config_fingerprint?: string | null;
  idempotency_key?: string | null;
  phase?: string;
  related_id?: number | null;
  expires_at?: string | null;
}
export interface AiSessionRow {
  id: number;
  pr_id: number;
  provider: string;
  session_id: string;
  cwd: string;
  created_at: string;
}
export interface SkillsRow {
  repo_id: number;
  body: string;
  updated_at: string;
}
export interface ViewedFileRow {
  pr_id: number;
  file_path: string;
  head_sha: string;
  updated_at: string;
}
export interface PrReviewSettingsRow {
  pr_id: number;
  categories: string;
  strictness: string;
  custom_rules: string;
  path_include: string;
  path_exclude: string;
  updated_at: string;
}
export interface GlobalReviewSettingsRow {
  id: number;
  categories: string;
  strictness: string;
  custom_rules: string;
  updated_at: string;
}
export interface RulePresetRow {
  id: number;
  name: string;
  categories: string;
  strictness: string;
  custom_rules: string;
  created_at: string;
  updated_at: string;
}

// --- Repo upsert (driven by config.json) ---

export function syncReposFromConfig(
  repos: { owner: string; name: string; localPath: string }[],
): RepoRow[] {
  const db = getDb();
  const stmt = db.prepare(`
    INSERT INTO repos (owner, name, local_path) VALUES (?, ?, ?)
    ON CONFLICT(owner, name) DO UPDATE SET local_path = excluded.local_path
  `);
  for (const r of repos) stmt.run(r.owner, r.name, r.localPath);
  return db.prepare("SELECT * FROM repos ORDER BY owner, name").all() as RepoRow[];
}

export function listRepos(): RepoRow[] {
  return getDb().prepare("SELECT * FROM repos ORDER BY owner, name").all() as RepoRow[];
}

export function getRepo(id: number): RepoRow | undefined {
  return getDb().prepare("SELECT * FROM repos WHERE id = ?").get(id) as RepoRow | undefined;
}

export function findRepoByOwnerName(owner: string, name: string): RepoRow | undefined {
  return getDb().prepare("SELECT * FROM repos WHERE owner = ? AND name = ?").get(owner, name) as
    | RepoRow
    | undefined;
}
