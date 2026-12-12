import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { extract } from '../apps/api/src/pdf.ts';

const file = resolve('output/pdf/09-long-table-ledger-60-pages.pdf');
async function main(): Promise<void> {
const result = await extract(readFileSync(file));
const expected = [
  { page: 2, record: '0017', total: 'USD 216' },
  { page: 44, record: '0435', total: 'USD 1316' },
  { page: 59, record: '0583', total: 'USD 1312' }
];
for (const item of expected) {
  const row = result.chunks.filter(chunk => chunk.page === item.page)
    .flatMap(chunk => chunk.text.split('\n'))
    .find(line => line.includes(item.record));
  if (!row || !row.includes(item.total)) throw new Error(`Missing row ${item.record} on page ${item.page}`);
  process.stdout.write(`Page ${item.page}: ${row}\n`);
}
process.stdout.write(`Verified ${result.pageCount} pages and ${result.chunks.length} chunks with the application extractor.\n`);
}

void main().catch(error => { console.error(error); process.exitCode = 1; });
