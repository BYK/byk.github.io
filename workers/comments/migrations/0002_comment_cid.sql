-- The version of the comment that is cached. Replies name the version they answer.
ALTER TABLE comments ADD COLUMN cid TEXT NOT NULL DEFAULT '';
