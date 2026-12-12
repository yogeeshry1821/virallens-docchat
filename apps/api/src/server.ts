import './config.js';
import express, { type ErrorRequestHandler, type Request, type Response, type NextFunction } from 'express';
import cookieParser from 'cookie-parser';
import { rateLimit } from 'express-rate-limit';
import multer from 'multer';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { db, transaction, purgeChat, checkpoint, inferChatRelationships, setSupplementRelation } from './db.js';
import { schedule } from './jobs.js';
import { answer, answerAcrossDocuments, generalAnswer } from './ai.js';
import { retrieve, isSummaryQuestion, isExperienceQuestion, isDocumentQuestion, documentQueryTerms, type SearchChunk } from './retrieval.js';

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '32kb' }), cookieParser());
const secret = process.env.SESSION_SECRET;
if (!secret || secret.length < 32) throw new Error('SESSION_SECRET must be at least 32 characters');
const SESSION_IDLE_MS = 60 * 60_000;
const publicOrigin = process.env.PUBLIC_ORIGIN || process.env.RENDER_EXTERNAL_URL || 'http://localhost:3000';

// Same-site cookies and strict Origin checks protect mutations through browser sessions.
app.use('/api', (req, res, next) => {
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    const origin = req.get('origin');
    if (origin && origin !== publicOrigin) { res.status(403).json({ error: 'Invalid origin' }); return; }
  }
  next();
});

const authLimit = rateLimit({ windowMs: 15 * 60_000, limit: 15, standardHeaders: 'draft-8', legacyHeaders: false });
const chatLimit = rateLimit({ windowMs: 60_000, limit: Number(process.env.CHAT_RATE_LIMIT || 12), standardHeaders: 'draft-8', legacyHeaders: false });
const credentials = z.object({ email: z.email().max(254).transform(s => s.toLowerCase().trim()), password: z.string().min(10).max(128) });
type UserRequest = Request & { userId: string };

function auth(req: Request, res: Response, next: NextFunction): void {
  try {
    const token = req.cookies?.session;
    if (typeof token !== 'string') throw new Error('no session');
    const payload = jwt.verify(token, secret!, { algorithms: ['HS256'] });
    if (typeof payload !== 'object' || typeof payload.sub !== 'string') throw new Error('invalid session');
    (req as UserRequest).userId = payload.sub;
    // Only requests tied to user interaction extend the idle timeout.
    if (req.get('x-session-activity') === '1') session(res, payload.sub);
    next();
  } catch {
    res.clearCookie('session', { path: '/' });
    res.status(401).json({ error: 'Please sign in' });
  }
}

function session(res: Response, userId: string): void {
  res.cookie('session', jwt.sign({}, secret!, { subject: userId, expiresIn: '1h', algorithm: 'HS256' }), {
    httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', path: '/', maxAge: SESSION_IDLE_MS
  });
}

app.post('/api/auth/signup', authLimit, async (req, res) => {
  const input = credentials.safeParse(req.body);
  if (!input.success) { res.status(400).json({ error: 'Enter a valid email and a password of at least 10 characters' }); return; }
  const { email, password } = input.data;
  const hash = await bcrypt.hash(password, 12);
  try {
    const id = randomUUID();
    db.prepare('INSERT INTO users (id,email,password_hash,created_at) VALUES (?,?,?,?)').run(id, email, hash, new Date().toISOString());
    session(res, id);
    res.status(201).json({ email });
  } catch (error) {
    if (String(error).includes('UNIQUE')) { res.status(409).json({ error: 'Email already registered' }); return; }
    throw error;
  }
});

app.post('/api/auth/login', authLimit, async (req, res) => {
  const input = credentials.safeParse(req.body);
  if (!input.success) { res.status(401).json({ error: 'Invalid credentials' }); return; }
  const user = db.prepare('SELECT id,email,password_hash FROM users WHERE email=?').get(input.data.email) as
    { id: string; email: string; password_hash: string } | undefined;
  if (!user || !await bcrypt.compare(input.data.password, user.password_hash)) {
    res.status(401).json({ error: 'Invalid credentials' }); return;
  }
  session(res, user.id);
  res.json({ email: user.email });
});

app.post('/api/auth/logout', auth, (_req, res) => {
  res.clearCookie('session', { path: '/' }); res.json({ ok: true });
});

app.get('/api/auth/me', auth, (req, res) => {
  const user = db.prepare('SELECT email FROM users WHERE id=?').get((req as UserRequest).userId) as { email: string } | undefined;
  if (!user) { res.status(401).json({ error: 'Please sign in' }); return; }
  res.json(user);
});

app.post('/api/auth/activity', auth, (_req, res) => { res.json({ ok: true }); });

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1 } });
const CHUNK_SIZE = 1 * 1024 * 1024;
const MAX_FILE_SIZE = 25 * 1024 * 1024;
const MAX_CHAT_DOCUMENTS = 20;
const chunkUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: CHUNK_SIZE, files: 1 } });
type DocumentRow = { id: string; name: string; active_version_id: string | null; pending_version_id: string | null };
function document(id: string, userId: string): DocumentRow | undefined {
  return db.prepare('SELECT id,name,active_version_id,pending_version_id FROM documents WHERE id=? AND user_id=?').get(id, userId) as DocumentRow | undefined;
}
function validPdf(req: Request, res: Response): boolean {
  if (!req.file || !req.file.buffer.subarray(0, 5).equals(Buffer.from('%PDF-')) || !req.file.originalname.toLowerCase().endsWith('.pdf')) {
    res.status(400).json({ error: 'Choose a PDF file (up to 10 MB)' }); return false;
  }
  return true;
}

app.post('/api/uploads', auth, (req, res) => {
  const parsed = z.object({ fileName: z.string().trim().min(1).max(150), fileSize: z.number().int().positive().max(MAX_FILE_SIZE), totalChunks: z.number().int().positive().max(MAX_FILE_SIZE / CHUNK_SIZE), replacingDocumentId: z.string().uuid().optional() }).safeParse(req.body);
  if (!parsed.success || !parsed.data.fileName.toLowerCase().endsWith('.pdf')) { res.status(400).json({ error: 'Choose a PDF file up to 25 MiB' }); return; }
  if (parsed.data.totalChunks !== Math.ceil(parsed.data.fileSize / CHUNK_SIZE)) { res.status(400).json({ error: 'Invalid upload chunk count' }); return; }
  const userId = (req as UserRequest).userId;
  const open = db.prepare("SELECT COUNT(*) AS count FROM upload_sessions WHERE user_id=? AND status='uploading' AND expires_at>?").get(userId, new Date().toISOString()) as { count: number };
  if (open.count >= 2) { res.status(429).json({ error: 'Finish or cancel an existing upload first' }); return; }
  if (parsed.data.replacingDocumentId) {
    const doc = document(parsed.data.replacingDocumentId, userId);
    if (!doc) { res.status(404).json({ error: 'Document not found' }); return; }
    if (doc.pending_version_id) { res.status(409).json({ error: 'Document is already processing' }); return; }
  }
  const id = randomUUID(), now = new Date(), expires = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  db.prepare(`INSERT INTO upload_sessions (id,user_id,file_name,file_size,total_chunks,chunk_size,replacing_document_id,status,created_at,expires_at)
    VALUES (?,?,?,?,?,?,?,'uploading',?,?)`).run(id, userId, parsed.data.fileName.replace(/[\\/\x00-\x1f]/g, '').slice(0, 150), parsed.data.fileSize, parsed.data.totalChunks, CHUNK_SIZE, parsed.data.replacingDocumentId || null, now.toISOString(), expires.toISOString());
  res.status(201).json({ uploadId: id, chunkSize: CHUNK_SIZE, totalChunks: parsed.data.totalChunks, expiresAt: expires.toISOString() });
});

app.get('/api/uploads/:id/status', auth, (req, res) => {
  const session = db.prepare('SELECT id,total_chunks,status,expires_at FROM upload_sessions WHERE id=? AND user_id=?').get(String(req.params.id), (req as unknown as UserRequest).userId) as { id: string; total_chunks: number; status: string; expires_at: string } | undefined;
  if (!session) { res.status(404).json({ error: 'Upload session not found' }); return; }
  const received = (db.prepare('SELECT chunk_index FROM upload_chunks WHERE upload_id=? ORDER BY chunk_index').all(session.id) as { chunk_index: number }[]).map(row => row.chunk_index);
  res.json({ uploadId: session.id, status: session.status, receivedChunks: received, totalChunks: session.total_chunks, expiresAt: session.expires_at });
});

app.put('/api/uploads/:id/chunks/:index', auth, chunkUpload.single('chunk'), (req, res) => {
  const index = Number(req.params.index), userId = (req as unknown as UserRequest).userId;
  const session = db.prepare('SELECT id,file_size,total_chunks,expires_at,status FROM upload_sessions WHERE id=? AND user_id=?').get(String(req.params.id), userId) as { id: string; file_size: number; total_chunks: number; expires_at: string; status: string } | undefined;
  if (!session) { res.status(404).json({ error: 'Upload session not found' }); return; }
  if (session.file_size > MAX_FILE_SIZE) { res.status(413).json({ error: 'This upload exceeds the current 25 MiB limit' }); return; }
  if (session.status !== 'uploading' || new Date(session.expires_at) < new Date()) { res.status(409).json({ error: 'Upload session expired or is no longer active' }); return; }
  if (!Number.isInteger(index) || index < 0 || index >= session.total_chunks || !req.file) { res.status(400).json({ error: 'Invalid upload chunk' }); return; }
  const expectedSize = index === session.total_chunks - 1 ? session.file_size - index * CHUNK_SIZE : CHUNK_SIZE;
  if (req.file.size !== expectedSize) { res.status(400).json({ error: 'Upload chunk has the wrong size' }); return; }
  db.prepare(`INSERT INTO upload_chunks (upload_id,chunk_index,bytes,created_at) VALUES (?,?,?,?)
    ON CONFLICT(upload_id,chunk_index) DO UPDATE SET bytes=excluded.bytes,created_at=excluded.created_at`).run(session.id, index, req.file.buffer, new Date().toISOString());
  res.json({ ok: true, chunkIndex: index });
});

app.post('/api/uploads/:id/complete', auth, (req, res) => {
  const userId = (req as unknown as UserRequest).userId;
  const session = db.prepare('SELECT * FROM upload_sessions WHERE id=? AND user_id=?').get(String(req.params.id), userId) as { id: string; file_name: string; file_size: number; total_chunks: number; replacing_document_id: string | null; status: string; expires_at: string } | undefined;
  if (!session) { res.status(404).json({ error: 'Upload session not found' }); return; }
  if (session.file_size > MAX_FILE_SIZE) { res.status(413).json({ error: 'This upload exceeds the current 25 MiB limit' }); return; }
  if (session.status !== 'uploading' || new Date(session.expires_at) < new Date()) { res.status(409).json({ error: 'Upload session expired or is no longer active' }); return; }
  if (session.replacing_document_id) {
    const target = document(session.replacing_document_id, userId);
    if (!target) { res.status(404).json({ error: 'Document not found' }); return; }
    if (target.pending_version_id) { res.status(409).json({ error: 'Document is already processing' }); return; }
  }
  const chunks = db.prepare('SELECT chunk_index,bytes FROM upload_chunks WHERE upload_id=? ORDER BY chunk_index').all(session.id) as { chunk_index: number; bytes: Uint8Array }[];
  if (chunks.length !== session.total_chunks || chunks.some((chunk, i) => chunk.chunk_index !== i)) { res.status(409).json({ error: 'Some upload chunks are missing' }); return; }
  const bytes = Buffer.concat(chunks.map(chunk => Buffer.from(chunk.bytes)));
  if (bytes.length !== session.file_size || !bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) { res.status(400).json({ error: 'The completed upload is not a valid PDF' }); return; }
  const versionId = randomUUID(), documentId = session.replacing_document_id || randomUUID(), now = new Date().toISOString();
  transaction(() => {
    if (session.replacing_document_id) {
      const updated = db.prepare('UPDATE documents SET pending_version_id=? WHERE id=? AND user_id=? AND pending_version_id IS NULL').run(versionId, documentId, userId);
      if (!updated.changes) throw new Error('Document is already processing');
    } else {
      db.prepare('INSERT INTO documents (id,user_id,name,pending_version_id,created_at) VALUES (?,?,?,?,?)').run(documentId, userId, session.file_name, versionId, now);
    }
    db.prepare("INSERT INTO versions (id,document_id,status,created_at) VALUES (?,?,'queued',?)").run(versionId, documentId, now);
    db.prepare('INSERT INTO uploads (version_id,bytes) VALUES (?,?)').run(versionId, bytes);
    db.prepare("UPDATE upload_sessions SET status='completed' WHERE id=?").run(session.id);
    db.prepare('DELETE FROM upload_chunks WHERE upload_id=?').run(session.id);
  });
  schedule();
  res.status(202).json({ id: documentId, status: 'queued' });
});

app.delete('/api/uploads/:id', auth, (req, res) => {
  const result = db.prepare("DELETE FROM upload_sessions WHERE id=? AND user_id=? AND status='uploading'").run(String(req.params.id), (req as unknown as UserRequest).userId);
  if (!result.changes) { res.status(404).json({ error: 'Upload session not found' }); return; }
  res.json({ ok: true });
});

app.get('/api/documents', auth, (req, res) => {
  const rows = db.prepare(`SELECT d.id,d.name,d.created_at,v.status,v.error,v.page_count,
    (SELECT CASE WHEN status='failed' THEN error END FROM versions WHERE document_id=d.id ORDER BY created_at DESC LIMIT 1) AS last_error,
    CASE WHEN d.active_version_id IS NOT NULL THEN 1 ELSE 0 END AS ready,
    CASE WHEN d.pending_version_id IS NOT NULL THEN 1 ELSE 0 END AS processing
    FROM documents d LEFT JOIN versions v ON v.id=COALESCE(d.pending_version_id,d.active_version_id,
      (SELECT id FROM versions WHERE document_id=d.id ORDER BY created_at DESC LIMIT 1))
    WHERE d.user_id=? ORDER BY d.created_at DESC`).all((req as UserRequest).userId);
  res.json(rows);
});

app.post('/api/documents', auth, upload.single('file'), (req, res) => {
  if (!validPdf(req, res)) return;
  const userId = (req as UserRequest).userId;
  const id = randomUUID(), versionId = randomUUID();
  const name = req.file!.originalname.replace(/[\\/\x00-\x1f]/g, '').slice(0, 150);
  transaction(() => {
    db.prepare('INSERT INTO documents (id,user_id,name,pending_version_id,created_at) VALUES (?,?,?,?,?)').run(id, userId, name, versionId, new Date().toISOString());
    db.prepare("INSERT INTO versions (id,document_id,status,created_at) VALUES (?,?,'queued',?)").run(versionId, id, new Date().toISOString());
    db.prepare('INSERT INTO uploads (version_id,bytes) VALUES (?,?)').run(versionId, req.file!.buffer);
  });
  schedule();
  res.status(202).json({ id, status: 'queued' });
});

app.put('/api/documents/:id', auth, upload.single('file'), (req, res) => {
  if (!validPdf(req, res)) return;
  const doc = document(String(req.params.id), (req as unknown as UserRequest).userId);
  if (!doc) { res.status(404).json({ error: 'Document not found' }); return; }
  if (doc.pending_version_id) { res.status(409).json({ error: 'Document is already processing' }); return; }
  const versionId = randomUUID();
  transaction(() => {
    db.prepare('UPDATE documents SET pending_version_id=? WHERE id=?').run(versionId, doc.id);
    db.prepare("INSERT INTO versions (id,document_id,status,created_at) VALUES (?,?,'queued',?)").run(versionId, doc.id, new Date().toISOString());
    db.prepare('INSERT INTO uploads (version_id,bytes) VALUES (?,?)').run(versionId, req.file!.buffer);
  });
  schedule();
  res.status(202).json({ id: doc.id, status: 'queued' });
});

app.delete('/api/documents/:id', auth, (req, res) => {
  const userId = (req as unknown as UserRequest).userId;
  const doc = document(String(req.params.id), userId);
  if (!doc) { res.status(404).json({ error: 'Document not found' }); return; }
  transaction(() => { purgeChat(userId, doc.id); db.prepare('UPDATE chat_documents SET supplement_to_id=NULL WHERE supplement_to_id=?').run(doc.id); db.prepare('DELETE FROM documents WHERE id=?').run(doc.id); });
  checkpoint();
  res.json({ ok: true });
});

function ownedChat(id: string, userId: string): boolean {
  return !!db.prepare('SELECT 1 FROM chats WHERE id=? AND user_id=?').get(id, userId);
}

function chatHasRoomFor(chatId: string, documentId: string): boolean {
  if (db.prepare('SELECT 1 FROM chat_documents WHERE chat_id=? AND document_id=?').get(chatId, documentId)) return true;
  const row = db.prepare('SELECT COUNT(*) AS count FROM chat_documents WHERE chat_id=?').get(chatId) as { count: number };
  return row.count < MAX_CHAT_DOCUMENTS;
}

function matchesLibrary(question: string, userId: string): boolean {
  const terms = documentQueryTerms(question);
  if (terms.length < 2) return false;
  const pairs: [string, string][] = [];
  for (let i = 0; i < terms.length; i++) for (let j = i + 1; j < terms.length; j++) pairs.push([terms[i], terms[j]]);
  const conditions = pairs.map(() => '(instr(lower(c.text),?)>0 AND instr(lower(c.text),?)>0)').join(' OR ');
  return !!db.prepare(`SELECT 1 FROM chunks c JOIN documents d ON d.active_version_id=c.version_id
    WHERE d.user_id=? AND (${conditions}) LIMIT 1`).get(userId, ...pairs.flat());
}

app.get('/api/chats', auth, (req, res) => {
  res.json(db.prepare('SELECT id,title,created_at,updated_at FROM chats WHERE user_id=? ORDER BY updated_at DESC')
    .all((req as UserRequest).userId));
});

app.post('/api/chats', auth, (req, res) => {
  const id = randomUUID(), now = new Date().toISOString();
  db.prepare('INSERT INTO chats (id,user_id,title,created_at,updated_at) VALUES (?,?,?,?,?)')
    .run(id, (req as UserRequest).userId, 'New chat', now, now);
  res.status(201).json({ id, title: 'New chat', created_at: now, updated_at: now });
});

app.delete('/api/chats/:id', auth, (req, res) => {
  const id = String(req.params.id), userId = (req as unknown as UserRequest).userId;
  if (!ownedChat(id, userId)) { res.status(404).json({ error: 'Chat not found' }); return; }
  transaction(() => {
    db.prepare('DELETE FROM messages WHERE chat_id=? AND user_id=?').run(id, userId);
    db.prepare('DELETE FROM chats WHERE id=? AND user_id=?').run(id, userId);
  });
  res.json({ ok: true });
});

app.get('/api/chats/:id/messages', auth, (req, res) => {
  const id = String(req.params.id), userId = (req as unknown as UserRequest).userId;
  if (!ownedChat(id, userId)) { res.status(404).json({ error: 'Chat not found' }); return; }
  const rows = db.prepare('SELECT id,role,body,citations,attachment_name,created_at FROM messages WHERE chat_id=? AND user_id=? ORDER BY rowid')
    .all(id, userId) as { citations: string }[];
  res.json(rows.map(row => ({ ...row, citations: JSON.parse(row.citations) })));
});

app.get('/api/chats/:id/documents', auth, (req, res) => {
  const id = String(req.params.id), userId = (req as unknown as UserRequest).userId;
  if (!ownedChat(id, userId)) { res.status(404).json({ error: 'Chat not found' }); return; }
  res.json(db.prepare(`SELECT d.id,d.name,cd.supplement_to_id AS supplementToDocumentId FROM chat_documents cd JOIN documents d ON d.id=cd.document_id
    WHERE cd.chat_id=? AND d.user_id=? ORDER BY d.created_at DESC`).all(id, userId));
});

function supplementTarget(chatId: string, userId: string, documentId: string, targetId: string | undefined): boolean {
  if (!targetId) return true;
  if (targetId === documentId || !db.prepare(`SELECT 1 FROM chat_documents cd
    JOIN documents d ON d.id=cd.document_id WHERE cd.chat_id=? AND cd.document_id=? AND d.user_id=? AND d.active_version_id IS NOT NULL`)
    .get(chatId, targetId, userId)) return false;
  const ancestors = db.prepare(`WITH RECURSIVE ancestors(id) AS (
    SELECT ? UNION ALL SELECT cd.supplement_to_id FROM chat_documents cd JOIN ancestors a ON cd.document_id=a.id
    WHERE cd.chat_id=? AND cd.supplement_to_id IS NOT NULL
  ) SELECT 1 FROM ancestors WHERE id=? LIMIT 1`).get(targetId, chatId, documentId);
  return !ancestors;
}

app.post('/api/chats/:id/documents', auth, (req, res) => {
  const chatId = String(req.params.id), userId = (req as unknown as UserRequest).userId;
  const parsed = z.object({ documentId: z.string().uuid(), supplementToDocumentId: z.string().uuid().optional() }).safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Invalid document' }); return; }
  if (!ownedChat(chatId, userId)) { res.status(404).json({ error: 'Chat not found' }); return; }
  const doc = document(parsed.data.documentId, userId);
  if (!doc) { res.status(404).json({ error: 'Document not found' }); return; }
  if (!doc.active_version_id) { res.status(409).json({ error: 'Document is still processing' }); return; }
  if (!chatHasRoomFor(chatId, doc.id)) { res.status(409).json({ error: 'This chat already has 20 PDFs. Start a new chat to use another.' }); return; }
  if (!supplementTarget(chatId, userId, doc.id, parsed.data.supplementToDocumentId)) { res.status(400).json({ error: 'Choose a PDF already attached to this chat as the supplement target' }); return; }
  transaction(() => {
    db.prepare('INSERT OR IGNORE INTO chat_documents (chat_id,document_id,supplement_to_id,relation_manual) VALUES (?,?,?,?)')
      .run(chatId, doc.id, parsed.data.supplementToDocumentId || null, parsed.data.supplementToDocumentId ? 1 : 0);
    inferChatRelationships(chatId, userId);
    const insert = db.prepare('INSERT INTO messages (id,user_id,chat_id,role,body,citations,attachment_name,created_at) VALUES (?,?,?,?,?,?,?,?)');
    const now = new Date().toISOString();
    insert.run(randomUUID(), userId, chatId, 'user', '', '[]', doc.name, now);
    insert.run(randomUUID(), userId, chatId, 'assistant', 'What would you like to know about this file?', '[]', null, now);
    db.prepare("UPDATE chats SET title=CASE WHEN title='New chat' THEN ? ELSE title END,updated_at=? WHERE id=? AND user_id=?")
      .run(doc.name, now, chatId, userId);
  });
  res.status(201).json({ ok: true });
});

app.patch('/api/chats/:id/documents/:documentId', auth, (req, res) => {
  const chatId = String(req.params.id), documentId = String(req.params.documentId), userId = (req as unknown as UserRequest).userId;
  const parsed = z.object({ supplementToDocumentId: z.string().uuid().nullable() }).safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Choose a valid supplement target' }); return; }
  if (!ownedChat(chatId, userId)) { res.status(404).json({ error: 'Chat not found' }); return; }
  const link = db.prepare(`SELECT cd.supplement_to_id FROM chat_documents cd JOIN documents d ON d.id=cd.document_id
    WHERE cd.chat_id=? AND cd.document_id=? AND d.user_id=?`).get(chatId, documentId, userId) as { supplement_to_id: string | null } | undefined;
  if (!link) { res.status(404).json({ error: 'PDF is not attached to this chat' }); return; }
  const target = parsed.data.supplementToDocumentId;
  if (!supplementTarget(chatId, userId, documentId, target || undefined)) { res.status(400).json({ error: 'Choose a different PDF already attached to this chat' }); return; }
  if (link.supplement_to_id === target) { res.json({ ok: true }); return; }
  transaction(() => {
    setSupplementRelation(chatId, documentId, target, true);
  });
  res.json({ ok: true });
});

app.post('/api/chat', auth, chatLimit, async (req, res) => {
  const parsed = z.object({ question: z.string().trim().min(2).max(1000), chatId: z.string().uuid(), documentId: z.string().uuid().optional(), scopeDocumentId: z.string().uuid().optional(), supplementToDocumentId: z.string().uuid().optional() }).safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Question must be 2–1000 characters' }); return; }
  const userId = (req as UserRequest).userId;
  if (!ownedChat(parsed.data.chatId, userId)) { res.status(404).json({ error: 'Chat not found' }); return; }
  if (parsed.data.documentId) {
    const attached = document(parsed.data.documentId, userId);
    if (!attached) { res.status(404).json({ error: 'Document not found' }); return; }
    if (!attached.active_version_id) { res.status(409).json({ error: 'Document is still processing' }); return; }
    if (!chatHasRoomFor(parsed.data.chatId, attached.id)) { res.status(409).json({ error: 'This chat already has 20 PDFs. Start a new chat to use another.' }); return; }
    if (!supplementTarget(parsed.data.chatId, userId, attached.id, parsed.data.supplementToDocumentId)) { res.status(400).json({ error: 'Choose a PDF already attached to this chat as the supplement target' }); return; }
    transaction(() => {
      db.prepare('INSERT OR IGNORE INTO chat_documents (chat_id,document_id,supplement_to_id,relation_manual) VALUES (?,?,?,?)')
        .run(parsed.data.chatId, attached.id, parsed.data.supplementToDocumentId || null, parsed.data.supplementToDocumentId ? 1 : 0);
      inferChatRelationships(parsed.data.chatId, userId);
    });
  }
  if (parsed.data.scopeDocumentId && !db.prepare(`SELECT 1 FROM chat_documents cd JOIN documents d ON d.id=cd.document_id
    WHERE cd.chat_id=? AND cd.document_id=? AND d.user_id=? AND d.active_version_id IS NOT NULL`).get(parsed.data.chatId, parsed.data.scopeDocumentId, userId)) {
    res.status(404).json({ error: 'Selected PDF is not attached to this chat' }); return;
  }
  const chunks = db.prepare(`SELECT c.id,c.version_id,c.page,c.text,d.name,d.id AS document_id,
      cd.supplement_to_id,v.created_at FROM chunks c
    JOIN documents d ON d.active_version_id=c.version_id
    JOIN versions v ON v.id=c.version_id
    JOIN chat_documents cd ON cd.document_id=d.id
    WHERE d.user_id=? AND cd.chat_id=? AND (? IS NULL OR d.id=?) ORDER BY c.rowid`)
    .all(userId, parsed.data.chatId, parsed.data.scopeDocumentId || null, parsed.data.scopeDocumentId || null) as SearchChunk[];
  const history = (db.prepare('SELECT role,body FROM messages WHERE chat_id=? AND user_id=? ORDER BY rowid DESC LIMIT 6')
    .all(parsed.data.chatId, userId) as { role: string; body: string }[]).reverse();
  const lastQuestion = [...history].reverse().find(item => item.role === 'user')?.body || '';
  const followUp = /^(?:and|what about|how about|but|actually|is it|does it|when does it)\b/i.test(parsed.data.question);
  const broadQuestion = isSummaryQuestion(parsed.data.question) || isExperienceQuestion(parsed.data.question)
    || (isExperienceQuestion(lastQuestion) && /\b(?:but|actually|incorrect|wrong|i can see|i think)\b/i.test(parsed.data.question));
  const singleFact = !broadQuestion && !/\b(?:and|compare|difference|changed|previous|old|before|both|all|each|list)\b/i.test(parsed.data.question);
  const selectedChunks = retrieve(broadQuestion ? 'summarize' : followUp ? `${parsed.data.question} ${lastQuestion}` : parsed.data.question,
    chunks, singleFact ? 20 : 8, !singleFact);
  const evidence = selectedChunks.map(chunk => ({ id: chunk.id, name: chunk.name, page: chunk.page, text: chunk.text,
    documentId: chunk.document_id!, supplementToId: chunk.supplement_to_id || null, createdAt: chunk.created_at! }));
  const asksAboutDocuments = !!chunks.length || isDocumentQuestion(parsed.data.question) || isSummaryQuestion(parsed.data.question) ||
    (!chunks.length && matchesLibrary(parsed.data.question, userId)) ||
    (!chunks.length && /^\s*(?:and|what about|how about|does it|is it|when does it)\b/i.test(parsed.data.question) &&
      history.at(-1)?.body.startsWith('No PDF is attached to this chat.'));
  let reply: { answer: string; citations: string[]; supported: boolean };
  try {
    reply = evidence.length ? await (singleFact && new Set(evidence.map(item => item.documentId)).size > 1
      ? answerAcrossDocuments(parsed.data.question, evidence, history) : answer(parsed.data.question, evidence, history)) :
      chunks.length ? { answer: "I couldn't verify that from the PDFs attached to this chat.", citations: [], supported: false } :
      asksAboutDocuments ?
        { answer: 'No PDF is attached to this chat. Attach the document here to ask about its contents.', citations: [], supported: false } :
      { answer: await generalAnswer(parsed.data.question, history, false), citations: [], supported: false };
  } catch (error) {
    if (error instanceof Error && error.message.includes('HTTP 413')) {
      res.status(413).json({ error: 'This question needs too much PDF text. Ask about a narrower section or select one PDF.' }); return;
    }
    throw error;
  }
  // An upload/replacement/deletion may complete during the model request.
  const stillActive = db.prepare(`SELECT 1 FROM chunks c JOIN documents d ON d.active_version_id=c.version_id
    JOIN chat_documents cd ON cd.document_id=d.id WHERE c.id=? AND d.user_id=? AND cd.chat_id=?`);
  if (evidence.some(e => !stillActive.get(e.id, userId, parsed.data.chatId))) {
    res.status(409).json({ error: 'Documents changed during your question. Please ask again.' }); return;
  }
  const citations = evidence.filter(e => reply.citations.includes(e.id)).map(e => ({
    chunkId: e.id, document: e.name, page: e.page, excerpt: e.text.slice(0, 550)
  }));
  transaction(() => {
    if (!ownedChat(parsed.data.chatId, userId)) throw new Error('Chat was deleted during your question');
    const insert = db.prepare('INSERT INTO messages (id,user_id,chat_id,role,body,citations,attachment_name,created_at) VALUES (?,?,?,?,?,?,?,?)');
    const now = new Date().toISOString();
    const attachmentName = parsed.data.documentId ? document(parsed.data.documentId, userId)?.name || null : null;
    insert.run(randomUUID(), userId, parsed.data.chatId, 'user', parsed.data.question, '[]', attachmentName, now);
    const assistantId = randomUUID();
    insert.run(assistantId, userId, parsed.data.chatId, 'assistant', reply.answer, JSON.stringify(citations), null, now);
    db.prepare('UPDATE messages SET source_tracked=1 WHERE id=?').run(assistantId);
    for (const versionId of new Set(chunks.filter(chunk => reply.citations.includes(chunk.id)).map(chunk => chunk.version_id))) {
      db.prepare('INSERT INTO message_sources (message_id,version_id) VALUES (?,?)').run(assistantId, versionId);
    }
    db.prepare("UPDATE chats SET title=CASE WHEN title='New chat' THEN ? ELSE title END,updated_at=? WHERE id=? AND user_id=?")
      .run(parsed.data.question.slice(0, 70), now, parsed.data.chatId, userId);
  });
  res.json({ answer: reply.answer, citations, supported: reply.supported });
});

const errors: ErrorRequestHandler = (error: unknown, _req, res, _next) => {
  if (error instanceof multer.MulterError) { res.status(400).json({ error: 'File exceeds the 10 MB limit or upload is invalid' }); return; }
  console.error('Request failed:', error instanceof Error ? error.message : error);
  res.status(500).json({ error: 'Something went wrong. Please try again.' });
};
app.use(errors);

const port = Number(process.env.API_PORT || 4000);
function cleanExpiredUploads(): void {
  db.prepare("DELETE FROM upload_sessions WHERE expires_at<? AND status='uploading'").run(new Date().toISOString());
}
app.listen(port, () => { console.log(`API listening on http://localhost:${port}`); cleanExpiredUploads(); schedule(); });
setInterval(cleanExpiredUploads, 60 * 60_000).unref();
