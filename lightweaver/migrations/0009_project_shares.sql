PRAGMA foreign_keys = ON;

-- A link an owner or worker makes so someone else can open their own copy of a
-- project. Only a SHA-256 of the token is kept, so a database read cannot
-- reveal a working link. revision is the project revision the copy starts from.
CREATE TABLE IF NOT EXISTS project_shares (
  id TEXT PRIMARY KEY NOT NULL,
  token_hash TEXT NOT NULL UNIQUE CHECK (length(token_hash) = 64),
  project_id TEXT NOT NULL REFERENCES projects(id),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  redeem_count INTEGER NOT NULL DEFAULT 0 CHECK (redeem_count >= 0)
);

-- Marks a project that was made by opening a share link. Such a copy belongs to
-- the person who opened it: it never flows back into the original, and it
-- survives the original being deleted.
ALTER TABLE projects ADD COLUMN share_id TEXT;

CREATE INDEX IF NOT EXISTS project_shares_project_idx
  ON project_shares (project_id, created_at DESC);

-- Remembers, for one Google sign-in attempt, which share link it began from.
-- Rows live as long as the sign-in challenge (10 minutes) and are removed when
-- the callback arrives. Only a share token hash is stored.
CREATE TABLE IF NOT EXISTS project_share_sign_ins (
  state_hash TEXT PRIMARY KEY NOT NULL,
  share_token_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS project_share_sign_ins_expiry_idx
  ON project_share_sign_ins (expires_at);

-- Fixed-window limit on share redemptions per account.
CREATE TABLE IF NOT EXISTS project_share_limits (
  bucket_key TEXT PRIMARY KEY NOT NULL,
  count INTEGER NOT NULL CHECK (count >= 1),
  resets_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS project_share_limits_reset_idx
  ON project_share_limits (resets_at);
