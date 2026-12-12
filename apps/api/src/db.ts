import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

// Upload bytes are stored in SQLite, so the database directory also needs to
// be persistent in production. DATABASE_PATH remains supported for local and
// test setups that point directly at a database file.
export const DATA_DIR = resolve(process.env.DATA_DIR || './data');
export const DB_PATH = resolve(process.env.DATABASE_PATH || join(DATA_DIR, 'docchat.sqlite'));
mkdirSync(dirname(DB_PATH), { recursive: true });
export const db = new DatabaseSync(DB_PATH);
db.exec(`PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA secure_delete=ON; PRAGMA busy_timeout=5000;
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS documents (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL, active_version_id TEXT, pending_version_id TEXT, created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_documents_user ON documents(user_id);
  CREATE TABLE IF NOT EXISTS versions (
    id TEXT PRIMARY KEY, document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK(status IN ('queued','processing','ready','failed')),
    error TEXT, page_count INTEGER, created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS uploads (
    version_id TEXT PRIMARY KEY REFERENCES versions(id) ON DELETE CASCADE, bytes BLOB NOT NULL
  );
  CREATE TABLE IF NOT EXISTS chunks (
    id TEXT PRIMARY KEY, version_id TEXT NOT NULL REFERENCES versions(id) ON DELETE CASCADE,
    page INTEGER NOT NULL, text TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_chunks_version ON chunks(version_id);
  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK(role IN ('user','assistant')), body TEXT NOT NULL,
    citations TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_messages_user ON messages(user_id,created_at);
`);
db.exec(`CREATE TABLE IF NOT EXISTS chats (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chats_user ON chats(user_id,updated_at);`);
db.exec(`CREATE TABLE IF NOT EXISTS upload_sessions (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  file_name TEXT NOT NULL, file_size INTEGER NOT NULL, total_chunks INTEGER NOT NULL,
  chunk_size INTEGER NOT NULL, replacing_document_id TEXT REFERENCES documents(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK(status IN ('uploading','completed','failed','cancelled')),
  created_at TEXT NOT NULL, expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS upload_chunks (
  upload_id TEXT NOT NULL REFERENCES upload_sessions(id) ON DELETE CASCADE,
  chunk_index INTEGER NOT NULL, bytes BLOB NOT NULL, created_at TEXT NOT NULL,
  PRIMARY KEY (upload_id, chunk_index)
);`);
const columns = db.prepare('PRAGMA table_info(messages)').all() as { name: string }[];
if (!columns.some(column => column.name === 'chat_id')) {
  // Keep existing conversations when upgrading an already populated database.
  db.exec('ALTER TABLE messages ADD COLUMN chat_id TEXT');
  const users = db.prepare('SELECT DISTINCT user_id FROM messages').all() as { user_id: string }[];
  for (const user of users) {
    const id = randomUUID(), now = new Date().toISOString();
    db.prepare('INSERT INTO chats (id,user_id,title,created_at,updated_at) VALUES (?,?,?,?,?)')
      .run(id, user.user_id, 'Previous conversation', now, now);
    db.prepare('UPDATE messages SET chat_id=? WHERE user_id=?').run(id, user.user_id);
  }
}
if (!columns.some(column => column.name === 'attachment_name')) db.exec('ALTER TABLE messages ADD COLUMN attachment_name TEXT');
db.exec('CREATE INDEX IF NOT EXISTS idx_messages_chat ON messages(chat_id,created_at)');
db.exec(`CREATE TABLE IF NOT EXISTS chat_documents (
  chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  PRIMARY KEY (chat_id,document_id)
);`);
db.exec(`CREATE TABLE IF NOT EXISTS message_sources (
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  version_id TEXT NOT NULL,
  PRIMARY KEY (message_id,version_id)
); CREATE INDEX IF NOT EXISTS idx_message_sources_version ON message_sources(version_id);`);
const version = db.prepare('PRAGMA user_version').get() as { user_version: number };
if (version.user_version < 1) {
  // Preserve the old shared-library behavior for conversations that predate chat attachments.
  db.exec(`INSERT OR IGNORE INTO chat_documents (chat_id,document_id)
    SELECT c.id,d.id FROM chats c JOIN documents d ON d.user_id=c.user_id;
    PRAGMA user_version=1;`);
}

export function transaction<T>(fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try { const result = fn(); db.exec('COMMIT'); return result; }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}

export function purgeChat(userId: string, documentId: string): void {
  // Keep the conversation, but remove answers and excerpts tied to the changed source.
  const sourceIds = new Set((db.prepare(`SELECT c.id FROM chunks c JOIN versions v ON v.id=c.version_id
    WHERE v.document_id=?`).all(documentId) as { id: string }[]).map(row => row.id));
  const versionIds = new Set((db.prepare('SELECT id FROM versions WHERE document_id=?').all(documentId) as { id: string }[]).map(row => row.id));
  const messages = db.prepare(`SELECT m.id,m.citations FROM messages m JOIN chat_documents cd ON cd.chat_id=m.chat_id
    WHERE m.user_id=? AND cd.document_id=? AND m.role='assistant'`).all(userId, documentId) as { id: string; citations: string }[];
  const redact = db.prepare("UPDATE messages SET body='This answer was removed because its source document changed or was deleted.',citations='[]' WHERE id=?");
  for (const message of messages) {
    const citations = JSON.parse(message.citations) as { chunkId: string }[];
    const dependencies = db.prepare('SELECT version_id FROM message_sources WHERE message_id=?').all(message.id) as { version_id: string }[];
    // Legacy messages have no dependency metadata; redact ambiguous uncited answers in linked chats.
    if (citations.some(citation => sourceIds.has(citation.chunkId)) || dependencies.some(row => versionIds.has(row.version_id)) ||
        (citations.length === 0 && dependencies.length === 0)) {
      redact.run(message.id);
      db.prepare('DELETE FROM message_sources WHERE message_id=?').run(message.id);
    }
  }
}

export function checkpoint(): void {
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
}
