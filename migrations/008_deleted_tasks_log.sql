ALTER TABLE activity_log ADD COLUMN details TEXT;
CREATE TABLE activity_log_new (id INTEGER PRIMARY KEY AUTOINCREMENT, actor_id INTEGER NOT NULL, actor_name TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('added', 'done', 'rescheduled', 'deleted')), task_id INTEGER, task_title TEXT NOT NULL, old_value TEXT, new_value TEXT, details TEXT, created_at INTEGER NOT NULL);
INSERT INTO activity_log_new (id, actor_id, actor_name, kind, task_id, task_title, old_value, new_value, details, created_at) SELECT id, actor_id, actor_name, kind, task_id, task_title, old_value, new_value, details, created_at FROM activity_log;
DROP TABLE activity_log;
ALTER TABLE activity_log_new RENAME TO activity_log;
CREATE INDEX IF NOT EXISTS idx_log_created ON activity_log(created_at);
CREATE INDEX IF NOT EXISTS idx_log_kind ON activity_log(kind, id);
UPDATE users SET log_seen_id = MIN(log_seen_id, COALESCE((SELECT MAX(id) FROM activity_log), 0));
