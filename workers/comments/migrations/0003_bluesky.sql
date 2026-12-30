-- Bluesky posts that link to a page, and the replies to them. Safe to empty: pages
-- refill when `shared` says they are due.
CREATE TABLE posts (
  subject    TEXT NOT NULL,   -- canonical page URL
  uri        TEXT NOT NULL,
  did        TEXT NOT NULL,
  handle     TEXT,            -- NULL when the handle does not verify
  parent     TEXT,
  text       TEXT NOT NULL,
  created_at TEXT NOT NULL,
  linked     INTEGER NOT NULL, -- 1 if it links to the page, 0 if it is only a reply
  likes      INTEGER NOT NULL,
  reposts    INTEGER NOT NULL,
  PRIMARY KEY (subject, uri)
) WITHOUT ROWID;
CREATE INDEX posts_did ON posts (did);

-- When each page was last checked for Bluesky posts.
CREATE TABLE shared (subject TEXT PRIMARY KEY, at INTEGER NOT NULL);
