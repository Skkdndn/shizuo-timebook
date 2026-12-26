PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS daily_adjustments (
  user_id TEXT NOT NULL,
  day TEXT NOT NULL,
  delta_minutes INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, day),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_adjustments_user_day ON daily_adjustments(user_id, day);
