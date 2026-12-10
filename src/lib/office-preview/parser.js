// Run only on explicit preview. Extract bounded XML parts, leaving embedded objects and media out.
import { Unzip, UnzipInflate, zipSync } from 'fflate';
import * as XLSX from 'xlsx';
import mammoth from 'mammoth/mammoth.browser.min.js';

function officeXml(input) {
  const parts = Object.create(null);
  let total = 0, count = 0;
  const unzip = new Unzip(file => {
    if (++count > 3000) throw Error('limit');
    if (!/^(?:\[Content_Types\]\.xml|_rels\/\.rels|(?:word|xl)\/[\w./-]+\.(?:xml|rels))$/i.test(file.name) || file.name.split('/').includes('..')) return;
    let size = 0;
    const chunks = [];
    file.ondata = (error, bytes, final) => {
      if (error) throw error;
      size += bytes.length;
      total += bytes.length;
      if (size > 8 * 1024 ** 2 || total > 20 * 1024 ** 2) throw Error('limit');
      chunks.push(bytes);
      if (final) {
        const out = new Uint8Array(size);
        let at = 0;
        for (const chunk of chunks) { out.set(chunk, at); at += chunk.length; }
        parts[file.name] = out;
      }
    };
    file.start();
  });
  unzip.register(UnzipInflate);
  for (let at=0; at<input.length; at+=8192) {
    unzip.push(input.subarray(at, at+8192), at+8192 >= input.length);
  }
  if (!parts['[Content_Types].xml']) throw Error('invalid');
  return zipSync(parts, { level: 0 });
}

self.onmessage = async ({ data: { bytes, extension } }) => {
  try {
    const xml = officeXml(new Uint8Array(bytes));
    if (extension === 'docx') {
      const {value} = await mammoth.extractRawText({ arrayBuffer: xml.buffer });
      self.postMessage({ text: value.slice(0,200000), truncated: value.length > 200000 });
      return;
    }
    const wb = XLSX.read(xml, {type:'array', sheetRows:201, cellHTML:false, cellFormula:false});
    const sheets = [];
    let budget = 200000;
    for (const [idx,name] of wb.SheetNames.entries()) {
      if (wb.Workbook?.Sheets?.[idx]?.Hidden) continue;
      const sheet = wb.Sheets[name], rows = [];
      let truncated = false;
      if (sheet['!ref']) {
        const range = XLSX.utils.decode_range(sheet['!fullref'] || sheet['!ref']);
        const endR = Math.min(range.e.r,199), endC = Math.min(range.e.c,31);
        truncated = range.e.r > endR || range.e.c > endC;
        for (let r=0; r<=endR && budget>0; r++) {
          const row = [];
          for (let c=0; c<=endC && budget>0; c++) {
            const cell = sheet[XLSX.utils.encode_cell({r,c})];
            const raw = cell ? XLSX.utils.format_cell(cell) : '';
            const value = raw.slice(0,Math.min(2000,budget));
            truncated ||= raw.length > value.length;
            budget -= 1 + value.length;
            row.push(value);
          }
          rows.push(row);
        }
      }
      sheets.push({name,rows,truncated:truncated || budget<=0});
    }
    self.postMessage({sheets});
  } catch (e) { self.postMessage({ error: e.message === 'limit' ? 'limit' : 'invalid' }); }
};