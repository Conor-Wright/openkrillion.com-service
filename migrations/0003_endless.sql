-- Endless mode: practice-style runs that never use the fixed seven-prompt day
-- and end on the third strike. Kept as mode='practice' (the mode column has a
-- CHECK constraint SQLite cannot alter), so endless runs never count towards
-- daily population statistics.
ALTER TABLE runs ADD COLUMN endless INTEGER NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS run_prompts (
  run_id TEXT NOT NULL REFERENCES runs(id),
  round INTEGER NOT NULL,
  src TEXT NOT NULL,
  pid TEXT NOT NULL,
  text TEXT NOT NULL,
  PRIMARY KEY(run_id,round)
);
