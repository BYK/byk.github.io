-- The passage a comment is about, as JSON { exact, prefix, suffix }. NULL for the whole page.
ALTER TABLE comments ADD COLUMN quote TEXT;
