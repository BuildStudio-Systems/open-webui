import * as XLSX from 'xlsx';

// Parse only a small, bounded subset of Excel. Never interpret JS, names, URLs or macros.
const unsupported = () => {
	throw Error('unsupported');
};
const blank = Symbol('blank');
const integer = (n) => (Number.isSafeInteger(n) ? n : unsupported());
const text = (v) => (typeof v === 'string' && v.length <= 32767 ? v : unsupported());
const logical = (v) => (typeof v === 'boolean' ? v : unsupported());
const divZero = Symbol('DIV/0');
const missing = Symbol('N/A');
const number = (n) => (typeof n === 'number' && Number.isFinite(n) ? n : unsupported());
const eq = (a, b) =>
	typeof a === 'string' && typeof b === 'string' ? a.toUpperCase() === b.toUpperCase() : a === b;
const cached = (c) => c.t !== 'z' && c.v != null && c.v !== '';
const numeric = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
function testCriterion(key) {
	if (typeof key === 'number') return (v) => v === key;
	if (typeof key !== 'string' || /[?*~]/.test(key) || !key) unsupported();
	const m = /^(>=|<=|<>|>|<|=)?(.+)$/.exec(key);
	if (!m) unsupported();
	const [, op = '=', s] = m;
	if (!numeric.test(s)) {
		if (op !== '=' || /^[<>=]/.test(s)) unsupported();
		return (v) => (typeof v === 'string' ? eq(v, s) : unsupported());
	}
	return (v) => compare(number(v), op, Number(s));
}
function compare(a, op, b) {
	if (typeof a !== typeof b) unsupported();
	if (op === '=') return eq(a, b);
	if (op === '<>') return !eq(a, b);
	number(a);
	number(b);
	return op === '>' ? a > b : op === '<' ? a < b : op === '>=' ? a >= b : a <= b;
}

export function previewCalculator(wb, visible) {
	const sheets = new Map(visible.map((name) => [name.toUpperCase(), wb.Sheets[name]]));
	const memo = new Map(),
		active = new Set();
	let budget = 60000;
	function value(sheet, ref, allowBlank = false) {
		if (--budget < 0 || active.size >= 24) unsupported();
		const pos = XLSX.utils.decode_cell(ref);
		if (!sheet || pos.r >= 200 || pos.c >= 32) unsupported();
		const cell = sheet[ref];
		if (allowBlank && (!cell || (cell.t === 'z' && !cell.f))) return blank;
		if (!cell || (cell.t === 'e' && cell.v != null) || cell.F || active.has(cell)) unsupported();
		if (cached(cell)) return cell.v;
		if (!cell.f || cell.f.length > 512) unsupported();
		if (memo.has(cell)) return memo.get(cell);
		active.add(cell);
		try {
			const result = calculate(sheet, cell.f);
			if (!['number', 'string', 'boolean'].includes(typeof result)) unsupported();
			if (typeof result === 'number') number(result);
			memo.set(cell, result);
			return result;
		} finally {
			active.delete(cell);
		}
	}

	function calculate(sheet, source) {
		let i = 0;
		function take(pattern) {
			while (source[i] === ' ') i++;
			const match = pattern.exec(source.slice(i));
			if (!match) return null;
			i += match[0].length;
			return match[0];
		}
		const want = (pattern) => take(pattern) ?? unsupported();
		function atom() {
			if (--budget < 0) unsupported();
			if (take(/^\(/)) {
				const x = expression();
				want(/^\)/);
				return x;
			}
			const str = take(/^"(?:[^"]|"")*"/);
			if (str) return () => str.slice(1, -1).replace(/""/g, '"');
			const fn = take(/^[A-Za-z]+\(/);
			if (fn) {
				const args = [expression()];
				while (take(/^,/)) args.push(expression());
				want(/^\)/);
				return () => call(fn.slice(0, -1).toUpperCase(), args);
			}
			const prefix = take(/^(?:'(?:[^']|'')+'|[A-Za-z_\u0080-\uffff][\w.\u0080-\uffff]*)!/);
			const target = prefix
				? sheets.get(prefix.slice(0, -1).replace(/^'|'$/g, '').replace(/''/g, "'").toUpperCase())
				: sheet;
			const address = /^\$?[A-Za-z]{1,3}\$?[1-9]\d{0,6}/;
			const ref = take(address)?.replace(/\$/g, '').toUpperCase();
			if (ref) {
				if (!take(/^:/)) return () => value(target, ref);
				const end = want(address).replace(/\$/g, '').toUpperCase();
				const a = XLSX.utils.decode_cell(ref),
					b = XLSX.utils.decode_cell(end);
				if (b.r >= 200 || b.c >= 32 || b.r < a.r || b.c < a.c) unsupported();
				return () => ({
					h: b.r - a.r + 1,
					w: b.c - a.c + 1,
					get: (r, c, empty = false) =>
						value(target, XLSX.utils.encode_cell({ r: a.r + r, c: a.c + c }), empty)
				});
			}
			if (prefix) unsupported();
			const bool = take(/^(?:TRUE|FALSE)\b/i);
			if (bool) return () => bool.toUpperCase() === 'TRUE';
			const n = number(Number(want(/^-?\d+(?:\.\d+)?/)));
			return () => n;
		}
		function binary(next, re) {
			let left = next(),
				op;
			while ((op = take(re))) {
				const a = left,
					b = next(),
					kind = op;
				left = () => {
					const x = number(a()),
						y = number(b());
					if (kind === '/' && y === 0) throw divZero;
					return number(kind === '*' ? x * y : kind === '/' ? x / y : kind === '+' ? x + y : x - y);
				};
			}
			return left;
		}
		const product = () => binary(atom, /^[*/]/);
		const sum = () => binary(product, /^[+-]/);
		function expression() {
			const a = sum(),
				op = take(/^(?:>=|<=|<>|[<>=])/);
			if (!op) return a;
			const b = sum();
			return () => compare(a(), op, b());
		}
		const evaluate = expression();
		if (i !== source.length) unsupported();
		return evaluate();
	}

	function call(fn, args) {
		const [a, b, c, d] = args;
		if (fn === 'IFERROR' && args.length === 2) {
			try {
				return a();
			} catch (e) {
				if (e === divZero || e === missing) return b();
				throw e;
			}
		}
		if (fn === 'IF' && args.length === 3) {
			const condition = a();
			if (typeof condition !== 'boolean') unsupported();
			return condition ? b() : c();
		}
		if (['ROUND', 'ROUNDUP', 'ROUNDDOWN'].includes(fn) && args.length === 2) {
			const x = number(a()),
				digits = number(b());
			if (
				!Number.isInteger(digits) ||
				digits < -10 ||
				digits > 10 ||
				Math.abs(x) * 10 ** digits > 1e14
			)
				unsupported();
			const [mantissa, exp = 0] = Math.abs(x).toString().split('e');
			const shift = Number(mantissa + 'e' + (+exp + digits));
			const rounded =
				fn === 'ROUNDUP'
					? Math.ceil(shift)
					: fn === 'ROUNDDOWN'
						? Math.floor(shift)
						: Math.round(shift);
			return (Math.sign(x) * rounded) / 10 ** digits;
		}
		if (fn === 'VLOOKUP' && args.length === 4) {
			const key = a(),
				range = b(),
				index = c(),
				match = d();
			if (
				!range?.get ||
				![false, 0].includes(match) ||
				!Number.isInteger(index) ||
				index < 1 ||
				index > range.w ||
				/[?*~]/.test(String(key))
			)
				unsupported();
			for (let r = 0; r < range.h; r++)
				if (eq(range.get(r, 0), key)) return range.get(r, index - 1);
			throw missing;
		}

		if (fn === 'NOT' && args.length === 1) return !logical(a());
		if (fn === 'AND' || fn === 'OR') {
			const flags = args.map((x) => logical(x()));
			return fn === 'AND' ? flags.every(Boolean) : flags.some(Boolean);
		}
		if (fn === 'ABS' && args.length === 1) return Math.abs(number(a()));
		if (fn === 'INT' && args.length === 1) return Math.floor(number(a()));
		if (fn === 'MOD' && args.length === 2) {
			const x = integer(a()),
				y = integer(b());
			if (!y) throw divZero;
			const remainder = x % y;
			return remainder && Math.sign(remainder) !== Math.sign(y) ? remainder + y : remainder;
		}
		if (fn === 'CONCATENATE') {
			let result = '';
			for (const arg of args) result = text(result + text(arg()));
			return result;
		}
		if (['TRIM', 'LEN', 'UPPER', 'LOWER'].includes(fn) && args.length === 1) {
			const x = text(a());
			if (fn === 'TRIM') return x.replace(/^ +| +$/g, '').replace(/ +/g, ' ');
			if (fn === 'LEN') return x.length;
			if (/[^\x00-\x7f]/.test(x)) unsupported();
			return fn === 'UPPER' ? x.toUpperCase() : x.toLowerCase();
		}
		if (
			(['LEFT', 'RIGHT'].includes(fn) && args.length <= 2) ||
			(fn === 'MID' && args.length === 3)
		) {
			const x = text(a()),
				start = b ? integer(b()) : 1;
			if (fn === 'MID') {
				const count = integer(c());
				if (start < 1 || count < 0) unsupported();
				return x.slice(start - 1, start - 1 + count);
			}
			if (start < 0) unsupported();
			return fn === 'LEFT' ? x.slice(0, start) : x.slice(Math.max(0, x.length - start));
		}
		if (fn === 'DATE' && args.length === 3) {
			const year = integer(a()),
				month = integer(b()),
				day = integer(c());
			if (
				year < 1901 ||
				year > 9999 ||
				month < 1 ||
				month > 12 ||
				day < 1 ||
				day > 31 ||
				wb.Workbook?.WBProps?.date1904
			)
				unsupported();
			return (Date.UTC(year, month - 1, day) - Date.UTC(1899, 11, 30)) / 86400000;
		}
		if (['YEAR', 'MONTH', 'DAY'].includes(fn) && args.length === 1) {
			const n = Math.floor(number(a()));
			if (n < 61 || n > 2958465 || wb.Workbook?.WBProps?.date1904) unsupported();
			const dt = new Date(Date.UTC(1899, 11, 30) + 86400000 * n);
			return fn === 'YEAR'
				? dt.getUTCFullYear()
				: fn === 'MONTH'
					? dt.getUTCMonth() + 1
					: dt.getUTCDate();
		}
		if (fn === 'MATCH' && args.length === 3) {
			const key = a(),
				range = b();
			if (c() !== 0 || !range?.get || (range.h !== 1 && range.w !== 1) || /[?*~]/.test(String(key)))
				unsupported();
			for (let i = 0; i < range.h * range.w; i++)
				if (eq(key, range.get(range.h === 1 ? 0 : i, range.w === 1 ? 0 : i))) return i + 1;
			throw missing;
		}
		if (fn === 'INDEX' && (args.length === 2 || args.length === 3)) {
			const range = a(),
				r = integer(b()),
				col = c ? integer(c()) : 1;
			if (!range?.get || (!c && range.w !== 1) || r < 1 || r > range.h || col < 1 || col > range.w)
				unsupported();
			return range.get(r - 1, col - 1);
		}
		if (
			['MIN', 'MAX', 'COUNT', 'COUNTA', 'MEDIAN', 'LARGE', 'SMALL', 'SUM', 'AVERAGE'].includes(fn)
		) {
			const ranked = fn === 'LARGE' || fn === 'SMALL';
			if (ranked && args.length !== 2) unsupported();
			const numbers = [];
			let count = 0;
			function collect(v) {
				if (v === blank) return;
				count++;
				if (typeof v === 'number') numbers.push(number(v));
			}
			for (const argument of ranked ? [a] : args) {
				const range = argument();
				if (range?.get) {
					for (let i = 0; i < range.h; i++)
						for (let j = 0; j < range.w; j++) collect(range.get(i, j, true));
				} else collect(fn === 'COUNTA' ? range : number(range));
			}
			const n = numbers.length;
			if (fn === 'COUNT') return n;
			if (fn === 'COUNTA') return count;
			if (fn === 'SUM' || fn === 'AVERAGE') {
				if (!n && fn === 'AVERAGE') throw divZero;
				return numbers.reduce((x, y) => x + y, 0) / (fn === 'SUM' ? 1 : n);
			}
			if (!n) {
				if (fn === 'MIN' || fn === 'MAX') return 0;
				unsupported();
			}
			numbers.sort((x, y) => x - y);
			if (fn === 'MIN') return numbers[0];
			if (fn === 'MAX') return numbers[n - 1];
			if (fn === 'MEDIAN')
				return (numbers[Math.floor((n - 1) / 2)] + numbers[Math.floor(n / 2)]) / 2;
			const k = integer(b());
			if (k < 1 || k > n) unsupported();
			return numbers[fn === 'LARGE' ? n - k : k - 1];
		}
		if (fn === 'SUMPRODUCT') {
			const ranges = args.map((x) => x()),
				first = ranges[0];
			if (ranges.some((x) => !x?.get || x.h !== first.h || x.w !== first.w)) unsupported();
			let total = 0;
			for (let i = 0; i < first.h; i++)
				for (let j = 0; j < first.w; j++)
					total += ranges.reduce((x, y) => x * number(y.get(i, j)), 1);
			return number(total);
		}
		if (['SUMIF', 'COUNTIF', 'AVERAGEIF', 'SUMIFS', 'COUNTIFS', 'AVERAGEIFS'].includes(fn)) {
			const multi = fn.endsWith('IFS'),
				countOnly = fn.startsWith('COUNT'),
				avg = fn.startsWith('AVERAGE');
			const pairs = multi ? args.slice(countOnly ? 0 : 1) : args.slice(0, 2);
			if (!pairs.length || pairs.length % 2 || (!multi && args.length > (countOnly ? 2 : 3)))
				unsupported();
			const checks = [];
			for (let i = 0; i < pairs.length; i += 2)
				checks.push([pairs[i](), testCriterion(pairs[i + 1]())]);
			const range = multi && !countOnly ? a() : !multi && c ? c() : checks[0][0];
			if (!range?.get || checks.some(([x]) => !x?.get || x.h !== range.h || x.w !== range.w))
				unsupported();
			let count = 0,
				total = 0;
			for (let i = 0; i < range.h; i++)
				for (let j = 0; j < range.w; j++) {
					if (!checks.every(([x, test]) => test(x.get(i, j)))) continue;
					if (!countOnly) total += number(range.get(i, j));
					count++;
				}
			if (avg && !count) throw divZero;
			return countOnly ? count : avg ? total / count : total;
		}

		unsupported();
	}

	return (sheet, ref) => {
		const cell = sheet[ref];
		if (!cell) return '';
		if (!cell.f || cached(cell)) return XLSX.utils.format_cell(cell) ?? '';
		try {
			const v = value(sheet, ref);
			if (typeof v === 'number') return XLSX.SSF.format(cell.z || 'General', v);
			return typeof v === 'boolean' ? String(v).toUpperCase() : v;
		} catch {
			return '=' + cell.f;
		}
	};
}
