import { readFileSync } from 'node:fs';
import { compile } from 'svelte/compiler';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	locateOfficePage,
	officeNavigationClock,
	ThereRequestError,
	type OfficeMatches
} from '../../apis/there';

vi.mock('$lib/constants', () => ({ WEBUI_API_BASE_URL: '/api/v1' }));

// Use the component's handlers and the real response projection. Isolate
// browser events, clipboard, clocks and transport from the workstation.
const filename = 'src/lib/components/workspace/ThereOfficeNavigation.svelte';
const source = readFileSync(filename, 'utf8');
const script = source.split('<script lang="ts">')[1].split('</script>')[0];
const tree = ts.createSourceFile(filename, script, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
const statements = tree.statements
	.filter((node) => !ts.isImportDeclaration(node) && !ts.isLabeledStatement(node))
	.map((node) => node.getText(tree).replace(/^export let /, 'let '))
	.join('\n');
const code = ts.transpileModule(statements, {
	compilerOptions: { target: ts.ScriptTarget.ES2022 }
}).outputText;

type Choice = OfficeMatches['hits'][number];
const instantiate = new Function(
	'deps',
	`
const {onMount, window, document, navigator, localStorage, locateOfficePage,
	officeNavigationClock, ThereRequestError} = deps;
${code}
onDenied = deps.onDenied;
return {
	ask: (text) => { query = text; return search(); },
	copy: (hit) => search(hit),
	get state() { return { matches, notice, busy, query }; }
};
`
) as (deps: object) => {
	ask: (text: string) => Promise<void>;
	copy: (hit: Choice) => Promise<void>;
	state: { matches: OfficeMatches | null; notice: string; busy: boolean; query: string };
};

const hit = {
	entry: '#/cash', id: 'finance.formal576.web.cash', executable: false,
	labels: { zh: '出纳日记账', en: 'Cash journal', ja: '出納帳' }
};
function reply(duration = 10000, patch: object = {}, status = 200) {
	return Response.json({
		version: '576', stage: 'released_source_catalog', executable: false,
		status: 'located', hits: [hit], valid_for_ms: duration, ...patch
	}, { status });
}

let cleanup: (() => void) | undefined;
function mount() {
	let setup!: () => () => void;
	const browser = Object.assign(new EventTarget(), {
		clearTimeout, setTimeout, clearInterval, setInterval
	});
	const document = Object.assign(new EventTarget(), { hidden: false });
	const onDenied = vi.fn();
	const storage = { token: 'isolated-employee' };
	const write = vi.fn().mockResolvedValue(undefined);
	const fetch = vi.fn();
	vi.stubGlobal('fetch', fetch);
	const page = instantiate({
		onMount: (fn: typeof setup) => (setup = fn),
		window: browser, document, navigator: { clipboard: { writeText: write } },
		localStorage: storage, onDenied, locateOfficePage, officeNavigationClock, ThereRequestError
	});
	cleanup = setup();
	return {
		page, browser, document, storage, fetch, write, onDenied,
		async first(duration = 10000, patch: object = {}) {
			fetch.mockResolvedValueOnce(reply(duration, patch));
			await page.ask(hit.labels.ja);
			expect(page.state.query).toBe('');
			return page.state.matches!.hits[0];
		}
	};
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => (resolve = done));
	return { promise, resolve };
}

describe('Finance employee result lifetime', () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
	});
	afterEach(() => {
		cleanup?.();
		cleanup = undefined;
		vi.unstubAllGlobals();
		vi.useRealTimers();
	});

	it('compiles the real employee component and binds the selected hit', () => {
		expect(compile(source, { filename, generate: 'client' }).js.code).toContain('search');
		expect(source).toContain('on:click={() => search(hit)}');
	});

	it.each(['focus', 'pageshow', 'poll', 'copy'])('retires sleeping results on %s', async (event) => {
		const { page, first, browser, fetch, write } = mount();
		const selection = await first();
		vi.setSystemTime(Date.now() + 10_000);
		if (event === 'copy') await page.copy(selection);
		else if (event === 'poll') await vi.advanceTimersByTimeAsync(1000);
		else browser.dispatchEvent(new Event(event));
		expect(page.state.matches).toBeNull();
		expect(page.state.notice).toBe('Results expired. Search again.');
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(write).not.toHaveBeenCalled();
	});

	it.each(['elapsed', 'clock', 'hide', 'blur', 'pagehide', 'logout', 'dispose'])(
		'discards delayed path confirmation after %s', async (event) => {
			const { page, first, browser, document, storage, fetch, write } = mount();
			const selection = await first(1000);
			const pending = deferred<Response>();
			fetch.mockReturnValueOnce(pending.promise);
			const copying = page.copy(selection);
			expect(page.state.matches).toBeNull();
			if (event === 'elapsed') await vi.advanceTimersByTimeAsync(1000);
			else if (event === 'clock') vi.setSystemTime(Date.now() + 1000);
			else if (event === 'hide') {
				document.hidden = true;
				document.dispatchEvent(new Event('visibilitychange'));
			} else if (event === 'logout') storage.token = '';
			else if (event === 'dispose') cleanup?.();
			else browser.dispatchEvent(new Event(event));
			pending.resolve(reply());
			await copying;
			expect(page.state.matches).toBeNull();
			expect(page.state.busy).toBe(false);
			expect(write).not.toHaveBeenCalled();
			expect(fetch).toHaveBeenCalledTimes(2);
		}
	);

	it.each([401, 403, 404, 503])('does not copy on HTTP %i or repeat a request', async (status) => {
		const { page, first, fetch, write, onDenied } = mount();
		const selection = await first();
		fetch.mockResolvedValueOnce(reply(1000, {}, status));
		await page.copy(selection);
		await vi.advanceTimersByTimeAsync(20_000);
		expect(onDenied).toHaveBeenCalledTimes(status === 503 ? 0 : 1);
		expect(page.state.matches).toBeNull();
		expect(write).not.toHaveBeenCalled();
		expect(fetch).toHaveBeenCalledTimes(2);
	});

	it.each([
		{ hits: [{ ...hit, entry: '#/other', id: 'finance.formal576.web.other' }] },
		{ status: 'clarify' }, { status: 'unavailable', hits: [] }
	])('requires confirmation of the same exact entry %#', async (patch) => {
		const { page, first, fetch, write, onDenied } = mount();
		const selection = await first();
		fetch.mockResolvedValueOnce(reply(1000, patch));
		await page.copy(selection);
		expect(onDenied).toHaveBeenCalledTimes(1);
		expect(page.state.matches).toBeNull();
		expect(write).not.toHaveBeenCalled();
	});

	it.each([[1000, 3000], [3000, 1000]])('copies a rechecked path within both deadlines %i/%i', async (initial, next) => {
		const { page, first, fetch, write } = mount();
		const selection = await first(initial, { status: 'clarify', hits: [{ ...hit, guide: hit.labels }] });
		await vi.advanceTimersByTimeAsync(200);
		fetch.mockResolvedValueOnce(reply(next));
		await page.copy(selection);
		expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ query: hit.entry });
		expect(write).toHaveBeenCalledTimes(1);
		expect(write).toHaveBeenCalledWith(hit.entry);
		expect(page.state.matches!.hits[0].guide).toBeUndefined();
		expect(page.state.notice).toBe('Page path copied');
		const left = Math.min(initial - 200, next);
		await vi.advanceTimersByTimeAsync(left - 1);
		expect(page.state.matches).not.toBeNull();
		await vi.advanceTimersByTimeAsync(1);
		expect(page.state.matches).toBeNull();
		expect(write).toHaveBeenCalledTimes(1);
	});

	it('rejects a stale selection even when the new path has the same text', async () => {
		const { page, first, fetch, write } = mount();
		const old = await first(500);
		const current = await first(2000);
		await page.copy(old);
		await vi.advanceTimersByTimeAsync(500);
		expect(page.state.matches!.hits[0]).toBe(current);
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(write).not.toHaveBeenCalled();
	});

	it('expires a hung lookup and ignores late success without affecting a newer search', async () => {
		const { page, first, fetch } = mount();
		const pending = deferred<Response>();
		fetch.mockReturnValueOnce(pending.promise);
		const outstanding = page.ask(hit.labels.en);
		await vi.advanceTimersByTimeAsync(15000);
		expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
		expect(page.state.busy).toBe(false);
		const next = await first();
		pending.resolve(reply());
		await outstanding;
		expect(page.state.matches!.hits[0]).toBe(next);
		expect(fetch).toHaveBeenCalledTimes(2);
	});

	it('ignores a late clipboard acknowledgement without replaying the write', async () => {
		const { page, first, fetch, write } = mount();
		const selection = await first(1000);
		const pending = deferred<void>();
		write.mockReturnValueOnce(pending.promise);
		fetch.mockResolvedValueOnce(reply());
		const copying = page.copy(selection);
		await vi.advanceTimersByTimeAsync(0);
		expect(write).toHaveBeenCalledTimes(1);
		vi.setSystemTime(Date.now() + 1000);
		pending.resolve(undefined);
		await copying;
		expect(page.state.notice).toBe('Results expired. Search again.');
		expect(page.state.matches).toBeNull();
		expect(write).toHaveBeenCalledTimes(1);
	});
});
