const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const XLSX = require('xlsx');

test('long first sheet leaves room for later visible sheets in the shipped worker', async () => {
  const read = file => fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
  const card = read('src/app.html').match(/office-card-[a-f0-9]+\.js/)[0];
  const parser = read('static/assets/' + card).match(/office-parser-[a-f0-9]+\.js/)[0];
  let result;
  const box = {console, Uint8Array, ArrayBuffer, setTimeout, clearTimeout, TextEncoder,
    TextDecoder, setImmediate, clearImmediate, Buffer, postMessage: data => { result = data; }};
  box.self = box;
  vm.runInNewContext(read('static/static/' + parser), box);
  const book = XLSX.utils.book_new();
  const rows = Array.from({length:160}, () => ['x'.repeat(1600)]);
  for (const [name, data] of [['First', rows], ['Private', [['hidden']]], ['Last', [['Last sheet OK']]], ['Blank', []]]) {
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(data), name);
  }
  XLSX.utils.book_set_sheet_visibility(book, 1, 1);
  const bytes = XLSX.write(book, {type:'array', bookType:'xlsx'});
  await box.onmessage({data:{bytes, extension:'xlsx'}});
  assert.equal(result.error, undefined);
  assert.deepEqual(Array.from(result.sheets, s => [s.name,s.rows.length,s.truncated]),
    [['First',125,true], ['Last',1,false], ['Blank',0,false]]);
  assert.equal(result.sheets[1].rows[0][0], 'Last sheet OK');
  const size = result.sheets.flatMap(s => s.rows.flat()).reduce((n,v) => n + v.length + 1, 0);
  assert.ok(size <= 200000);
});
