-- Which card each project was last saved to, so a wiped card can be matched
-- to its project from any signed-in browser. Mirrors project.cardBinding.cardId.
ALTER TABLE projects ADD COLUMN bound_card_id TEXT;
ALTER TABLE projects ADD COLUMN bound_card_revision INTEGER;
CREATE INDEX IF NOT EXISTS projects_bound_card_idx
  ON projects (draft_owner_account_id, bound_card_id)
  WHERE bound_card_id IS NOT NULL;
