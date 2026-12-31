-- The owner's standard.site documents that comments are attached to, and where each one is.
CREATE TABLE documents (
  uri        TEXT PRIMARY KEY,
  url        TEXT NOT NULL,
  checked_at INTEGER NOT NULL
);
