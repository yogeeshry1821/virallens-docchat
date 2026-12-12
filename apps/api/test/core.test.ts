import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { extract } from '../src/pdf.js';
import { retrieve } from '../src/retrieval.js';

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
