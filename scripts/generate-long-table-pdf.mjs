import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const output = resolve(dirname(fileURLToPath(import.meta.url)), '../output/pdf');
const file = join(output, '09-long-table-ledger-60-pages.pdf');
await mkdir(output, { recursive: true });

const pdf = await PDFDocument.create();
const regular = await pdf.embedFont(StandardFonts.Helvetica);
const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
const navy = rgb(0.09, 0.19, 0.27);
const pale = rgb(0.91, 0.95, 0.96);
const columns = [38, 104, 180, 326, 384, 470];
const items = ['Alloy couplings', 'Pressure gauges', 'Ceramic seals', 'Copper fittings', 'Valve assemblies', 'Sensor brackets'];
const regions = ['North', 'South', 'East', 'West'];
const special = new Map([
  [17, { region: 'East', item: 'Ceramic seals', units: 12, price: 18 }],
  [435, { region: 'West', item: 'Alloy couplings', units: 28, price: 47 }],
  [583, { region: 'South', item: 'Pressure gauges', units: 41, price: 32 }]
]);

function rowFor(number) {
  const fixed = special.get(number);
  const region = fixed?.region || regions[number % regions.length];
  const item = fixed?.item || items[number % items.length];
  const units = fixed?.units || 10 + number % 37;
  const price = fixed?.price || 12 + (number % 23) * 3;
  return { number, region, item, units, price, total: units * price };
}

function cell(page, value, col, y, font = regular, size = 9) {
  page.drawText(String(value), { x: columns[col] + 4, y, font, size, color: navy });
}

for (let pageNumber = 1; pageNumber <= 60; pageNumber++) {
  const page = pdf.addPage([612, 792]);
  page.drawRectangle({ x: 0, y: 742, width: 612, height: 50, color: navy });
  page.drawText('Northstar Operations Ledger', { x: 38, y: 761, font: bold, size: 17, color: rgb(1, 1, 1) });
  page.drawText(`Synthetic fixture | Region batches | Page ${pageNumber} of 60`, { x: 38, y: 716, font: regular, size: 10, color: navy });
  page.drawText('Each row is a separate inventory transaction. All amounts are in USD.', { x: 38, y: 697, font: regular, size: 9, color: navy });
  page.drawRectangle({ x: 38, y: 648, width: 536, height: 28, color: pale });
  ['Record', 'Region', 'Item', 'Units', 'Unit price', 'Line total'].forEach((heading, col) => cell(page, heading, col, 658, bold, 8.5));

  const rows = Array.from({ length: 10 }, (_, offset) => rowFor((pageNumber - 1) * 10 + offset + 1));
  let pageTotal = 0;
  rows.forEach((row, offset) => {
    const y = 621 - offset * 48;
    if (offset % 2 === 0) page.drawRectangle({ x: 38, y: y - 13, width: 536, height: 36, color: rgb(0.975, 0.983, 0.985) });
    cell(page, String(row.number).padStart(4, '0'), 0, y);
    cell(page, row.region, 1, y);
    cell(page, row.item, 2, y);
    cell(page, row.units, 3, y);
    cell(page, `USD ${row.price}`, 4, y);
    cell(page, `USD ${row.total}`, 5, y);
    pageTotal += row.total;
    if (offset === 4) {
      page.drawLine({ start: { x: 38, y: y - 20 }, end: { x: 574, y: y - 20 }, thickness: 0.5, color: rgb(0.75, 0.81, 0.83) });
    }
  });
  page.drawRectangle({ x: 38, y: 104, width: 536, height: 30, color: pale });
  page.drawText(`Page ${pageNumber} line total: USD ${pageTotal}`, { x: 45, y: 114, font: bold, size: 10, color: navy });
  page.drawText('Check the record number and all columns before relying on a value.', { x: 38, y: 72, font: regular, size: 9, color: navy });
  page.drawText(`Northstar test data | Printed page ${pageNumber}`, { x: 38, y: 34, font: regular, size: 8, color: rgb(0.44, 0.5, 0.53) });
}

await writeFile(file, await pdf.save());
const task = getDocument({ data: new Uint8Array(await readFile(file)), useSystemFonts: true });
const loaded = await task.promise;
if (loaded.numPages !== 60) throw new Error(`Expected 60 pages, got ${loaded.numPages}`);
for (const [record, expectedPage, expectedTotal] of [[17, 2, 216], [435, 44, 1316], [583, 59, 1312]]) {
  const content = await (await loaded.getPage(expectedPage)).getTextContent();
  const text = content.items.filter(item => 'str' in item).map(item => item.str).join(' ');
  if (!text.includes(String(record).padStart(4, '0')) || !text.includes(`USD ${expectedTotal}`)) {
    throw new Error(`Record ${record} was not extracted from page ${expectedPage}`);
  }
}
await loaded.destroy();
process.stdout.write(`Created and text-verified ${file}\n`);
