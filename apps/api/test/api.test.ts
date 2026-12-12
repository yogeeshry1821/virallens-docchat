import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import jwt from 'jsonwebtoken';

async function freePort(): Promise<number> {
  const server = createServer();
  return await new Promise((done, fail) => server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    server.close(error => error ? fail(error) : done(port));
  }));
}

async function pdf(text: string): Promise<Blob> {
  const document = await PDFDocument.create();
  const font = await document.embedFont(StandardFonts.Helvetica);
  document.addPage([600, 800]).drawText(text, { x: 40, y: 700, font, size: 12 });
  return new Blob([new Uint8Array(await document.save())], { type: 'application/pdf' });
}

test('tenant isolation, cited chat, replacement and deletion', { timeout: 30000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'docchat-test-'));
  const mock = createServer(async (request, response) => {
    let body = '';
    for await (const piece of request) body += piece.toString();
    if (body.includes('FORCE_PROVIDER_413')) { response.statusCode = 413; response.end(); return; }
    const payload = JSON.parse(body);
    const content = payload.messages?.[1]?.content as string;
    const id = content?.match(/chunkId=([\w-]+)/)?.[1];
    const excerpts = content?.split('<excerpts>\n')[1] || '';
    const quote = excerpts.match(/\n([^\n]*?(?:Cancellation notice|Renewal is automatic|Annual service fee)[^\n]*)/)?.[1] || '';
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ choices: [{ message: { content: payload.response_format
      ? JSON.stringify({ answer: quote, citations: [id], supported: true })
      : 'I cannot find support in the PDFs.' } }] }));
  });
  const mockPort = await freePort();
  await new Promise<void>(done => mock.listen(mockPort, '127.0.0.1', done));
  const apiPort = await freePort();
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
    cwd: resolve(import.meta.dirname, '..'),
    env: { ...process.env, API_PORT: String(apiPort), CHAT_RATE_LIMIT: '100', DATABASE_PATH: join(directory, 'test.sqlite'), SESSION_SECRET: 'testing-only-secret-longer-than-thirty-two', GROQ_API_KEY: 'fake-test-key', GROQ_BASE_URL: `http://127.0.0.1:${mockPort}` },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  child.stdout?.on('data', data => { output += data; });
  child.stderr?.on('data', data => { output += data; });
  const base = `http://127.0.0.1:${apiPort}/api`;
  async function request(path: string, cookie = '', method = 'GET', body?: BodyInit, headers: Record<string, string> = {}) {
    const result = await fetch(base + path, { method, body, headers: { ...headers, ...(cookie ? { Cookie: cookie } : {}) } });
    return { result, data: await result.json() as Record<string, any> };
  }
  async function signup(email: string) {
    const { result } = await request('/auth/signup', '', 'POST', JSON.stringify({ email, password: 'secure-password-123' }), { 'Content-Type': 'application/json' });
    assert.equal(result.status, 201);
    return result.headers.get('set-cookie')!.split(';')[0];
  }
  async function upload(cookie: string, content: string, path = '/documents', method = 'POST', fileName = 'policy.pdf') {
    const form = new FormData(); form.append('file', await pdf(content), fileName);
    return await request(path, cookie, method, form);
  }
  async function ready(cookie: string) {
    for (let attempt = 0; attempt < 80; attempt++) {
      const { data } = await request('/documents', cookie);
      if (data[0]?.ready && !data[0]?.processing) return data[0];
      await new Promise(done => setTimeout(done, 100));
    }
    throw new Error('PDF processing timed out: ' + output);
  }
  try {
    for (let i = 0; i < 80; i++) {
      try { await fetch(base + '/auth/me'); break; } catch { await new Promise(done => setTimeout(done, 100)); }
    }
    const alice = await signup('alice@example.com');
    const bob = await signup('bob@example.com');
    const secret = 'testing-only-secret-longer-than-thirty-two';
    const sessionUserId = (jwt.decode(alice.slice('session='.length)) as jwt.JwtPayload).sub!;
    const agingToken = jwt.sign({ iat: Math.floor(Date.now() / 1000) - 3500 }, secret, { subject: sessionUserId, expiresIn: '1h' });
    const agingCookie = `session=${agingToken}`;
    const passive = await request('/auth/me', agingCookie);
    assert.equal(passive.result.status, 200);
    assert.equal(passive.result.headers.get('set-cookie'), null);
    const active = await request('/auth/activity', agingCookie, 'POST', undefined, { 'x-session-activity': '1' });
    assert.equal(active.result.status, 200);
    const renewed = active.result.headers.get('set-cookie')!.split(';')[0].slice('session='.length);
    assert.ok((jwt.decode(renewed) as jwt.JwtPayload).exp! > (jwt.decode(agingToken) as jwt.JwtPayload).exp!);
    const expiredToken = jwt.sign({ iat: Math.floor(Date.now() / 1000) - 3700 }, secret, { subject: sessionUserId, expiresIn: '1h' });
    const expired = await request('/auth/me', `session=${expiredToken}`);
    assert.equal(expired.result.status, 401);
    assert.match(expired.result.headers.get('set-cookie') || '', /session=;/);
    const sessionBody = (fileSize: number) => JSON.stringify({ fileName: 'boundary.pdf', fileSize, totalChunks: Math.ceil(fileSize / (1024 * 1024)) });
    const maximum = await request('/uploads', alice, 'POST', sessionBody(25 * 1024 * 1024), { 'Content-Type': 'application/json' });
    assert.equal(maximum.result.status, 201);
    assert.equal((await request(`/uploads/${maximum.data.uploadId}`, alice, 'DELETE')).result.status, 200);
    const oversized = await request('/uploads', alice, 'POST', sessionBody(25 * 1024 * 1024 + 1), { 'Content-Type': 'application/json' });
    assert.equal(oversized.result.status, 400);
    assert.match(oversized.data.error, /25 MiB/);
    const firstChat = (await request('/chats', alice, 'POST')).data.id as string;
    const secondChat = (await request('/chats', alice, 'POST')).data.id as string;
    assert.equal((await request(`/chats/${firstChat}/messages`, bob)).result.status, 404);
    const general = await request('/chat', alice, 'POST', JSON.stringify({ question: 'Hello, what can you help with?', chatId: secondChat }), { 'Content-Type': 'application/json' });
    assert.equal(general.result.status, 200);
    assert.deepEqual(general.data.citations, []);
    const uploaded = await upload(alice, 'Cancellation notice is thirty days before renewal.');
    assert.equal(uploaded.result.status, 202);
    const doc = await ready(alice);
    assert.equal((await request('/documents', bob)).data.length, 0);
    assert.equal((await request(`/documents/${doc.id}`, bob, 'DELETE')).result.status, 404);
    assert.equal((await upload(bob, 'intruder', `/documents/${doc.id}`, 'PUT')).result.status, 404);
    const chat = await request('/chat', alice, 'POST', JSON.stringify({ question: 'What is the cancellation notice?', chatId: firstChat, documentId: doc.id }), { 'Content-Type': 'application/json' });
    assert.equal(chat.result.status, 200, JSON.stringify(chat.data));
    assert.equal(chat.data.citations[0].document, 'policy.pdf');
    assert.equal(chat.data.citations[0].page, 1);
    assert.deepEqual((await request(`/chats/${firstChat}/messages`, alice)).data.map((message: { role: string }) => message.role), ['user', 'assistant']);
    assert.equal((await request(`/chats/${secondChat}/messages`, alice)).data.length, 2);
    const summary = await request('/chat', alice, 'POST', JSON.stringify({ question: 'summarize', chatId: firstChat }), { 'Content-Type': 'application/json' });
    assert.equal(summary.data.supported, true);
    assert.equal(summary.data.citations[0].document, 'policy.pdf');
    const isolated = await request('/chat', alice, 'POST', JSON.stringify({ question: 'summarize', chatId: secondChat }), { 'Content-Type': 'application/json' });
    assert.deepEqual(isolated.data.citations, []);
    const namedPolicy = await request('/chat', alice, 'POST', JSON.stringify({ question: 'What is the cancellation notice in the Northstar policy?', chatId: secondChat }), { 'Content-Type': 'application/json' });
    assert.equal(namedPolicy.data.supported, false);
    assert.match(namedPolicy.data.answer, /No PDF is attached/);
    assert.deepEqual(namedPolicy.data.citations, []);
    const implicitDocument = await request('/chat', alice, 'POST', JSON.stringify({ question: 'What is the cancellation notice?', chatId: secondChat }), { 'Content-Type': 'application/json' });
    assert.match(implicitDocument.data.answer, /No PDF is attached/);
    assert.deepEqual(implicitDocument.data.citations, []);
    assert.equal((await request('/chat', bob, 'POST', JSON.stringify({ question: 'What is the cancellation notice?', chatId: firstChat }), { 'Content-Type': 'application/json' })).result.status, 404);
    assert.equal((await upload(alice, 'Renewal is automatic every September.', `/documents/${doc.id}`, 'PUT')).result.status, 202);
    await ready(alice);
    const afterReplacement = (await request(`/chats/${firstChat}/messages`, alice)).data;
    assert.equal(afterReplacement.length, 4);
    assert.match(afterReplacement[1].body, /source document changed or was deleted/);
    assert.deepEqual(afterReplacement[1].citations, []);
    const old = await request('/chat', alice, 'POST', JSON.stringify({ question: 'What is the cancellation notice?', chatId: firstChat }), { 'Content-Type': 'application/json' });
    assert.equal(old.data.supported, false);
    assert.deepEqual(old.data.citations, []);
    const current = await request('/chat', alice, 'POST', JSON.stringify({ question: 'When is renewal automatic?', chatId: firstChat }), { 'Content-Type': 'application/json' });
    assert.equal(current.data.supported, true);
    const greeting = await request('/chat', alice, 'POST', JSON.stringify({ question: 'Hi', chatId: secondChat }), { 'Content-Type': 'application/json' });
    assert.equal(greeting.result.status, 200);
    assert.equal((await request(`/chats/${firstChat}/messages`, alice)).data.length, 8);
    assert.equal((await request(`/chats/${secondChat}/messages`, alice)).data.length, 10);
    assert.equal((await request(`/documents/${doc.id}`, alice, 'DELETE')).result.status, 200);
    assert.equal((await request('/documents', alice)).data.length, 0);
    const afterDeletion = (await request(`/chats/${firstChat}/messages`, alice)).data;
    assert.equal(afterDeletion.length, 8);
    assert.equal(afterDeletion[6].body, 'When is renewal automatic?');
    assert.match(afterDeletion[7].body, /source document changed or was deleted/);
    assert.deepEqual(afterDeletion[7].citations, []);
    assert.equal((await request(`/chats/${secondChat}/messages`, alice)).data.length, 10);
    const versionsChat = (await request('/chats', alice, 'POST')).data.id as string;
    assert.equal((await upload(alice, 'Annual service fee is USD 240.', '/documents', 'POST', '03-contract-version-2.pdf')).result.status, 202);
    const newerVersion = await ready(alice);
    assert.equal((await request(`/chats/${versionsChat}/documents`, alice, 'POST', JSON.stringify({ documentId: newerVersion.id }), { 'Content-Type': 'application/json' })).result.status, 201);
    assert.equal((await upload(alice, 'Annual service fee is USD 120. Cancellation notice is 30 days.', '/documents', 'POST', '02-contract-version-1.pdf')).result.status, 202);
    const olderVersion = await ready(alice);
    assert.equal((await request(`/chats/${versionsChat}/documents`, alice, 'POST', JSON.stringify({ documentId: olderVersion.id }), { 'Content-Type': 'application/json' })).result.status, 201);
    const inferred = (await request(`/chats/${versionsChat}/documents`, alice)).data;
    assert.equal(inferred.find((link: { id: string }) => link.id === olderVersion.id).supplementToDocumentId, newerVersion.id);
    const inferredFee = await request('/chat', alice, 'POST', JSON.stringify({ question: 'What is the annual service fee?', chatId: versionsChat }), { 'Content-Type': 'application/json' });
    assert.match(inferredFee.data.answer, /USD 120/);
    assert.doesNotMatch(inferredFee.data.answer, /USD 240/);
    const inferredNotice = await request('/chat', alice, 'POST', JSON.stringify({ question: 'What is the cancellation notice?', chatId: versionsChat }), { 'Content-Type': 'application/json' });
    assert.match(inferredNotice.data.answer, /30 days/);
    assert.equal((await upload(alice, 'Annual service fee is USD 120. Cancellation notice is 30 days.', '/documents', 'POST', '02-contract-version-1.pdf')).result.status, 202);
    const duplicateBase = await ready(alice);
    assert.equal((await request(`/chats/${versionsChat}/documents`, alice, 'POST', JSON.stringify({ documentId: duplicateBase.id }), { 'Content-Type': 'application/json' })).result.status, 201);
    const afterDuplicate = await request('/chat', alice, 'POST', JSON.stringify({ question: 'What is the annual service fee?', chatId: versionsChat }), { 'Content-Type': 'application/json' });
    assert.match(afterDuplicate.data.answer, /USD 120/);
    assert.doesNotMatch(afterDuplicate.data.answer, /USD 240/);
    assert.equal(afterDuplicate.data.citations.length, 1);
    const tooLarge = await request('/chat', alice, 'POST', JSON.stringify({ question: 'What is the annual service fee FORCE_PROVIDER_413?', chatId: versionsChat }), { 'Content-Type': 'application/json' });
    assert.equal(tooLarge.result.status, 413);
    assert.match(tooLarge.data.error, /narrower section/);
    const contentChat = (await request('/chats', alice, 'POST')).data.id as string;
    assert.equal((await upload(alice, 'Contract ID ABC-123 Version 1 Annual service fee is USD 120.', '/documents', 'POST', 'signed.pdf')).result.status, 202);
    const contentBase = await ready(alice);
    assert.equal((await request(`/chats/${contentChat}/documents`, alice, 'POST', JSON.stringify({ documentId: contentBase.id }), { 'Content-Type': 'application/json' })).result.status, 201);
    const historical = await request('/chat', alice, 'POST', JSON.stringify({ question: 'What is the annual service fee?', chatId: contentChat }), { 'Content-Type': 'application/json' });
    assert.match(historical.data.answer, /USD 120/);
    assert.equal((await upload(alice, 'Contract ID ABC-123 Version 2 Annual service fee is USD 240.', '/documents', 'POST', 'revised.pdf')).result.status, 202);
    const contentUpdate = await ready(alice);
    assert.equal((await request(`/chats/${contentChat}/documents`, alice, 'POST', JSON.stringify({ documentId: contentUpdate.id }), { 'Content-Type': 'application/json' })).result.status, 201);
    assert.match((await request(`/chats/${contentChat}/messages`, alice)).data.find((message: { role: string; body: string }) => message.role === 'assistant' && message.body.includes('USD 120')).body, /USD 120/);
    assert.equal((await request(`/chats/${contentChat}/documents`, alice)).data.find((link: { id: string }) => link.id === contentUpdate.id).supplementToDocumentId, contentBase.id);
    const contentFee = await request('/chat', alice, 'POST', JSON.stringify({ question: 'What is the annual service fee?', chatId: contentChat }), { 'Content-Type': 'application/json' });
    assert.match(contentFee.data.answer, /USD 240/);
    assert.doesNotMatch(contentFee.data.answer, /USD 120/);
    assert.equal((await upload(alice, 'Contract ID XYZ-999 Version 2 Annual service fee is USD 360.', '/documents', 'POST', 'other.pdf')).result.status, 202);
    const unrelated = await ready(alice);
    assert.equal((await request(`/chats/${contentChat}/documents`, alice, 'POST', JSON.stringify({ documentId: unrelated.id }), { 'Content-Type': 'application/json' })).result.status, 201);
    const unresolved = await request('/chat', alice, 'POST', JSON.stringify({ question: 'What is the annual service fee?', chatId: contentChat }), { 'Content-Type': 'application/json' });
    assert.match(unresolved.data.answer, /cannot verify which PDF is current/);
    assert.match(unresolved.data.answer, /USD 240/);
    assert.match(unresolved.data.answer, /USD 360/);
    assert.equal(unresolved.data.citations.length, 2);
    const tenUpload = await upload(alice, 'Cancellation notice is 10 days. Annual service fee is USD 120.');
    assert.equal(tenUpload.result.status, 202);
    const ten = await ready(alice);
    const twentyUpload = await upload(alice, 'Annual service fee is USD 150.');
    assert.equal(twentyUpload.result.status, 202);
    const twenty = await ready(alice);
    assert.equal((await request(`/chats/${firstChat}/documents`, alice, 'POST', JSON.stringify({ documentId: twenty.id,
      supplementToDocumentId: randomUUID() }), { 'Content-Type': 'application/json' })).result.status, 400);
    for (const id of [ten.id, twenty.id]) {
      const linked = await request(`/chats/${firstChat}/documents`, alice, 'POST', JSON.stringify({ documentId: id }), { 'Content-Type': 'application/json' });
      assert.equal(linked.result.status, 201);
    }
    assert.equal((await request(`/chats/${firstChat}/documents/${twenty.id}`, bob, 'PATCH', JSON.stringify({ supplementToDocumentId: ten.id }), { 'Content-Type': 'application/json' })).result.status, 404);
    assert.equal((await request(`/chats/${firstChat}/documents/${twenty.id}`, alice, 'PATCH', JSON.stringify({ supplementToDocumentId: ten.id }), { 'Content-Type': 'application/json' })).result.status, 200);
    assert.equal((await request(`/chats/${firstChat}/documents`, alice)).data.find((link: { id: string }) => link.id === twenty.id).supplementToDocumentId, ten.id);
    assert.equal((await request(`/chats/${firstChat}/documents/${ten.id}`, alice, 'PATCH', JSON.stringify({ supplementToDocumentId: twenty.id }), { 'Content-Type': 'application/json' })).result.status, 400);
    const latestAnswer = await request('/chat', alice, 'POST', JSON.stringify({ question: 'What is the cancellation notice?', chatId: firstChat }), { 'Content-Type': 'application/json' });
    assert.match(latestAnswer.data.answer, /10 days/);
    assert.equal(latestAnswer.data.citations[0].chunkId !== undefined, true);
    assert.equal(latestAnswer.data.citations.length, 1);
    const updatedFee = await request('/chat', alice, 'POST', JSON.stringify({ question: 'What is the annual service fee?', chatId: firstChat }), { 'Content-Type': 'application/json' });
    assert.match(updatedFee.data.answer, /USD 150/);
    assert.doesNotMatch(updatedFee.data.answer, /USD 120/);
    const absent = await request('/chat', alice, 'POST', JSON.stringify({ question: 'What is the archive key for section 35?', chatId: firstChat }), { 'Content-Type': 'application/json' });
    assert.equal(absent.data.supported, false);
    assert.match(absent.data.answer, /couldn't verify/i);
    assert.deepEqual(absent.data.citations, []);
    const selectedTen = await request('/chat', alice, 'POST', JSON.stringify({ question: 'What is the cancellation notice?', chatId: firstChat, scopeDocumentId: ten.id }), { 'Content-Type': 'application/json' });
    assert.match(selectedTen.data.answer, /10 days/);
    const selectedTwenty = await request('/chat', alice, 'POST', JSON.stringify({ question: 'What is the annual service fee?', chatId: firstChat, scopeDocumentId: twenty.id }), { 'Content-Type': 'application/json' });
    assert.match(selectedTwenty.data.answer, /USD 150/);
    assert.equal((await request(`/documents/${twenty.id}`, alice, 'DELETE')).result.status, 200);
    const restoredFee = await request('/chat', alice, 'POST', JSON.stringify({ question: 'What is the annual service fee?', chatId: firstChat }), { 'Content-Type': 'application/json' });
    assert.match(restoredFee.data.answer, /USD 120/);
    assert.match((await request(`/chats/${firstChat}/messages`, alice)).data.at(-3).body, /source document changed/);
    const userId = JSON.parse(Buffer.from(alice.split('.')[1], 'base64url').toString()).sub as string;
    const directDb = new DatabaseSync(join(directory, 'test.sqlite'));
    try {
      const linkedCount = directDb.prepare('SELECT COUNT(*) AS count FROM chat_documents WHERE chat_id=?').get(firstChat) as { count: number };
      for (let i = linkedCount.count; i < 20; i++) {
        const documentId = randomUUID(), versionId = randomUUID();
        directDb.prepare('INSERT INTO documents (id,user_id,name,active_version_id,created_at) VALUES (?,?,?,?,?)').run(documentId, userId, `limit-${i}.pdf`, versionId, new Date().toISOString());
        directDb.prepare("INSERT INTO versions (id,document_id,status,created_at) VALUES (?,?,'ready',?)").run(versionId, documentId, new Date().toISOString());
        directDb.prepare('INSERT INTO chat_documents (chat_id,document_id) VALUES (?,?)').run(firstChat, documentId);
      }
      const extraId = randomUUID(), extraVersion = randomUUID();
      directDb.prepare('INSERT INTO documents (id,user_id,name,active_version_id,created_at) VALUES (?,?,?,?,?)').run(extraId, userId, 'twenty-first.pdf', extraVersion, new Date().toISOString());
      directDb.prepare("INSERT INTO versions (id,document_id,status,created_at) VALUES (?,?,'ready',?)").run(extraVersion, extraId, new Date().toISOString());
      const link = (chatId: string, documentId: string) => request(`/chats/${chatId}/documents`, alice, 'POST', JSON.stringify({ documentId }), { 'Content-Type': 'application/json' });
      assert.equal((await link(firstChat, extraId)).result.status, 409);
      assert.equal((await link(firstChat, ten.id)).result.status, 201);
      assert.equal((await link(secondChat, extraId)).result.status, 201);
      assert.equal((await request('/chat', alice, 'POST', JSON.stringify({ question: 'What does the new PDF say?', chatId: firstChat, documentId: extraId }), { 'Content-Type': 'application/json' })).result.status, 409);
    } finally { directDb.close(); }
    assert.equal((await request(`/chats/${firstChat}`, bob, 'DELETE')).result.status, 404);
    assert.equal((await request(`/chats/${firstChat}`, alice, 'DELETE')).result.status, 200);
  } finally {
    child.kill();
    await new Promise(done => child.once('exit', done));
    await new Promise(done => mock.close(done));
    rmSync(directory, { recursive: true, force: true });
  }
});
