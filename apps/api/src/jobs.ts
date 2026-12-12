import { randomUUID } from 'node:crypto';
import { db, purgeChat, transaction, checkpoint, inferChatRelationships } from './db.js';
import { extract } from './pdf.js';

let running = false;
export function schedule(): void { setImmediate(() => { void work(); }); }

export async function work(): Promise<void> {
  if (running) return;
  running = true;
  try {
    for (;;) {
      const next = db.prepare(`SELECT v.id, v.document_id, d.user_id, u.bytes FROM versions v
        JOIN documents d ON d.id=v.document_id JOIN uploads u ON u.version_id=v.id
        WHERE v.status IN ('queued','processing') AND d.pending_version_id=v.id
        ORDER BY v.created_at LIMIT 1`).get() as
        { id: string; document_id: string; user_id: string; bytes: Uint8Array } | undefined;
      if (!next) break;
      db.prepare("UPDATE versions SET status='processing' WHERE id=?").run(next.id);
      try {
        const { pageCount, chunks } = await extract(Buffer.from(next.bytes));
        transaction(() => {
          const doc = db.prepare('SELECT active_version_id,pending_version_id FROM documents WHERE id=?').get(next.document_id) as
            { active_version_id: string | null; pending_version_id: string | null } | undefined;
          if (!doc || doc.pending_version_id !== next.id) return;
          const insert = db.prepare('INSERT INTO chunks (id,version_id,page,text) VALUES (?,?,?,?)');
          chunks.forEach(chunk => insert.run(randomUUID(), next.id, chunk.page, chunk.text));
          db.prepare('UPDATE versions SET status=?,page_count=? WHERE id=?').run('ready', pageCount, next.id);
          db.prepare('UPDATE documents SET active_version_id=?,pending_version_id=NULL WHERE id=?').run(next.id, next.document_id);
          if (doc.active_version_id) {
            purgeChat(next.user_id, next.document_id);
            db.prepare('DELETE FROM versions WHERE id=?').run(doc.active_version_id);
          }
          const chats = db.prepare('SELECT chat_id FROM chat_documents WHERE document_id=?').all(next.document_id) as { chat_id: string }[];
          for (const chat of chats) inferChatRelationships(chat.chat_id, next.user_id);
          db.prepare('DELETE FROM uploads WHERE version_id=?').run(next.id);
        });
        checkpoint();
      } catch (error) {
        const reason = error instanceof Error ? error.message : 'Processing failed';
        transaction(() => {
          db.prepare("UPDATE versions SET status='failed',error=? WHERE id=?").run(reason.slice(0, 300), next.id);
          db.prepare('DELETE FROM uploads WHERE version_id=?').run(next.id);
          db.prepare('UPDATE documents SET pending_version_id=NULL WHERE id=? AND pending_version_id=?').run(next.document_id, next.id);
        });
        checkpoint();
        console.error('Ingest failed:', next.id, reason);
      }
    }
  } finally { running = false; }
}
