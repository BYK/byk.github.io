-- Email addresses and atproto accounts that are the same person, who proved that both are theirs.
-- Private: only they can ask for it. Like `people`, this exists nowhere else.
CREATE TABLE links (
  did        TEXT PRIMARY KEY,
  person     TEXT NOT NULL UNIQUE, -- people.id, always a confirmed one
  handle     TEXT,
  created_at INTEGER NOT NULL
);
