CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY AUTOINCREMENT, author_id INTEGER NOT NULL REFERENCES users(id), kind TEXT NOT NULL DEFAULT 'next' CHECK (kind IN ('next', 'meeting', 'general')), title TEXT NOT NULL DEFAULT '', body TEXT NOT NULL DEFAULT '', meeting_date TEXT, shared INTEGER NOT NULL DEFAULT 0, pinned INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_notes_author ON notes(author_id);
CREATE INDEX IF NOT EXISTS idx_notes_shared ON notes(shared);
