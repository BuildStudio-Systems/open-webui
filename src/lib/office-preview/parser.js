import { previewCalculator } from './formulas';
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
        let out = new Uint8Array(size);
        let at = 0;
        for (const chunk of chunks) { out.set(chunk, at); at += chunk.length; }
        // Mammoth raw text drops explicit Word line breaks. Only transform the
        // in-memory XML used for preview, never the downloaded package.
        if (file.name === 'word/document.xml' && out[0] === 60) {
          const xml = new TextDecoder('utf-8', {fatal:true}).decode(out);
          const normalized = xml.replace(/<w:(?:br|cr)\b[^<>]{0,256}\/\s*>/g,
            '<w:t xml:space="preserve">&#10;</w:t>');
          if (normalized.length > 8 * 1024 ** 2) throw Error('limit');
          out = new TextEncoder().encode(normalized);
          if (out.length > 8 * 1024 ** 2 || total + out.length - size > 20 * 1024 ** 2) throw Error('limit');
          total += out.length - size;
        }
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
    const wb = XLSX.read(xml, {type:'array', sheetRows:201, cellHTML:false, cellFormula:true, sheetStubs:true, cellNF:true});
    const visible = wb.SheetNames.filter((name, index) => !wb.Workbook?.Sheets?.[index]?.Hidden);
    const previewValue = previewCalculator(wb,visible);
    const sheets = new Array(visible.length);
    // Reserve a fair share for later sheets, then return unused space to truncated ones.
    let remaining = 200000;
    const pending = [];
    for (const [index, name] of visible.entries()) {
      const allowance = Math.floor(remaining / (visible.length - index));
      const preview = readSheet(wb.Sheets[name], name, allowance, previewValue);
      remaining -= preview.used;
      if (preview.exhausted) pending.push(index);
      sheets[index] = preview;
    }
    for (const [offset, index] of pending.entries()) {
      if (!remaining) break;
      const extra = Math.floor(remaining / (pending.length - offset));
      const previous = sheets[index];
      const preview = readSheet(wb.Sheets[previous.name], previous.name, previous.used + extra, previewValue);
      remaining -= preview.used - previous.used;
      sheets[index] = preview;
    }
    self.postMessage({sheets});
  } catch (e) { self.postMessage({ error: e.message === 'limit' ? 'limit' : 'invalid' }); }
};

function readSheet(sheet, name, budget, previewValue) {
  const rows = [];
  let used = 0;
  let truncated = false, hasFallback = false;
  if (sheet?.['!ref']) {
    const range = XLSX.utils.decode_range(sheet['!fullref'] || sheet['!ref']);
    const endR = Math.min(range.e.r, 199);
    const endC = Math.min(range.e.c, 31);
    truncated = range.e.r > endR || range.e.c > endC;
    for (let r = 0; r <= endR; r++) {
      const row = [];
      for (let c = 0; c <= endC; c++) {
        if (used >= budget) {
          if (row.length) rows.push(row);
          return {name, rows, used, hasFallback, truncated: true, exhausted: true};
        }
        const ref = XLSX.utils.encode_cell({r, c});
        const raw = previewValue(sheet, ref);
        if (sheet[ref]?.f && raw === '=' + sheet[ref].f) hasFallback = true;
        const value = raw.slice(0, Math.min(2000, budget - used - 1));
        truncated ||= raw.length > value.length;
        used += 1 + value.length;
        row.push(value);
        if (value.length < Math.min(raw.length, 2000)) {
          rows.push(row);
          return {name, rows, used, hasFallback, truncated: true, exhausted: true};
        }
      }
      rows.push(row);
    }
  }
  return {name, rows, used, hasFallback, truncated, exhausted: false};
}
