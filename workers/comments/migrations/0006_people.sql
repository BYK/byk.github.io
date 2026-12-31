-- People who comment with an email address. Unlike the rest of this database, what they write
-- exists nowhere else, so `comments` and `people` are no longer safe to empty.
CREATE TABLE people (
  id         TEXT PRIMARY KEY,           -- our own address for them, which is public
  email      TEXT NOT NULL,              -- lower case, never shown
  confirmed  INTEGER NOT NULL,           -- an address has one person for its owner, one for anybody else
  muted      INTEGER NOT NULL DEFAULT 0, -- its owner asked us not to use it
  emailed_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  UNIQUE (email, confirmed)
);
ALTER TABLE comments ADD COLUMN name TEXT;

-- See tokens.ts.
CREATE TABLE tokens (
  hash       TEXT PRIMARY KEY,
  kind       TEXT NOT NULL,
  data       TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX tokens_expires ON tokens (expires_at);

-- The same table, now also with "show" for a single comment.
CREATE TABLE decisions_new (
  uri    TEXT PRIMARY KEY,
  action TEXT NOT NULL CHECK (action IN ('trust', 'block', 'hide', 'show')),
  target TEXT NOT NULL
);
INSERT INTO decisions_new SELECT uri, action, target FROM decisions;
DROP TABLE decisions;
ALTER TABLE decisions_new RENAME TO decisions;
CREATE INDEX decisions_target ON decisions (target, action);
