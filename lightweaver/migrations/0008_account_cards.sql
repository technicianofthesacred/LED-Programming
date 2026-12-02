-- The cards each signed-in account has used, so a new computer already knows
-- them. Convenience only: nothing here authorizes a write to a card.
-- account_id is the native account id, or access:<subject> for an Access identity,
-- so it has no foreign key. Rows are only ever read and written by their own account.
CREATE TABLE IF NOT EXISTS account_cards (
  account_id TEXT NOT NULL,
  card_id TEXT NOT NULL CHECK (length(card_id) = 15 AND card_id GLOB 'lw-*'),
  name TEXT CHECK (name IS NULL OR length(name) BETWEEN 1 AND 80),
  hostname TEXT CHECK (hostname IS NULL OR length(hostname) BETWEEN 1 AND 69),
  address TEXT CHECK (address IS NULL OR length(address) BETWEEN 7 AND 15),
  firmware_version TEXT CHECK (firmware_version IS NULL OR length(firmware_version) BETWEEN 1 AND 32),
  build_number INTEGER CHECK (build_number IS NULL OR build_number > 0),
  project_id TEXT CHECK (project_id IS NULL OR length(project_id) BETWEEN 1 AND 64),
  project_title TEXT CHECK (project_title IS NULL OR length(project_title) BETWEEN 1 AND 160),
  last_seen_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (account_id, card_id)
);

CREATE INDEX IF NOT EXISTS account_cards_recent_idx
  ON account_cards (account_id, last_seen_at DESC);
