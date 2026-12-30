-- Pages can ask this Worker to write their standard.site document: 'always', or once 'commented'.
ALTER TABLE documents ADD COLUMN record TEXT;
ALTER TABLE documents ADD COLUMN recorded INTEGER NOT NULL DEFAULT 0;
ALTER TABLE documents ADD COLUMN tried_at INTEGER NOT NULL DEFAULT 0;

-- The site owner's permission to do that: our signing key, sign-ins under way, and the session.
-- Losing this only means that the owner has to connect again.
CREATE TABLE oauth (
  key          TEXT PRIMARY KEY,
  value        TEXT NOT NULL,
  locked_until INTEGER NOT NULL DEFAULT 0
);
