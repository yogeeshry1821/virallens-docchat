import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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
    const payload = JSON.parse(body);
    const content = payload.messages?.[1]?.content as string;
    const id = content?.match(/chunkId=([\w-]+)/)?.[1];
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ choices: [{ message: { content: payload.response_format
      ? JSON.stringify({ answer: 'The answer is supported by the source.', citations: [id], supported: true })
      : 'I cannot find support in the PDFs.' } }] }));
  });
  const mockPort = await freePort();
  await new Promise<void>(done => mock.listen(mockPort, '127.0.0.1', done));
  const apiPort = await freePort();
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
    cwd: resolve(import.meta.dirname, '..'),
    env: { ...process.env, API_PORT: String(apiPort), DATABASE_PATH: join(directory, 'test.sqlite'), SESSION_SECRET: 'testing-only-secret-longer-than-thirty-two', GROQ_API_KEY: 'fake-test-key', GROQ_BASE_URL: `http://127.0.0.1:${mockPort}` },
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
  async function upload(cookie: string, content: string, path = '/documents', method = 'POST') {
    const form = new FormData(); form.append('file', await pdf(content), 'policy.pdf');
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
    const userId = (jwt.decode(alice.slice('session='.length)) as jwt.JwtPayload).sub!;
    const agingToken = jwt.sign({ iat: Math.floor(Date.now() / 1000) - 3500 }, secret, { subject: userId, expiresIn: '1h' });
    const agingCookie = `session=${agingToken}`;
    const passive = await request('/auth/me', agingCookie);
    assert.equal(passive.result.status, 200);
    assert.equal(passive.result.headers.get('set-cookie'), null);
    const active = await request('/auth/activity', agingCookie, 'POST', undefined, { 'x-session-activity': '1' });
    assert.equal(active.result.status, 200);
    const renewed = active.result.headers.get('set-cookie')!.split(';')[0].slice('session='.length);
    assert.ok((jwt.decode(renewed) as jwt.JwtPayload).exp! > (jwt.decode(agingToken) as jwt.JwtPayload).exp!);
    const expiredToken = jwt.sign({ iat: Math.floor(Date.now() / 1000) - 3700 }, secret, { subject: userId, expiresIn: '1h' });
    const expired = await request('/auth/me', `session=${expiredToken}`);
    assert.equal(expired.result.status, 401);
    assert.match(expired.result.headers.get('set-cookie') || '', /session=;/);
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
    assert.equal((await request(`/chats/${secondChat}/messages`, alice)).data.length, 6);
    assert.equal((await request(`/documents/${doc.id}`, alice, 'DELETE')).result.status, 200);
    assert.equal((await request('/documents', alice)).data.length, 0);
    const afterDeletion = (await request(`/chats/${firstChat}/messages`, alice)).data;
    assert.equal(afterDeletion.length, 8);
    assert.equal(afterDeletion[6].body, 'When is renewal automatic?');
    assert.match(afterDeletion[7].body, /source document changed or was deleted/);
    assert.deepEqual(afterDeletion[7].citations, []);
    assert.equal((await request(`/chats/${secondChat}/messages`, alice)).data.length, 6);
    assert.equal((await request(`/chats/${firstChat}`, bob, 'DELETE')).result.status, 404);
    assert.equal((await request(`/chats/${firstChat}`, alice, 'DELETE')).result.status, 200);
  } finally {
    child.kill();
    await new Promise(done => child.once('exit', done));
    await new Promise(done => mock.close(done));
    rmSync(directory, { recursive: true, force: true });
  }
});
