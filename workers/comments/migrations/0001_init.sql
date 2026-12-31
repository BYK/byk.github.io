-- A cache of what is in people's accounts. Safe to drop: `synced` pages refill
-- from the backlink index and `decisions` refills from the owner's account.
CREATE TABLE comments (
  uri        TEXT PRIMARY KEY,
  did        TEXT NOT NULL,
  handle     TEXT,            -- NULL when the handle does not verify
  subject    TEXT NOT NULL,   -- canonical page URL
  parent     TEXT,
  text       TEXT NOT NULL,
  created_at TEXT NOT NULL,
  checked_at INTEGER NOT NULL
);
CREATE INDEX comments_subject ON comments (subject, created_at);
CREATE INDEX comments_did ON comments (did);
CREATE INDEX comments_checked ON comments (checked_at);

-- target is a DID for trust/block and a comment URI for hide.
CREATE TABLE decisions (
  uri    TEXT PRIMARY KEY,
  action TEXT NOT NULL CHECK (action IN ('trust', 'block', 'hide')),
  target TEXT NOT NULL
);
CREATE INDEX decisions_target ON decisions (target, action);

-- Records the index offered that turned out not to be valid comments.
CREATE TABLE rejected (uri TEXT PRIMARY KEY);

-- When each page was last checked against the backlink index.
CREATE TABLE synced (subject TEXT PRIMARY KEY, at INTEGER NOT NULL);
