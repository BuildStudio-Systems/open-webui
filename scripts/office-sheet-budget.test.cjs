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
  vm.runInNewContext(read('static/assets/' + parser), box);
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

test('uncached integer addition works without executing arbitrary formulas', async () => {
  const read = file => fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
  const card = read('src/app.html').match(/office-card-[a-f0-9]+\.js/)[0];
  const parser = read('static/assets/' + card).match(/office-parser-[a-f0-9]+\.js/)[0];
  let result;
  const box = {console, Uint8Array, ArrayBuffer, setTimeout, clearTimeout, TextEncoder,
    TextDecoder, setImmediate, clearImmediate, Buffer, postMessage: data => { result = data; }};
  box.self = box;
  vm.runInNewContext(read('static/assets/' + parser), box);
  const book = XLSX.utils.book_new();

  const data = [['Item','Value'],['Coffee',18],['Tea',24],
    ['Total',{t:'n',f:'B2+B3'}],['Other',{t:'n',f:'SUM(B2:B3)'}],
    ['Missing',{t:'n',f:'B2+B99'}],['Cached',{t:'n',f:'SUM(B2:B3)',v:42}]];
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(data), 'Summary');
  const bytes = XLSX.write(book, {type:'array', bookType:'xlsx'});
  await box.onmessage({data:{bytes, extension:'xlsx'}});
  assert.deepEqual(Array.from(result.sheets[0].rows.slice(3), row => row[1]),
    ['42','42','=B2+B99','42']);
  const {zipSync,unzipSync,strToU8,strFromU8} = require('fflate');
  const parts = unzipSync(new Uint8Array(bytes));
  const sheet = 'xl/worksheets/sheet1.xml';
  parts[sheet] = strToU8(strFromU8(parts[sheet]).replace('</f></c>', '</f><v></v></c>'));
  assert.ok(strFromU8(parts[sheet]).includes('<v></v>'));
  await box.onmessage({data:{bytes:zipSync(parts).buffer,extension:'xlsx'}});
  assert.equal(result.sheets[0].rows[3][1], '42');
});

test('Word manual line breaks separate adjacent text', async () => {
  const read = file => fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
  const card = read('src/app.html').match(/office-card-[a-f0-9]+\.js/)[0];
  const parser = read('static/assets/' + card).match(/office-parser-[a-f0-9]+\.js/)[0];
  let result;
  const box = {console, Uint8Array, ArrayBuffer, setTimeout, clearTimeout, TextEncoder,
    TextDecoder, setImmediate, clearImmediate, Buffer, postMessage: data => { result = data; }};
  box.self = box;
  vm.runInNewContext(read('static/assets/' + parser), box);

  const {zipSync,strToU8} = require('fflate');
  const bytes = zipSync({
    '[Content_Types].xml': strToU8('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>'),
    'word/document.xml': strToU8('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>First</w:t><w:br/><w:t>Next</w:t></w:r></w:p></w:body></w:document>')
  }).buffer;
  await box.onmessage({data:{bytes, extension:'docx'}});
  assert.equal(result.text.trim(), 'First\nNext');
});

test('multi-sheet pricing, nested checks and safe fallbacks', async () => {
  const read = file => fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
  const card = read('src/app.html').match(/office-card-[a-f0-9]+\.js/)[0];
  const parser = read('static/assets/' + card).match(/office-parser-[a-f0-9]+\.js/)[0];
  let result;
  const box = {console, Uint8Array, ArrayBuffer, setTimeout, clearTimeout, TextEncoder,
    TextDecoder, setImmediate, clearImmediate, Buffer, postMessage: data => { result = data; }};
  box.self = box;
  vm.runInNewContext(read('static/assets/' + parser), box);
  const book = XLSX.utils.book_new();
  const add = (name,rows)=>XLSX.utils.book_append_sheet(book,XLSX.utils.aoa_to_sheet(rows),name);
  const f = formula=>({t:'n',f:formula});
  add('Price list',[['Coffee',18],['Tea',24]]);
  add('Sales',[['Coffee',2],['Tea',3],['Coffee',5],['Tea',1]].map(([key,q],i)=>
    [key,q,f("VLOOKUP(A"+(i+1)+",'Price list'!$A$1:$B$2,2,FALSE)"),f('ROUND(B'+(i+1)+' * C'+(i+1)+',2)')]));
  add('Hidden',[[123]]);
  XLSX.utils.book_set_sheet_visibility(book, 2, 1);
  const formulas=['SUM(Sales!D1:D4)','SUMIF(Sales!A1:A4,"Coffee",Sales!D1:D4)',
    'IF(A1>200,"PASS","CHECK")','ROUND(AVERAGE(Sales!D1:D4),2)',
    'COUNTIF(Sales!B1:B4,">2")','IFERROR(A1/0,0)','ROUND(-1.005,2)',
    'A8','IFERROR(Hidden!A1,0)','SUM(Sales!D1:D201)','IFERROR(UNKNOWN(),0)',
    'VLOOKUP("Tea",Sales!A1:D4,4,TRUE)','[external.xlsx]Sales!D1','A15','A14'];
  add('Summary',formulas.map(x=>[f(x)]));
  await box.onmessage({data:{bytes:XLSX.write(book,{type:'array',bookType:'xlsx'}),extension:'xlsx'}});
  assert.equal(result.sheets[1].hasFallback,false);
  assert.equal(result.sheets[2].hasFallback,true);
  assert.deepEqual(Array.from(result.sheets[1].rows,r=>r[3]),['36','72','90','24']);
  assert.deepEqual(Array.from(result.sheets[2].rows,r=>r[0]),
    ['222','126','PASS','55.5','2','0','-1.01',...formulas.slice(7).map(x=>'='+x)]);
});

test('statistics, dates, lookup and criteria on the production worker', async () => {
  const read = file => fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
  const card = read('src/app.html').match(/office-card-[a-f0-9]+\.js/)[0];
  const parser = read('static/assets/' + card).match(/office-parser-[a-f0-9]+\.js/)[0];
  let result;
  const box = {console, Uint8Array, ArrayBuffer, setTimeout, clearTimeout, TextEncoder,
    TextDecoder, setImmediate, clearImmediate, Buffer, postMessage: data => { result = data; }};
  box.self = box;
  vm.runInNewContext(read('static/assets/' + parser), box);
  const book = XLSX.utils.book_new();
  const rows=[['Product','Qty','Amount'],['Coffee',2,36],['Tea',3,72],['Coffee',5,90],['Tea',1,24]];
  XLSX.utils.book_append_sheet(book,XLSX.utils.aoa_to_sheet(rows),'Data');
  const cases=[
    ['MIN(Data!C2:C5)','24'],['MAX(Data!C2:C5)','90'],['COUNT(Data!C1:C6)','4'],
    ['COUNTA(Data!A1:A6)','5'],['MEDIAN(Data!C2:C5)','54'],
    ['SUMIFS(Data!C2:C5,Data!A2:A5,"Coffee",Data!B2:B5,">2")','90'],
    ['COUNTIFS(Data!A2:A5,"Tea",Data!B2:B5,">=1")','2'],
    ['AVERAGEIF(Data!A2:A5,"Tea",Data!C2:C5)','48'],
    ['AVERAGEIFS(Data!C2:C5,Data!A2:A5,"Coffee",Data!B2:B5,">1")','63'],
    ['SUMPRODUCT(Data!B2:B5,Data!C2:C5)','762'],
    ['INDEX(Data!C2:C5,MATCH("Tea",Data!A2:A5,0))','72'],
    ['IF(AND(Data!B2>1,Data!C2<40),"OK","NO")','OK'],['OR(FALSE,TRUE)','TRUE'],['NOT(FALSE)','TRUE'],
    ['ABS(-12.5)','12.5'],['INT(-2.3)','-3'],['MOD(-17,5)','3'],['ROUNDUP(-2.311,2)','-2.32'],
    ['ROUNDDOWN(8.999,2)','8.99'],['LEFT(Data!A2,3)','Cof'],['RIGHT(Data!A2,2)','ee'],
    ['MID(Data!A2,2,3)','off'],['LEN(Data!A2)','6'],['UPPER(Data!A2)','COFFEE'],['LOWER(Data!A2)','coffee'],
    ['TRIM("  a   b  ")','a b'],['CONCATENATE(Data!A2,"-",Data!A3)','Coffee-Tea'],
    ['YEAR(DATE(2024,2,29))','2024'],['MONTH(DATE(2024,2,29))','2'],['DAY(DATE(2024,2,29))','29'],
    ['LARGE(Data!C2:C5,2)','72'],['SMALL(Data!C2:C5,2)','36'],
    ['IFERROR(AVERAGEIF(Data!A2:A5,"None",Data!C2:C5),"empty")','empty'],
    ['IFERROR(MATCH("none",Data!A2:A5,0),"missing")','missing'],
    ['SUMIFS(Data!C2:C5,Data!A2:A4,"Coffee")','=SUMIFS(Data!C2:C5,Data!A2:A4,"Coffee")']
  ];
  XLSX.utils.book_append_sheet(book,XLSX.utils.aoa_to_sheet(cases.map(([f])=>[{t:'n',f}])),'Checks');
  await box.onmessage({data:{bytes:XLSX.write(book,{type:'array',bookType:'xlsx'}),extension:'xlsx'}});
  cases.forEach(([f,want],idx)=>assert.equal(result.sheets[1].rows[idx][0],want,f));
});
