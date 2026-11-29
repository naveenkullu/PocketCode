import type Database from "better-sqlite3";

export function up(database: Database.Database): void {
  database.exec(`
    ALTER TABLE workspace_changes ADD COLUMN published_at TEXT;
    ALTER TABLE workspace_changes ADD COLUMN published_commit_sha TEXT;
    ALTER TABLE repository_branches ADD COLUMN pull_request_number INTEGER;
    ALTER TABLE repository_branches ADD COLUMN pull_request_url TEXT;
    ALTER TABLE repository_branches ADD COLUMN pull_request_state TEXT;
    ALTER TABLE repository_branches ADD COLUMN pull_request_updated_at TEXT;

    CREATE TABLE workspace_publish_operations (
      id TEXT PRIMARY KEY NOT NULL,
      workspace_id TEXT NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      repository_id TEXT NOT NULL,
      branch_ref TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      expected_head_sha TEXT NOT NULL,
      proposal_ids_json TEXT NOT NULL,
      deltas_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('prepared','creating_commit','remote_ready','complete','conflict','recovery_required','failed')),
      commit_sha TEXT,
      error_code TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (workspace_id, idempotency_key)
    );
    CREATE INDEX workspace_publish_owner_idx ON workspace_publish_operations(user_id, workspace_id, created_at);
  `);
}
