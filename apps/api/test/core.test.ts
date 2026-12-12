import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { extract } from '../src/pdf.js';
import { retrieve } from '../src/retrieval.js';
import { answer, resolveDocumentReplies } from '../src/ai.js';
import { relatedDocuments } from '../src/relations.js';

test('PDF extraction preserves page numbers and tabular rows', async () => {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page1 = pdf.addPage([600, 800]);
  page1.drawText('Plan        Price        Renewal', { x: 40, y: 720, font, size: 13 });
  page1.drawText('Basic       $12          January', { x: 40, y: 695, font, size: 13 });
  const page2 = pdf.addPage([600, 800]);
  page2.drawText('Cancellation notice is 30 days.', { x: 40, y: 720, font, size: 13 });
  const result = await extract(Buffer.from(await pdf.save()));
  assert.equal(result.pageCount, 2);
  assert.match(result.chunks.find(c => c.page === 1)?.text || '', /Basic.*\$12.*January/s);
  assert.match(result.chunks.find(c => c.page === 2)?.text || '', /30 days/);
});

test('retrieval filters irrelevant chunks and ranks exact source', () => {
  const items = [
    { id: 'a', version_id: 'v', page: 1, name: 'policy.pdf', text: 'Cancellation notice is 30 days before renewal.' },
    { id: 'b', version_id: 'v', page: 2, name: 'policy.pdf', text: 'The monthly plan costs twelve dollars.' }
  ];
  assert.equal(retrieve('What is the cancellation notice?', items)[0]?.id, 'a');
  assert.deepEqual(retrieve('What is the rocket launch window?', items), []);
  assert.deepEqual(retrieve('Summarize this document.', items).map(item => item.id), ['a', 'b']);
  assert.deepEqual(retrieve('summarize', items).map(item => item.id), ['a', 'b']);
  assert.deepEqual(retrieve('What is this document about?', items).map(item => item.id), ['a', 'b']);
});

test('retrieval does not treat a single shared word as a competing source', () => {
  const items = [
    { id: 'policy', version_id: 'policy-v1', page: 2, name: 'policy.pdf', text: 'The annual review occurs in November.' },
    { id: 'contract', version_id: 'contract-v1', page: 1, name: 'contract.pdf', text: 'The annual service fee is USD 120.' }
  ];
  assert.deepEqual(retrieve('What is the annual service fee?', items).map(item => item.id), ['contract']);
});

test('a supplement updates one field while older unrelated facts stay retrievable', () => {
  const items = [
    { id: 'base-fee', version_id: 'base-v', document_id: 'base', created_at: '2026-01-01', page: 1, name: 'terms.pdf', text: 'Annual service fee is USD 120.' },
    { id: 'base-notice', version_id: 'base-v', document_id: 'base', created_at: '2026-01-01', page: 2, name: 'terms.pdf', text: 'Cancellation notice is 30 days.' },
    { id: 'new-fee', version_id: 'new-v', document_id: 'new', supplement_to_id: 'base', created_at: '2026-02-01', page: 1, name: 'amendment.pdf', text: 'Annual service fee is USD 150.' }
  ];
  assert.deepEqual(new Set(retrieve('What is the annual service fee?', items.map(item => ({ ...item, supplement_to_id: null }))).map(item => item.id)),
    new Set(['base-fee', 'new-fee']));
  assert.deepEqual(retrieve('What is the annual service fee?', items).map(item => item.id), ['new-fee']);
  assert.deepEqual(retrieve('What is the cancellation notice?', items).map(item => item.id), ['base-notice']);
  assert.deepEqual(new Set(retrieve('What are the annual service fee and cancellation notice?', items).map(item => item.id)),
    new Set(['base-notice', 'new-fee']));
  assert.deepEqual(retrieve('What changed in the annual service fee?', items).map(item => item.id), ['base-fee', 'new-fee']);
});

test('multi-source answers require an exact quote for every cited claim', async () => {
  const previousFetch = globalThis.fetch;
  const previousKey = process.env.GROQ_API_KEY;
  process.env.GROQ_API_KEY = 'test-key';
  const evidence = [
    { id: 'new-fee', documentId: 'new', supplementToId: 'base', createdAt: '2026-02-01', name: 'amendment.pdf', page: 1, text: 'Annual service fee is USD 150.' },
    { id: 'base-notice', documentId: 'base', supplementToId: null, createdAt: '2026-01-01', name: 'terms.pdf', page: 2, text: 'Cancellation notice is 30 days.' }
  ];
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
      supported: true, conflict: false, claims: [
        { quote: 'Annual service fee is USD 150.', chunkId: 'new-fee' },
        { quote: 'Cancellation notice is 30 days.', chunkId: 'base-notice' }
      ] }) } }] }), { status: 200 });
    const result = await answer('What are the fee and notice?', evidence);
    assert.equal(result.supported, true);
    assert.deepEqual(result.citations, ['new-fee', 'base-notice']);
    assert.match(result.answer, /USD 150.*30 days/s);
    globalThis.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
      supported: true, claims: [{ quote: 'Annual service fee is USD 999.', chunkId: 'new-fee' }]
    }) } }] }), { status: 200 });
    assert.equal((await answer('What is the fee?', evidence)).supported, false);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousKey === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = previousKey;
  }
});

test('relationship inference requires a shared identity and PDF text', () => {
  assert.equal(relatedDocuments('02-contract-version-1.pdf', 'Annual service fee is USD 120.',
    '03-contract-version-2.pdf', 'Annual service fee is USD 240.'), true);
  assert.equal(relatedDocuments('contract-version-1.pdf', 'Annual service fee is USD 120.',
    'contract-version-2.pdf', 'Private parking allocation applies.'), false);
  assert.equal(relatedDocuments('contract-version-1.pdf', 'Annual service fee is USD 120.',
    'policy-version-2.pdf', 'Annual service fee is USD 240.'), false);
  assert.equal(relatedDocuments('signed.pdf', 'Contract ID ABC-123 Version 1 Annual service fee is USD 120.',
    'revision.pdf', 'Contract ID ABC-123 Version 2 Annual service fee is USD 240.'), true);
  assert.equal(relatedDocuments('signed.pdf', 'Contract ID ABC-123 Version 1 Annual service fee is USD 120.',
    'revision.pdf', 'Contract ID XYZ-999 Version 2 Annual service fee is USD 240.'), false);
});

test('independent per-document answers remain visible; a declared update wins', () => {
  const old = { documentId: 'old', supplementToId: null, reply: { answer: 'The fee is USD 120.', citations: ['old-chunk'], supported: true } };
  const newer = { documentId: 'new', supplementToId: null, reply: { answer: 'The fee is USD 240.', citations: ['new-chunk'], supported: true } };
  const conflict = resolveDocumentReplies([old, newer]);
  assert.match(conflict.answer, /cannot verify which PDF is current/);
  assert.deepEqual(conflict.citations, ['old-chunk', 'new-chunk']);
  const update = resolveDocumentReplies([old, { ...newer, supplementToId: 'old' }]);
  assert.equal(update.answer, 'The fee is USD 240.');
  assert.deepEqual(update.citations, ['new-chunk']);
  const missing = resolveDocumentReplies([old, { ...newer, supplementToId: 'old', reply: { answer: '', citations: [], supported: false } }]);
  assert.equal(missing.answer, 'The fee is USD 120.');
  const latest = resolveDocumentReplies([old, { ...newer, supplementToId: 'old' },
    { documentId: 'last', supplementToId: 'new', reply: { answer: 'The fee is USD 120.', citations: ['last-chunk'], supported: true } }]);
  assert.equal(latest.answer, 'The fee is USD 120.');
  assert.deepEqual(latest.citations, ['last-chunk']);
});

test('a record lookup in a long PDF keeps the provider excerpt small', () => {
  const chunks = Array.from({ length: 120 }, (_, index) => ({ id: `row-${index}`, version_id: 'ledger-v1',
    document_id: 'ledger', page: index + 1, name: 'ledger.pdf',
    text: `Ledger record ${String(index).padStart(4, '0')} line total USD ${index * 12}. ${'Background notes. '.repeat(45)}` }));
  const selected = retrieve('What is the line total for record 0017?', chunks, 20, false);
  assert.equal(selected[0].id, 'row-17');
  assert.ok(selected.length <= 3);
});
