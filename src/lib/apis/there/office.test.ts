import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	financeRollbackPreview,
	getOfficeCatalog,
	officeAccessState,
	officeDeploymentState,
	officeOperationsRemaining,
	officeReviewDate,
	portfolioRollbackPreview,
	updateOfficeCatalog,
	hasOfficeNavigation,
	locateOfficePage
} from './index';

vi.mock('$lib/constants', () => ({ WEBUI_API_BASE_URL: '/api/v1' }));
afterEach(() => {
	vi.unstubAllGlobals();
});

const source = {
	version: '576',
	catalog_status: 'released_source',
	total: 1230,
	by_channel: { web: 119, api: 1034, protocol: 71, action: 6 },
	navigation_candidates: 90,
	held: 1140,
	reviewed_held_relations: 206,
	reviewed_effects: {
		distinct: 13,
		may_lock: 8,
		may_initialize: 8,
		may_contact_provider: 1,
		may_archive_pdf: 2,
		may_record_issuance: 0,
		may_save_before_read: 2
	},
	reviewed_navigation: 72,
	executable: 0
};

const overview = {
	status: 'ok',
	system: 'finance',
	session_valid_for_ms: 180000,
	source_catalog: source,
	source_deployment_status: 'unverified',
	source_verified_at: null,
	candidate_catalogs: [
		{
			...source, version: '586', catalog_status: 'candidate', total: 51, held: 51,
			navigation_candidates: 0, reviewed_held_relations: 0, reviewed_navigation: 0, reviewed_effects: undefined,
			by_channel: { web: 12, api: 22, protocol: 12, action: 5 }
		}
	],
	index: {
		status: 'ready',
		generation: 8,
		updated_at: 1800000000,
		previous_generation: 7,
		added: 1,
		changed: 0,
		removed: 0
	},
	permissions: { sync: true, rollback: false }
};

const historical = {
	system: 'share',
	source_status: 'published_source',
	release: 'd79597670898',
	observed_date: '2026-12-30',
	published_records: 1,
	pending_records: 1,
	version_difference: 'unverified',
	locatable: false,
	viewable: false,
	executable: false
};

function setup(payload: unknown, status = 200) {
	const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(payload), { status }));
	vi.stubGlobal('fetch', fetchMock);
	return fetchMock;
}

describe('Finance employee navigation', () => {
	const labels = { zh: '应付账款', en: 'Payables', ja: '買掛金' };
	const hit = {
		id: 'finance.formal576.web.payables',
		entry: '#/payables',
		labels,
		executable: false
	};
	const result = {
		status: 'located',
		version: '576',
		stage: 'released_source_catalog',
		executable: false,
		hits: [hit],
		valid_for_ms: 20000
	};
	const locate = () => locateOfficePage('test-session', '应付账款', new AbortController().signal);

	it('requires an explicit employee probe independent of catalog management', async () => {
		const mock = setup({ available: true });
		const signal = new AbortController().signal;
		expect(await hasOfficeNavigation('test-session', signal)).toBe(true);
		expect(mock.mock.calls[0][0]).toBe('/api/v1/there/office/navigation');
		setup({ available: 'true' });
		expect(await hasOfficeNavigation('test-session', signal)).toBe(false);
	});

	it('sends only the query and projects only a relative path and three labels', async () => {
		const mock = setup({
			...result,
			hits: [{ ...hit, action: 'ignored', labels: { ...labels, private: 'ignored' } }]
		});
		const response = await locate();
		expect(response.hits).toEqual([{ entry: hit.entry, labels }]);
		const [url, init] = mock.mock.calls[0];
		expect(url).toBe('/api/v1/there/office/locate');
		expect(init.method).toBe('POST');
		expect(init.redirect).toBe('error');
		expect(init.cache).toBe('no-store');
		expect(JSON.parse(init.body)).toEqual({ query: '应付账款' });
	});

	it('does not retain guidance after a lookup that only grants location', async () => {
		const guide = { zh: '查看应付款', en: 'Review bills', ja: '買掛金を確認' };
		setup({ ...result, hits: [{ ...hit, guide }] });
		expect((await locate()).hits[0].guide).toEqual(guide);
		setup(result);
		expect((await locate()).hits[0].guide).toBeUndefined();
	});

	it.each([
		null, [], { zh: 'only' }, { ...labels, extra: 'more' }, { ...labels, en: ' ' },
		{ ...labels, zh: '#/unconfirmed' }, { ...labels, ja: '<a>' }, { ...labels, en: '/api/example' },
		{ ...labels, en: 'https://example.invalid' }, { ...labels, en: 'x'.repeat(161) }
	])('rejects a malformed or actionable guide %#', async (guide) => {
		setup({ ...result, hits: [{ ...hit, guide }] });
		await expect(locate()).rejects.toMatchObject({ status: 403 });
	});

	it('does not require a lease for an empty result', async () => {
		setup({ ...result, status: 'unavailable', hits: [], valid_for_ms: undefined });
		expect((await locate()).hits).toEqual([]);
	});

	it.each([
		{ version: '586' },
		{ stage: 'candidate' },
		{ executable: true },
		{ status: 'denied' },
		{ valid_for_ms: undefined },
		{ valid_for_ms: 0 },
		{ valid_for_ms: 30001 },
		{ hits: [{ ...hit, executable: true }] },
		{ hits: [{ ...hit, id: 'finance.formal576.web.cash' }] },
		{ hits: [{ ...hit, entry: 'https://external.invalid' }] },
		{ hits: [{ ...hit, entry: '#/payables?tenant=2' }] },
		{ hits: [{ ...hit, entry: '/api/payables' }] },
		{ hits: [{ ...hit, labels: { ...labels, ja: '\u202eunsafe' } }] },
		{ status: 'clarify', hits: [hit, hit, hit, hit] }
	])('rejects invalid, expired or actionable replies', async (patch) => {
		setup({ ...result, ...patch });
		await expect(locate()).rejects.toMatchObject({ status: 403 });
	});

	it.each([0.5, 201.5, -1, true, '100', null])('rejects malformed navigation time %s', async (valid_for_ms) => {
		setup({ ...result, valid_for_ms });
		await expect(locate()).rejects.toMatchObject({ status: 403 });
	});

	it.each([[0, 20_000], [20_000, 20_000], [-1, 1], [1, -1]])(
		'rejects an elapsed or regressed navigation clock (%i, %i)',
		async (elapsed, wallElapsed) => {
			setup(result);
			const tick = vi.spyOn(performance, 'now').mockReturnValueOnce(100).mockReturnValue(100 + elapsed);
			const wall = vi.spyOn(Date, 'now').mockReturnValueOnce(100).mockReturnValue(100 + wallElapsed);
			try {
				await expect(locate()).rejects.toMatchObject({ status: 403 });
			} finally {
				tick.mockRestore();
				wall.mockRestore();
			}
		}
	);

	it.each(['elapsed', 'wall'])('expires permanently when the %s clock regresses mid-display', async (which) => {
		setup(result);
		const tick = vi.spyOn(performance, 'now').mockReturnValue(100);
		const wall = vi.spyOn(Date, 'now').mockReturnValue(100);
		try {
			const page = await locate();
			tick.mockReturnValue(101);
			wall.mockReturnValue(104);
			expect(page.remaining()).toBe(19996);
			if (which === 'elapsed') tick.mockReturnValue(100);
			else wall.mockReturnValue(103);
			expect(page.remaining()).toBe(0);
			tick.mockReturnValue(106);
			wall.mockReturnValue(106);
			expect(page.remaining()).toBe(0);
		} finally {
			tick.mockRestore();
			wall.mockRestore();
		}
	});

	it('rejects a lease spent in transit', async () => {
		const clock = vi.spyOn(performance, 'now').mockReturnValueOnce(100).mockReturnValue(21000);
		try {
			setup(result);
			await expect(locate()).rejects.toMatchObject({ status: 403 });
		} finally {
			clock.mockRestore();
		}
	});
});

describe('Historical indexes with independent privileges', () => {
	const access = {
		inventory: true,
		portfolio: true,
		sync: true,
		rollback: false,
		business_data: false,
		execute: false
	};
	const previous = {
		generation: 1,
		version: '20261229',
		updated_at: 1798500000,
		added: 7,
		changed: 0,
		removed: 0,
		matches_source: false
	};
	const current = {
		...previous,
		generation: 2,
		version: '20261230',
		updated_at: 1800000000,
		added: 1,
		matches_source: true
	};
	const index = {
		...overview.index,
		generation: 2,
		previous_generation: 1,
		history: [current, previous],
		automation: 'off',
		next_check: null
	};
	const permissions = { sync: false, rollback: true };
	const row = { ...historical, index, permissions };
	const load = (patch: object = {}, grants: unknown = access) => {
		setup({
			...overview,
			access: grants,
			reviewed_systems: [
				{ ...row, ...patch },
				{ ...row, system: 'slot' }
			]
		});
		return getOfficeCatalog('test-session');
	};

	it('retains independent grants and review dates without treating them as releases', async () => {
		const catalog = await load({ permissions: { sync: true, rollback: true } });
		const [share, slot] = catalog.reviewed_systems!;
		expect(catalog.permissions).toEqual(overview.permissions);
		expect(share.permissions).toEqual({ sync: true, rollback: true });
		expect(slot.permissions).toEqual(permissions);
		expect(share.release).toBe(historical.release);
		expect(officeReviewDate(share.index!.history![0].version)).toBe('2026-12-30');
		expect(officeReviewDate('20240229')).toBe('2024-02-29');
	});

	it('does not trust embedded writes without a verified portfolio grant', async () => {
		setup({ ...overview, reviewed_systems: [row] });
		const catalog = await getOfficeCatalog('test-session');
		expect(catalog.reviewed_systems).toEqual([historical]);
		await expect(load({}, { ...access, portfolio: false })).rejects.toMatchObject({ status: 403 });
	});

	it('retains relationship counts only for the same reviewed edition', async () => {
		const payload = await load({ historical_links: 1 });
		expect(payload.reviewed_systems![0].historical_links).toBe(1);
		expect(payload.reviewed_systems![1].historical_links).toBeUndefined();
	});

	it.each([
		['order', 6, 8],
		['share', 7, 8],
		['order', 6, 30]
	])('retains valid directed relationships for %s with %i records', async (system, records, links) => {
		const payload = await load({ system, published_records: records, historical_links: links });
		expect(payload.reviewed_systems![0].historical_links).toBe(links);
	});

	it.each([
		{ historical_links: 2 },
		{ published_records: 0, historical_links: 1 },
		{ published_records: 2, historical_links: 3 },
		{ published_records: 6, historical_links: 31 },
		{ historical_links: -1 },
		{ historical_links: true },
		{ historical_links: '1' },
		{ historical_links: 1.1 },
		{ historical_links: 1, index: { ...index, status: 'stale' } },
		{ historical_links: 1, observed_date: '2026-12-28' },
		{ historical_links: 1, index: { ...index, history: [{ ...current, matches_source: false }, previous] } }
	])('hides a stale or inconsistent relationship summary %#', async (patch) => {
		expect((await load(patch)).reviewed_systems![0].historical_links).toBeUndefined();
	});

	it.each(['share', 'order', 'slot', 'web'] as const)(
		'binds %s rollback to the verified head and inverse change',
		async (system) => {
			const head = { ...current, added: 9, removed: 2, changed: 1 };
			setup({
				...overview,
				access,
				reviewed_systems: [
					{
						...row,
						system,
						index: { ...index, added: 9, removed: 2, changed: 1, history: [head, previous] }
					}
				]
			});
			const result = await getOfficeCatalog('test-session');
			expect(portfolioRollbackPreview(result.reviewed_systems![0])).toEqual({
				system,
				from: 2,
				to: 1,
				date: '2026-12-29',
				added: 2,
				changed: 1,
				removed: 9
			});
		}
	);

	it.each([
		{ history: undefined },
		{ updated_at: index.updated_at - 1 },
		{ added: 30 },
		{ changed: 1 },
		{ removed: 1 },
		{ previous_generation: null }
	])('hides rollback for missing or conflicting historical evidence', async (patch) => {
		const result = await load({
			index: { ...index, ...patch },
			permissions: { sync: true, rollback: true }
		});
		const item = result.reviewed_systems![0];
		expect(item.permissions).toEqual({ sync: true, rollback: false });
		expect(portfolioRollbackPreview(item)).toBeUndefined();
		expect(result.reviewed_systems![1].permissions?.rollback).toBe(true);
	});

	it.each([
		{ index: undefined },
		{ permissions: undefined },
		{ permissions: null },
		{ index: null },
		{ permissions: { sync: 'true', rollback: false } },
		{ permissions: { sync: true, rollback: true, execute: true } },
		{ index: { ...index, previous_generation: 0 } },
		{ index: { ...index, generation: 3 } },
		{ index: { ...index, automation: 'retry', next_check: null } },
		{ index: { ...index, status: 'active' } },
		{ index: { ...index, updated_at: -1 } },
		{ index: { ...index, history: [{ ...current, version: '576' }, previous] } },
		{ index: { ...index, history: [{ ...current, version: '20260229' }, previous] } },
		{ index: { ...index, history: [{ ...current, version: '20261301' }, previous] } },
		{ index: { ...index, history: [{ ...current, version: '202612300' }, previous] } },
		{ index: { ...index, history: [current, { ...previous, extra: 'bad' }] } },
		{ index: { ...index, history: [previous, current] } }
	])('isolates one invalid historical index without blocking the others', async (patch) => {
		const catalog = await load(patch);
		expect(catalog.reviewed_systems![0]).toEqual(historical);
		expect(catalog.reviewed_systems![1].permissions).toEqual(permissions);
		expect(catalog.index).toEqual(overview.index);
	});

	it.each([
		{ source_status: 'pending_review' },
		{ source_status: 'unverified' },
		{ observed_date: null },
		{ observed_date: '2026-02-29' },
		{ release: null },
		{ index: { ...index, status: 'source_unavailable' } }
	])('blocks historical writes if the source cannot be used', async (patch) => {
		const catalog = await load({ ...patch, permissions: { sync: true, rollback: true } });
		expect(catalog.reviewed_systems![0].permissions).toEqual({ sync: false, rollback: false });
	});

	it.each([
		{ ...index, status: 'damaged' },
		{ ...index, status: 'empty' },
		{
			...index,
			status: 'empty',
			generation: 0,
			history: [],
			previous_generation: null,
			updated_at: null
		},
		{ ...index, generation: 1, history: [previous], previous_generation: null }
	])('only allows granted manual sync when rollback is unsafe', async (state) => {
		const catalog = await load({ index: state, permissions: { sync: true, rollback: true } });
		expect(catalog.reviewed_systems![0].permissions).toEqual({ sync: true, rollback: false });
	});

	it.each(['share', 'order', 'slot', 'web'] as const)(
		'binds %s actions to a fixed scoped endpoint, one receipt and the visible generation',
		async (system) => {
			for (const action of ['sync', 'rollback'] as const) {
				const mock = setup({ status: 'applied', extra: 'ignored' });
				const signal = new AbortController().signal;
				const key = `test-${system}-${action}`;
				expect(await updateOfficeCatalog('test-session', action, 2, key, signal, system)).toEqual({
					status: 'applied'
				});
				expect(mock).toHaveBeenCalledOnce();
				const [url, options] = mock.mock.calls[0];
				expect(url).toBe(`/api/v1/there/office/catalog/${system}/${action}`);
				expect(options.headers.get('Authorization')).toBe('Bearer test-session');
				expect(options.headers.get('Idempotency-Key')).toBe(key);
				expect(options.signal).toBeInstanceOf(AbortSignal);
				expect(options.signal.aborted).toBe(false);
				expect(options.method).toBe('POST');
				expect(options.redirect).toBe('error');
				expect(JSON.parse(options.body)).toEqual({ expected_generation: 2 });
			}
		}
	);

	it.each(['finance', '', '../web', 'unknown', 'share/rollback', null])(
		'never submits a dynamic path or falls back to Finance for %s',
		async (system) => {
			const mock = setup({ status: 'applied' });
			await expect(
				updateOfficeCatalog('test-session', 'sync', 2, 'test', undefined, system as 'share')
			).rejects.toMatchObject({ status: 403 });
			expect(mock).not.toHaveBeenCalled();
		}
	);

	it.each([403, 404, 409, 422, 503])(
		'does not retry a historical write after %i',
		async (status) => {
			const mock = setup({ detail: 'catalog_update_failed' }, status);
			await expect(
				updateOfficeCatalog('test-session', 'rollback', 2, 'test', undefined, 'web')
			).rejects.toMatchObject({ status, catalogUpdateFailed: status === 422 });
			expect(mock).toHaveBeenCalledOnce();
		}
	);
});

describe('Bounded catalog reads and writes', () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	function stalledRequest() {
		const pending = vi.fn().mockImplementation(
			(_url: string, init: RequestInit) =>
				new Promise((_, reject) => {
					init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
				})
		);
		vi.stubGlobal('fetch', pending);
		return pending;
	}

	it.each(['navigation', 'read', 'sync', 'rollback'] as const)(
		'cancels %s when the parent page goes away',
		async (action) => {
			const parent = new AbortController();
			const mock = stalledRequest();
			const request =
				action === 'navigation'
					? hasOfficeNavigation('test', parent.signal)
					: action === 'read'
						? getOfficeCatalog('test', parent.signal)
						: updateOfficeCatalog('test', action, 2, 'once', parent.signal, 'order');
			const pending = expect(request).rejects.toMatchObject({ name: 'AbortError' });
			parent.abort();
			await pending;
			expect(mock).toHaveBeenCalledOnce();
			expect(mock.mock.calls[0][1].signal.aborted).toBe(true);
		}
	);

	it.each(['navigation', 'read', 'sync', 'rollback'] as const)(
		'bounds %s without replaying a write or blocking readback',
		async (action) => {
			vi.useFakeTimers();
			const parent = new AbortController();
			const mock = stalledRequest();
			const request =
				action === 'navigation'
					? hasOfficeNavigation('test', parent.signal)
					: action === 'read'
						? getOfficeCatalog('test', parent.signal)
						: updateOfficeCatalog('test', action, 2, 'once', parent.signal, 'slot');
			const pending = expect(request).rejects.toMatchObject({ name: 'AbortError' });
			await vi.advanceTimersByTimeAsync(action === 'read' || action === 'navigation' ? 14999 : 29999);
			expect(mock.mock.calls[0][1].signal.aborted).toBe(false);
			await vi.advanceTimersByTimeAsync(1);
			await pending;
			expect(parent.signal.aborted).toBe(false);
			expect(mock).toHaveBeenCalledOnce();
			setup(overview);
			expect(await getOfficeCatalog('test', parent.signal)).toEqual(overview);
			expect(vi.getTimerCount()).toBe(0);
		}
	);

	it.each([
		['parent', 200],
		['parent', 422],
		['timeout', 200],
		['timeout', 422]
	] as const)('discards the late body after %s cancellation (HTTP %i)', async (cause, status) => {
		vi.useFakeTimers();
		const parent = new AbortController();
		const payload = status === 200 ? { status: 'applied' } : { detail: 'catalog_update_failed' };
		const body = vi.fn(async () => {
			// Even a reader ignoring cancellation can finish parsing JSON.
			if (cause === 'parent') parent.abort();
			else vi.advanceTimersByTime(30000);
			return payload;
		});
		const send = vi.fn().mockResolvedValue({ ok: status === 200, status, json: body });
		vi.stubGlobal('fetch', send);
		await expect(
			updateOfficeCatalog('test', 'sync', 8, 'original', parent.signal)
		).rejects.toMatchObject({ name: 'AbortError' });
		expect(body).toHaveBeenCalledOnce();
		expect(send).toHaveBeenCalledOnce();
		expect(parent.signal.aborted).toBe(cause === 'parent');
		expect(vi.getTimerCount()).toBe(0);

		// Only a fresh, explicit retry may confirm the original failure.
		const retry = setup({ detail: 'catalog_update_failed' }, 422);
		await expect(updateOfficeCatalog('test', 'sync', 8, 'original')).rejects.toMatchObject({
			status: 422, catalogUpdateFailed: true
		});
		expect(retry).toHaveBeenCalledOnce();
		expect(retry.mock.calls[0][1].headers.get('Idempotency-Key')).toBe('original');
		expect(vi.getTimerCount()).toBe(0);
	});

	it('never sends a write from a closed page', async () => {
		const parent = new AbortController();
		parent.abort();
		const mock = stalledRequest();
		await expect(
			updateOfficeCatalog('test', 'sync', 0, 'once', parent.signal, 'web')
		).rejects.toMatchObject({ name: 'AbortError' });
		expect(mock).not.toHaveBeenCalled();
	});
});

describe('Systems and Monitor read-only snapshot', () => {
	const snapshot = {
		checked_at: 1800000000.125,
		oldest_observed_at: 1799999999.75,
		valid_for_ms: 30000,
		source_status: 'recent_snapshot',
		local_restore: 'consistent',
		asset_binding: 'unverified',
		independent_restore: 'unverified',
		audit_status: 'normal'
	} as const;
	const access = {
		inventory: true,
		portfolio: false,
		sync: true,
		rollback: false,
		business_data: false,
		execute: false
	};

	it('never infers operations access from catalog or portfolio access', async () => {
		for (const rights of [undefined, access, { ...access, portfolio: true }]) {
			setup({ ...overview, access: rights });
			expect(await getOfficeCatalog('test-session')).not.toHaveProperty('operations');
		}
	});

	it.each([
		{},
		{ oldest_observed_at: snapshot.checked_at, audit_status: 'warning', valid_for_ms: 1 },
		{ source_status: 'stale', audit_status: 'full', asset_binding: 'confirmed' },
		{ source_status: 'missing', oldest_observed_at: null, local_restore: 'unverified' },
		{ independent_restore: 'confirmed' },
		{
			source_status: 'unverified',
			oldest_observed_at: null,
			local_restore: 'unverified',
			audit_status: 'unverified'
		}
	])('accepts only a scoped status summary on the original catalog GET', async (patch) => {
		const operations = { ...snapshot, ...patch };
		const fetch = setup({ ...overview, access, operations });
		const catalog = await getOfficeCatalog('test-session');
		expect(catalog.operations).toEqual(operations);
		expect(catalog.access).toEqual(access);
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(fetch.mock.calls[0][0]).toBe('/api/v1/there/office/catalog');
		expect(fetch.mock.calls[0][1].cache).toBe('no-store');
	});

	it.each([
		null,
		[],
		'allowed',
		{ ...snapshot, raw: 'private' },
		{ ...snapshot, checked_at: null },
		{ ...snapshot, checked_at: 0 },
		{ ...snapshot, checked_at: 1e12 },
		{ ...snapshot, checked_at: 253402300800 },
		{ ...snapshot, oldest_observed_at: 0 },
		{ ...snapshot, oldest_observed_at: snapshot.checked_at + 0.001 },
		{ ...snapshot, oldest_observed_at: null },
		{ ...snapshot, source_status: 'stale', oldest_observed_at: null },
		{ ...snapshot, source_status: 'missing' },
		{ ...snapshot, local_restore: 'unverified' },
		{ ...snapshot, source_status: 'missing', oldest_observed_at: null },
		{
			...snapshot,
			source_status: 'missing',
			oldest_observed_at: null,
			independent_restore: 'confirmed'
		},
		{
			...snapshot,
			source_status: 'unverified',
			oldest_observed_at: null,
			local_restore: 'unverified',
			asset_binding: 'confirmed'
		},
		{ ...snapshot, source_status: 'unverified' },
		{ ...snapshot, source_status: 'live', oldest_observed_at: null },
		{ ...snapshot, valid_for_ms: -1 },
		{ ...snapshot, valid_for_ms: 0 },
		{ ...snapshot, valid_for_ms: 1.1 },
		{ ...snapshot, valid_for_ms: 30001 },
		{ ...snapshot, valid_for_ms: '30000' },
		{ ...snapshot, local_restore: 'confirmed' },
		{ ...snapshot, asset_binding: 'consistent' },
		{ ...snapshot, independent_restore: 'confirmed', local_restore: 'unverified' },
		{ ...snapshot, independent_restore: 'consistent' },
		{ ...snapshot, audit_status: 'healthy' },
		{ ...snapshot, audit_status: undefined }
	])('drops an invalid operations section without blocking Finance', async (operations) => {
		setup({ ...overview, access, operations });
		const catalog = await getOfficeCatalog('test-session');
		expect(catalog).not.toHaveProperty('operations');
		expect(catalog).toEqual({ ...overview, access });
	});

	it('discards the status for a legacy response with no explicit inventory rights', async () => {
		setup({ ...overview, access: undefined, operations: snapshot });
		expect(await getOfficeCatalog('test-session')).not.toHaveProperty('operations');
	});

	it('deducts the entire request time and hides on expiry or clock reversal', () => {
		expect(officeOperationsRemaining(snapshot, 125, 625.5)).toBe(29499);
		expect(officeOperationsRemaining(snapshot, 125, 30125)).toBe(0);
		expect(officeOperationsRemaining(snapshot, 125, 30126)).toBe(0);
		expect(officeOperationsRemaining(snapshot, 125, 124)).toBe(0);
	});
});

describe('Finance source access and verification', () => {
	const access = {
		inventory: true,
		portfolio: false,
		sync: true,
		rollback: false,
		business_data: false,
		execute: false
	} as const;
	const load = async (patch: object) => {
		setup({ ...overview, access, ...patch });
		return getOfficeCatalog('test-session');
	};

	const confirmed = {
		source_deployment_status: 'source_version_confirmed',
		source_verified_at: 1800000000.125
	};

	it.each([undefined, null, '500', false, -1, 0, 1.5, 180001, Number.MAX_SAFE_INTEGER])(
		'rejects a missing or invalid catalog login lifetime (%s)',
		async (session_valid_for_ms) => {
			await expect(load({ session_valid_for_ms })).rejects.toMatchObject({ status: 403 });
		}
	);

	it.each([1, 180000])('accepts a bounded catalog login lifetime of %i ms', async (session_valid_for_ms) => {
		const clock = vi.spyOn(performance, 'now').mockReturnValue(100);
		const wall = vi.spyOn(Date, 'now').mockReturnValue(100);
		try {
			expect((await load({ session_valid_for_ms })).session_valid_for_ms).toBe(session_valid_for_ms);
		} finally {
			clock.mockRestore();
			wall.mockRestore();
		}
	});

	it.each([[0, 5], [5, 0], [5, 5], [-1, 1], [1, -1]])(
		'rejects elapsed or regressed clocks during a catalog probe (%i, %i)',
		async (elapsed, wallElapsed) => {
			const clock = vi.spyOn(performance, 'now').mockReturnValueOnce(100).mockReturnValue(100 + elapsed);
			const wall = vi.spyOn(Date, 'now').mockReturnValueOnce(100).mockReturnValue(100 + wallElapsed);
			try {
				await expect(load({ session_valid_for_ms: 5 })).rejects.toMatchObject({ status: 403 });
			} finally {
				clock.mockRestore();
				wall.mockRestore();
			}
		}
	);

	it('uses the GET start time for expiration including time in transit', async () => {
		const catalog = await load({ ...confirmed, source_valid_for_ms: 300000 });
		const start = 125;
		expect(officeDeploymentState(catalog, start, start + 500)).toEqual({
			status: 'source_version_confirmed',
			remaining: 299500
		});
		expect(officeDeploymentState(catalog, start, start + 300000)).toEqual({
			status: 'expired_attestation',
			remaining: 0
		});
		const spent = await load({ ...confirmed, source_valid_for_ms: 1 });
		expect(officeDeploymentState(spent, start, start + 2).status).toBe('expired_attestation');
	});

	it('never confirms a deployment from legacy or offline evidence', async () => {
		const legacy = await load(confirmed);
		const offline = await load({
			...confirmed,
			source_valid_for_ms: 20000,
			index: { ...overview.index, status: 'source_unavailable' }
		});
		for (const catalog of [legacy, offline]) {
			expect(officeDeploymentState(catalog, 1, 2)).toEqual({ status: 'unverified', remaining: 0 });
		}
	});

	it.each([0, -1, 300001, 0.5, null, '300000', true])(
		'rejects an invalid verification duration',
		async (source_valid_for_ms) => {
			await expect(load({ ...confirmed, source_valid_for_ms })).rejects.toMatchObject({
				status: 403
			});
		}
	);

	it('does not allow a duration without verified evidence', async () => {
		await expect(load({ source_valid_for_ms: 5000 })).rejects.toMatchObject({ status: 403 });
	});

	it('shows only the confirmed rights, independently of production verification', async () => {
		const catalog = await load({
			source_deployment_status: 'source_version_confirmed',
			source_verified_at: 1800000000.125
		});
		expect(officeAccessState(catalog.access, 'inventory')).toBe('allowed');
		expect(officeAccessState(catalog.access, 'sync')).toBe('allowed');
		for (const right of ['portfolio', 'rollback', 'business_data', 'execute'] as const) {
			expect(officeAccessState(catalog.access, right)).toBe('denied');
		}
	});

	it('does not infer access from historical records on legacy servers', async () => {
		const catalog = await load({ access: undefined, reviewed_systems: [historical] });
		expect(catalog.permissions).toEqual(overview.permissions);
		for (const right of ['inventory', 'portfolio', 'sync', 'rollback'] as const) {
			expect(officeAccessState(catalog.access, right)).toBe('unknown');
		}
		expect(officeAccessState(catalog.access, 'business_data')).toBe('denied');
		expect(officeAccessState(catalog.access, 'execute')).toBe('denied');
	});

	it('reports separate authorization even when the historical source is unavailable', async () => {
		for (const reviewed_systems of [undefined, [], [historical]]) {
			const result = await load({ access: { ...access, portfolio: true }, reviewed_systems });
			expect(officeAccessState(result.access, 'portfolio')).toBe('allowed');
		}
		const refreshed = await load({ reviewed_systems: [] });
		expect(officeAccessState(refreshed.access, 'portfolio')).toBe('denied');
	});

	const adjacent = {
		...overview.index,
		generation: 2,
		previous_generation: 1,
		history: [2, 1].map((generation) => ({
			generation,
			version: '576',
			updated_at: overview.index.updated_at + (generation - 2) * 60,
			matches_source: generation === 2,
			added: 1,
			changed: 0,
			removed: 0
		}))
	};
	it('distinguishes a current adjacent rollback grant from sync', async () => {
		const permissions = { sync: false, rollback: true };
		const catalog = await load({ access: { ...access, ...permissions }, permissions, index: adjacent });
		expect(officeAccessState(catalog.access, 'rollback')).toBe('allowed');
		expect(officeAccessState(catalog.access, 'sync')).toBe('denied');
		expect(financeRollbackPreview(catalog)).toEqual({
			from: 2, to: 1, version: '576', updated: adjacent.history[1].updated_at,
			added: 0, changed: 0, removed: 1
		});
	});

	it.each([
		{ history: undefined },
		{ status: 'damaged' },
		{ status: 'empty' },
		{ updated_at: adjacent.updated_at - 1 },
		{ added: 3 },
		{ removed: 2 },
		{ changed: 1 },
		{ history: [{ ...adjacent.history[0], version: '586' }, adjacent.history[1]] }
	])('withholds Finance rollback without a consistent current edition', async (patch) => {
		const permissions = { sync: true, rollback: true };
		const catalog = await load({
			access: { ...access, ...permissions }, permissions, index: { ...adjacent, ...patch }
		});
		expect(catalog.permissions).toEqual({ sync: true, rollback: false });
		expect(catalog.access?.rollback).toBe(false);
		expect(financeRollbackPreview(catalog)).toBeUndefined();
	});

	it('withholds Finance rollback when an older server omits the access decision', async () => {
		const permissions = { sync: false, rollback: true };
		const result = await load({ access: undefined, permissions, index: adjacent });
		expect(result.permissions.rollback).toBe(false);
		expect(financeRollbackPreview(result)).toBeUndefined();
	});

	it.each([
		{ access: null },
		{ access: { ...access, inventory: false } },
		{ access: { ...access, inventory: 'true' } },
		{ access: { ...access, portfolio: undefined } },
		{ access: { ...access, portfolio: 'false' } },
		{ access: { ...access, sync: false } },
		{ access: { ...access, rollback: true } },
		{ access: { ...access, business_data: true } },
		{ access: { ...access, execute: true } },
		{ access: { ...access, execute: undefined } },
		{ access: { ...access, extra: true } },
		{ reviewed_systems: [historical] },
		{ source_deployment_status: 'verified' },
		{ source_deployment_status: 'expired_attestation', source_verified_at: 1800000000 },
		{ source_deployment_status: 'source_version_confirmed', source_verified_at: 0 }
	])('rejects missing or inconsistent rights and deployment evidence', async (patch) => {
		await expect(load(patch)).rejects.toMatchObject({ status: 403 });
	});

	it.each([
		{ ...overview.index, status: 'source_unavailable' },
		{ ...overview.index, generation: 1, previous_generation: null },
		{ ...overview.index, previous_generation: null }
	])('rejects an unusable rollback grant', async (index) => {
		const permissions = { sync: false, rollback: true };
		await expect(
			load({ access: { ...access, ...permissions }, permissions, index })
		).rejects.toMatchObject({
			status: 403
		});
	});
});

describe('Finance index history and automatic checks', () => {
	const rows = Array.from({ length: 5 }, (_, position) => ({
		generation: overview.index.generation - position,
		version: '576',
		updated_at: overview.index.updated_at - position * 300,
		added: 1,
		changed: 0,
		removed: 0,
		matches_source: position === 0
	}));
	const due = 1800000600;

	it.each([
		{ added: 0, changed: 0, removed: 0 },
		{ added: 1, changed: 2, removed: 3 }
	])('keeps source differences separate from the latest generation', async (source_delta) => {
		const history = rows.map((row) => ({ ...row, matches_source: false }));
		const payload = { ...overview, index: { ...overview.index, status: 'stale', history, source_delta } };
		setup(payload);
		expect(await getOfficeCatalog('test-session')).toEqual(payload);
	});

	it.each([
		{ added: -1, changed: 0, removed: 0 },
		{ added: 0, changed: true, removed: 0 },
		{ added: 0, changed: 0, removed: 1.5 },
		{ added: 89, changed: 2, removed: 0 },
		{ added: 0, changed: 0, removed: 9999 },
		{ added: 90, changed: 0, removed: 0 },
		{ added: 0, changed: 0, removed: 0, message: 'unverified' },
		{ added: 0, changed: 0 },
		null
	])('rejects malformed or impossible pending counts', async (source_delta) => {
		const history = rows.map((row) => ({ ...row, matches_source: false }));
		setup({ ...overview, index: { ...overview.index, status: 'stale', history, source_delta } });
		await expect(getOfficeCatalog('test-session')).rejects.toMatchObject({ status: 403 });
	});

	it.each(['damaged', 'source_unavailable', 'failed', 'ready', 'empty', 'stale'])(
		'rejects pending changes inconsistent with %s status or a matching head',
		async (status) => {
			const source_delta = { added: 1, changed: 0, removed: 0 };
			setup({ ...overview, index: { ...overview.index, status, history: rows, source_delta } });
			await expect(getOfficeCatalog('test-session')).rejects.toMatchObject({ status: 403 });
		}
	);

	it.each([
		{ automation: 'off', next_check: null },
		{ automation: 'paused', paused: true, next_check: null },
		{ automation: 'scheduled', next_check: due },
		{ automation: 'retry', next_check: due, retry_at: due }
	])('accepts %s with a continuous five-generation history', async (schedule) => {
		const payload = { ...overview, index: { ...overview.index, history: rows, ...schedule } };
		setup(payload);
		expect(await getOfficeCatalog('test-session')).toEqual(payload);
	});

	it('accepts empty, initial and pre-automation indexes', async () => {
		for (const extra of [
			{ generation: 0, status: 'empty', history: [], previous_generation: null, updated_at: null },
			{ generation: 1, history: [{ ...rows[0], generation: 1 }], previous_generation: null },
			{ paused: true },
			{ retry_at: due }
		]) {
			const payload = { ...overview, index: { ...overview.index, ...extra } };
			setup(payload);
			expect(await getOfficeCatalog('test-session')).toEqual(payload);
		}
	});

	it.each([
		{ next_check: null },
		{ automation: 'off' },
		{ automation: 'unknown', next_check: null },
		{ automation: 'off', next_check: due },
		{ automation: 'paused', paused: false, next_check: null },
		{ automation: 'scheduled', paused: true, next_check: due },
		{ automation: 'scheduled', next_check: due, retry_at: due },
		{ automation: 'scheduled', next_check: null },
		{ automation: 'scheduled', next_check: 0 },
		{ automation: 'scheduled', next_check: due + 0.5 },
		{ automation: 'scheduled', next_check: due * 1000 },
		{ automation: 'retry', next_check: due, retry_at: due + 1 },
		{ automation: 'retry', next_check: due },
		{ automation: 'retry', next_check: null, retry_at: null }
	])('rejects an inconsistent automatic check', async (patch) => {
		setup({ ...overview, index: { ...overview.index, ...patch } });
		await expect(getOfficeCatalog('test-session')).rejects.toMatchObject({ status: 403 });
	});

	it.each([
		{ history: null },
		{ history: [] },
		{ history: rows.slice(0, 4) },
		{ history: [...rows, { ...rows[4], generation: 3 }] },
		{ history: [...rows].reverse() },
		{ history: [rows[0], ...rows.slice(2), rows[4]] },
		{ generation: 0, history: [{ ...rows[0], generation: 0 }] }
	])('rejects incomplete or misordered history', async (patch) => {
		setup({ ...overview, index: { ...overview.index, ...patch } });
		await expect(getOfficeCatalog('test-session')).rejects.toMatchObject({ status: 403 });
	});

	it.each([
		{ generation: 7 },
		{ version: 576 },
		{ version: '' },
		{ version: '576-beta' },
		{ version: '1234567890123' },
		{ updated_at: 0 },
		{ updated_at: 10.5 },
		{ added: -1 },
		{ changed: 0.5 },
		{ removed: 10001 },
		{ matches_source: 'true' },
		{ matches_source: undefined },
		{ private: 'unexpected' }
	])('rejects invalid fields and extra metadata in history rows', async (patch) => {
		const history = [{ ...rows[0], ...patch }, ...rows.slice(1)];
		setup({ ...overview, index: { ...overview.index, history } });
		await expect(getOfficeCatalog('test-session')).rejects.toMatchObject({ status: 403 });
	});
});

describe('THERE business catalog', () => {
	const detail = {
		linked_roots: 74, linked_in_policy: 65, web: 29, api: 755, get: 266, protocol: 71, action: 6
	};
	const reviewed = { ...source, reviewed_held_relations: 279, review_coverage: detail };

	const groups = {
		review_workflow: 1, possible_initialization: 3, provider_review: 6,
		individual_scope: 3, separate_identity: 3, aggregation: 2
	};

	// The old and current projections both add up individually. Mixing
	// publication counts must fail even when the page policy is unchanged.
	it.each([
		[303, 731, 242, true], [306, 728, 239, true],
		[306, 731, 242, false], [303, 728, 239, false],
		[306, 728, 242, false], [306, 731, 239, false]
	] as const)('checks attachment review totals %i/%i/%i', async (links, api, get, allowed) => {
		const source_catalog = {
			...reviewed, reviewed_held_relations: links,
			review_coverage: { ...detail, api, get }, navigation_review: groups,
			reviewed_effects: {
				distinct: links === 306 ? 49 : 46, may_lock: 18, may_initialize: 18,
				may_contact_provider: 1, may_archive_pdf: 3,
				may_record_issuance: links === 306 ? 35 : 33, may_save_before_read: links === 306 ? 3 : 2
			}
		};
		setup({ ...overview, source_catalog });
		const request = getOfficeCatalog('test-session');
		if (allowed) expect((await request).source_catalog).toEqual(source_catalog);
		else await expect(request).rejects.toMatchObject({ status: 403 });
	});

	it('accepts the excluded-page review strictly as aggregate source counts', async () => {
		setup({ ...overview, source_catalog: { ...reviewed, navigation_review: groups } });
		expect((await getOfficeCatalog('test-session')).source_catalog.navigation_review).toEqual(groups);
	});

	it.each([
		null, 0, '18', [], {}, { ...groups, aggregation: 3 }, { ...groups, review_workflow: true },
		{ ...groups, provider_review: '6' }, { ...groups, review_workflow: 2, aggregation: 1 },
		{ ...groups, individual_scope: undefined }, { ...groups, pages: ['private'] }
	])('rejects malformed or changed navigation groups %#', async (navigation_review) => {
		setup({ ...overview, source_catalog: { ...reviewed, navigation_review } });
		await expect(getOfficeCatalog('test-session')).rejects.toMatchObject({ status: 403 });
	});

	it.each([
		{ review_coverage: undefined }, { review_coverage: { ...detail, linked_roots: 75 } },
		{ reviewed_navigation: undefined }
	])('refuses groups detached from their reviewed partition %#', async (change) => {
		setup({ ...overview, source_catalog: { ...reviewed, navigation_review: groups, ...change } });
		await expect(getOfficeCatalog('test-session')).rejects.toMatchObject({ status: 403 });
	});

	it('never assigns the released navigation backlog to a candidate', async () => {
		setup({ ...overview, candidate_catalogs: [{ ...overview.candidate_catalogs[0], navigation_review: groups }] });
		await expect(getOfficeCatalog('test-session')).rejects.toMatchObject({ status: 403 });
	});

	it.each([0, 28, 65])('accepts %i reviewed guides linked to policy pages', async (reviewed_guides) => {
		setup({ ...overview, source_catalog: { ...reviewed, reviewed_guides } });
		expect((await getOfficeCatalog('test-session')).source_catalog.reviewed_guides).toBe(reviewed_guides);
	});

	it.each([66, 72, -1, 1.2, null, true, '28'])('refuses invalid guide coverage %#', async (reviewed_guides) => {
		setup({ ...overview, source_catalog: { ...reviewed, reviewed_guides } });
		await expect(getOfficeCatalog('test-session')).rejects.toMatchObject({ status: 403 });
	});

	it.each([[72, 7], [66, 1], [7, 7], [65, 0]])(
		'accepts %i guides including %i reviewed solely from the page',
		async (reviewed_guides, page_only_guides) => {
			setup({ ...overview, source_catalog: { ...reviewed, reviewed_guides, page_only_guides } });
			expect((await getOfficeCatalog('test-session')).source_catalog).toMatchObject({
				reviewed_guides, page_only_guides, review_coverage: detail
			});
		}
	);

	it.each([
		[72, 8], [72, 6], [73, 7], [6, 7], [65, -1], [65, 1.2], [65, true],
		[65, '7'], [65, null], [undefined, 0], [undefined, 7]
	])('refuses inconsistent page evidence %#', async (reviewed_guides, page_only_guides) => {
		setup({ ...overview, source_catalog: { ...reviewed, reviewed_guides, page_only_guides } });
		await expect(getOfficeCatalog('test-session')).rejects.toMatchObject({ status: 403 });
	});

	it('refuses page evidence with no source coverage', async () => {
		setup({ ...overview, source_catalog: { ...source, page_only_guides: 0 } });
		await expect(getOfficeCatalog('test-session')).rejects.toMatchObject({ status: 403 });
	});

	it('refuses page evidence on the separate candidate', async () => {
		setup({ ...overview, candidate_catalogs: [{ ...overview.candidate_catalogs[0], page_only_guides: 0 }] });
		await expect(getOfficeCatalog('test-session')).rejects.toMatchObject({ status: 403 });
	});

	it('keeps linked roots separate from local policy and held Web records', async () => {
		setup({ ...overview, source_catalog: reviewed });
		const result = await getOfficeCatalog('test-session');
		expect(result.source_catalog.review_coverage).toEqual(detail);
		expect(result.candidate_catalogs[0]).not.toHaveProperty('review_coverage');
	});

	it.each([
		{ linked_roots: 91 }, { linked_roots: 0 }, { linked_in_policy: 73 },
		{ linked_in_policy: 75 }, { linked_in_policy: 55 }, { linked_in_policy: 1.25 },
		{ web: 0, api: 784 }, { api: 756 }, { get: 267 }, { get: '266' },
		{ protocol: -1 }, { action: false }, { path: 'unreviewed' }, { web: undefined }
	])('rejects inconsistent review counts before display %#', async (patch) => {
		setup({ ...overview, source_catalog: { ...reviewed, review_coverage: { ...detail, ...patch } } });
		await expect(getOfficeCatalog('test-session')).rejects.toMatchObject({ status: 403 });
	});

	it.each([null, [], false, 'missing'])('rejects malformed review counts %#', async (review_coverage) => {
		setup({ ...overview, source_catalog: { ...reviewed, review_coverage } });
		await expect(getOfficeCatalog('test-session')).rejects.toMatchObject({ status: 403 });
	});

	it('accepts two additional price-list save-before-read routes only on the released source', async () => {
		setup(overview);
		const { source_catalog, candidate_catalogs } = await getOfficeCatalog('test-session');
		expect(source_catalog.reviewed_effects).toEqual(source.reviewed_effects);
		expect(candidate_catalogs[0]).not.toHaveProperty('reviewed_effects');
	});

	it.each([
		{ version: '586' },
		{ version: '576-dev' },
		{ total: 1281 },
		{ held: 1139 },
		{ navigation_candidates: 91 },
		{ reviewed_navigation: 73 },
		{ reviewed_guides: 1 },
		{ reviewed_navigation: null },
		{ reviewed_navigation: false },
		{ reviewed_effects: undefined },
		{ reviewed_effects: null },
		{ reviewed_effects: {} },
		{ reviewed_effects: { ...source.reviewed_effects, distinct: 11, may_save_before_read: undefined } },
		{ reviewed_effects: { ...source.reviewed_effects, distinct: 9 } },
		{ reviewed_effects: { ...source.reviewed_effects, distinct: 22 } },
		{ reviewed_effects: { ...source.reviewed_effects, may_lock: 12 } },
		{ reviewed_effects: { ...source.reviewed_effects, may_save_before_read: -1 } },
		{ reviewed_effects: { ...source.reviewed_effects, may_save_before_read: 14 } },
		{ reviewed_effects: { ...source.reviewed_effects, may_save_before_read: '2' } },
		{ reviewed_effects: { ...source.reviewed_effects, distinct: 7 } },
		{ reviewed_effects: { ...source.reviewed_effects, distinct: 207, may_lock: 207 } },
		{ reviewed_effects: { ...source.reviewed_effects, may_initialize: false } },
		{ reviewed_effects: { ...source.reviewed_effects, may_lock: -1 } },
		{ reviewed_effects: { ...source.reviewed_effects, may_archive_pdf: 1.5 } },
		{ reviewed_effects: { ...source.reviewed_effects, may_record_issuance: undefined } },
		{ reviewed_effects: { ...source.reviewed_effects, may_record_issuance: -1 } },
		{ reviewed_effects: { ...source.reviewed_effects, may_record_issuance: 12 } },
		{ reviewed_effects: { ...source.reviewed_effects, may_record_issuance: '1' } },
		{ reviewed_effects: { ...source.reviewed_effects, may_contact_provider: '1' } },
		{ reviewed_effects: { ...source.reviewed_effects, route: '/private' } },
		{ reviewed_held_relations: 1141 },
		{ reviewed_held_relations: 546 },
		{ executable: 1 },
		{ by_channel: { ...source.by_channel, web: 120, api: 1033 } },
		{ by_channel: { ...source.by_channel, extra: 1 } }
	])('rejects mixed or impossible released coverage before rendering', async (patch) => {
		setup({ ...overview, source_catalog: { ...source, ...patch } });
		await expect(getOfficeCatalog('test-session')).rejects.toMatchObject({ status: 403 });
	});

	it('counts overlapping issuance warnings without treating them as receipt', async () => {
		const effects = { ...source.reviewed_effects, may_record_issuance: 11 };
		setup({ ...overview, source_catalog: { ...source, reviewed_effects: effects } });
		expect((await getOfficeCatalog('test-session')).source_catalog.reviewed_effects).toEqual(effects);
	});

	it('rejects an executable candidate even from a legacy source without status', async () => {
		setup({ ...overview, candidate_catalogs: [{ ...overview.candidate_catalogs[0], executable: 1 }] });
		await expect(getOfficeCatalog('test-session')).rejects.toMatchObject({ status: 403 });
	});

	const candidate = {
		...overview.candidate_catalogs[0],
		total: 51,
		held: 51,
		navigation_candidates: 0,
		by_channel: { web: 12, api: 22, protocol: 12, action: 5 }
	};

	it.each(['absent', 'unavailable'] as const)(
		'keeps the released source visible when candidate evidence is %s',
		async (candidate_source_status) => {
			const data = { ...overview, candidate_source_status, candidate_catalogs: [] };
			setup(data);
			expect(await getOfficeCatalog('test-session')).toEqual(data);
		}
	);

	it('accepts verified candidate evidence even when the employee index is damaged', async () => {
		const data = {
			...overview,
			candidate_source_status: 'verified',
			candidate_catalogs: [candidate],
			index: { ...overview.index, status: 'damaged' },
			permissions: { sync: false, rollback: false }
		};
		setup(data);
		expect(await getOfficeCatalog('test-session')).toEqual(data);
	});

	it.each([
		{ total: 50 },
		{ held: 50 },
		{ navigation_candidates: 1 },
		{ reviewed_navigation: 1 },
		{ reviewed_guides: 0 },
		{ executable: 1 },
		{ reviewed_held_relations: 1 },
		{ reviewed_effects: source.reviewed_effects },
		{ review_coverage: detail },
		{ by_channel: { ...candidate.by_channel, api: 23 } },
		{ by_channel: { ...candidate.by_channel, web: 11, protocol: 13 } },
		{ by_channel: { ...candidate.by_channel, api: 21, action: 6 } },
		{ by_channel: { ...candidate.by_channel, extra: 1 } }
	])('rejects incorrect counts in the verified 586 inventory', async (patch) => {
		setup({
			...overview,
			candidate_source_status: 'verified',
			candidate_catalogs: [{ ...candidate, ...patch }]
		});
		await expect(getOfficeCatalog('test-session')).rejects.toMatchObject({ status: 403 });
	});

	it.each([
		{ candidate_source_status: 'unknown' },
		{ candidate_source_status: null, candidate_catalogs: [] },
		{ candidate_source_status: 'unavailable' },
		{ candidate_source_status: 'absent' },
		{ candidate_source_status: 'verified', candidate_catalogs: [] },
		{
			candidate_source_status: 'verified',
			candidate_catalogs: [candidate, candidate]
		},
		{
			candidate_source_status: 'verified',
			candidate_catalogs: [{ ...candidate, version: '576' }]
		},
		{ index: { ...overview.index, status: 'unknown' } },
		{ index: { ...overview.index, status: 'damaged', paused: 'false' } }
	])('rejects inconsistent candidate counts or index state', async (patch) => {
		setup({ ...overview, ...patch });
		await expect(getOfficeCatalog('test-session')).rejects.toMatchObject({ status: 403 });
	});

	const retrieval = {
		scope: 'isolated_fixture',
		version: '576',
		method: 'hybrid',
		cases: 55,
		samples: 330,
		top1: 330,
		top3: 330,
		p95_ms: 1.2,
		measured_on: '2026-12-31'
	};

	it('accepts the local benchmark for the current source only', async () => {
		setup({ ...overview, retrieval });
		expect((await getOfficeCatalog('test-session')).retrieval).toEqual(retrieval);
	});

	const validation = {
		...retrieval,
		scope: 'isolated_validation',
		cases: 30,
		samples: 180,
		top1: 23,
		top3: 24,
		p95_ms: 2.345
	};

	const roleCheck = { ...validation, scope: 'isolated_roles', cases: 36, samples: 216, top1: 29, top3: 35 };

	const byLanguage = {
		zh: { cases: 12, samples: 72, top1: 10, top3: 11, p95_ms: 0.808 },
		en: { cases: 12, samples: 72, top1: 10, top3: 12, p95_ms: 1.263 },
		ja: { cases: 12, samples: 72, top1: 9, top3: 12, p95_ms: 0.799 }
	};

	const holdoutCheck = { ...roleCheck, scope: 'isolated_holdout' };
	const followup = { ...roleCheck, scope: 'isolated_followup', languages: byLanguage };
	for (const key of ['regression', 'transfer', 'context'] as const) {
		const field = key + '_validation';
		const scope = 'isolated_' + key;
		const metric = { ...followup, scope };
		it('accepts a separate regression breakdown for ' + key, async () => {
			const report = { ...overview, [field]: metric, holdout_validation: holdoutCheck };
			setup(report);
			expect(await getOfficeCatalog('test-session')).toEqual(report);
		});
		it.each([
			{ scope: 'isolated_holdout' }, { scope: 'isolated_followup' },
			{ scope: key === 'transfer' ? 'isolated_regression' : 'isolated_transfer' },
			{ version: '586' }, { samples: 36 }, { top3: 36 }, { languages: undefined },
			{ languages: { ...byLanguage, en: null } }, { question: 'fixture' }
		])('rejects invalid measurements for ' + key + ' %#', async (patch) => {
			setup({ ...overview, [field]: { ...metric, ...patch } });
			await expect(getOfficeCatalog('test-session')).rejects.toMatchObject({ status: 403 });
		});
	}

	it('keeps feedback regression distinct from the current blind test', async () => {
		const report = {
			...overview, followup_validation: followup,
			holdout_validation: holdoutCheck, search_languages: { holdout_validation: byLanguage }
		};
		setup(report);
		expect(await getOfficeCatalog('test-session')).toEqual(report);
	});

	it.each([
		{ scope: 'isolated_holdout' }, { scope: 'isolated_workflows' }, { cases: 35 },
		{ version: '586' }, { samples: 217 }, { top1: 1 }, { top3: 36 }, { languages: undefined },
		{ languages: { ...byLanguage, ja: { ...byLanguage.ja, cases: 11 } } },
		{ languages: { ...byLanguage, zh: { ...byLanguage.zh, query: 'fixture' } } },
		{ languages: { ...byLanguage, en: null } }, { extra: true }
	])('rejects invalid regression data and language totals', async (patch) => {
		setup({ ...overview, followup_validation: { ...followup, ...patch } });
		await expect(getOfficeCatalog('test-session')).rejects.toMatchObject({ status: 403 });
	});

	it('does not mix new language results into the old wire format', async () => {
		setup({ ...overview, followup_validation: followup, search_languages: { followup_validation: byLanguage } });
		await expect(getOfficeCatalog('test-session')).rejects.toMatchObject({ status: 403 });
	});

	it('accepts independent questions as a distinct scoped set', async () => {
		const report = { ...overview, holdout_validation: holdoutCheck, search_languages: { holdout_validation: byLanguage } };
		setup(report);
		expect(await getOfficeCatalog('test-session')).toEqual(report);
	});

	it.each([
		{ scope: 'isolated_workflows' },
		{ scope: 'isolated_roles' },
		{ cases: 216, samples: 216 },
		{ top1: 36 },
		{ version: '586' },
		{ query: 'fixture' }
	])('rejects an inconsistent independent set', async (patch) => {
		setup({ ...overview, holdout_validation: { ...holdoutCheck, ...patch } });
		await expect(getOfficeCatalog('test-session')).rejects.toMatchObject({ status: 403 });
	});

	it('rejects an independent language split missing its own summary', async () => {
		setup({ ...overview, role_validation: roleCheck, search_languages: { holdout_validation: byLanguage } });
		await expect(getOfficeCatalog('test-session')).rejects.toMatchObject({ status: 403 });
	});

	it('refuses extra fields on the fixed benchmark too', async () => {
		setup({ ...overview, retrieval: { ...retrieval, query: 'fixture' } });
		await expect(getOfficeCatalog('test-session')).rejects.toMatchObject({ status: 403 });
	});

	const workflowCheck = { ...roleCheck, scope: 'isolated_workflows', top1: 26, top3: 31 };
	const workflowLanguages = {
		zh: { ...byLanguage.zh, top1: 8, top3: 10 },
		en: { ...byLanguage.en, top1: 9, top3: 10 },
		ja: { ...byLanguage.ja, top1: 9, top3: 11 }
	};

	it('keeps workflow regression and languages separate from role regression', async () => {
		const report = {
			...overview,
			role_validation: roleCheck,
			workflow_validation: workflowCheck,
			search_languages: { role_validation: byLanguage, workflow_validation: workflowLanguages }
		};
		setup(report);
		expect(await getOfficeCatalog('test-session')).toEqual(report);
	});

	it.each([
		{ scope: 'isolated_roles' },
		{ cases: 216, samples: 216 },
		{ cases: 45, samples: 270 },
		{ top3: 37 },
		{ version: '586' },
		{ question: 'private' }
	])('rejects an inconsistent workflow regression metric', async (patch) => {
		setup({ ...overview, workflow_validation: { ...workflowCheck, ...patch } });
		await expect(getOfficeCatalog('test-session')).rejects.toMatchObject({ status: 403 });
	});

	it.each([
		byLanguage,
		{ ...workflowLanguages, ja: { ...workflowLanguages.ja, cases: 72, samples: 72 } },
		{ zh: workflowLanguages.zh, en: workflowLanguages.en }
	])('rejects a mixed, inflated, or incomplete workflow language group', async (group) => {
		setup({
			...overview, role_validation: roleCheck, workflow_validation: workflowCheck,
			search_languages: { role_validation: byLanguage, workflow_validation: group }
		});
		await expect(getOfficeCatalog('test-session')).rejects.toMatchObject({ status: 403 });
	});

	it('rejects orphaned workflow languages when only the role metric is available', async () => {
		setup({ ...overview, role_validation: roleCheck, search_languages: { workflow_validation: workflowLanguages } });
		await expect(getOfficeCatalog('test-session')).rejects.toMatchObject({ status: 403 });
	});

	it('accepts a matching trilingual report with the original question denominator', async () => {
		setup({ ...overview, role_validation: roleCheck, search_languages: { role_validation: byLanguage } });
		expect((await getOfficeCatalog('test-session')).search_languages?.role_validation).toEqual(byLanguage);
	});

	it.each([
		{ cases: 13 }, { samples: 12 }, { top1: -1 }, { top3: 10 }, { top1: 12 },
		{ top3: 13 }, { top1: true }, { top1: 9 }, { p95_ms: 0 }, { p95_ms: '1' },
		{ p95_ms: 60000 }, { query: 'redacted' }
	])('rejects inconsistent per-language values', async (patch) => {
		const group = { ...byLanguage, zh: { ...byLanguage.zh, ...patch } };
		setup({ ...overview, role_validation: roleCheck, search_languages: { role_validation: group } });
		await expect(getOfficeCatalog('test-session')).rejects.toMatchObject({ status: 403 });
	});

	it.each([
		null, {}, [], { validation: byLanguage }, { regression: byLanguage },
		{ role_validation: { ...byLanguage, ja: null } },
		{ role_validation: { ...byLanguage, fr: byLanguage.en } },
		{ role_validation: { zh: byLanguage.zh, en: byLanguage.en } }
	])('rejects unregistered metrics, incomplete and orphaned languages', async (search_languages) => {
		setup({ ...overview, role_validation: roleCheck, search_languages });
		await expect(getOfficeCatalog('test-session')).rejects.toMatchObject({ status: 403 });
	});

	it('separates role-specific results from broad coverage', async () => {
		setup({ ...overview, retrieval, validation, role_validation: roleCheck });
		const result = await getOfficeCatalog('test-session');
		expect(result.role_validation).toEqual(roleCheck);
		expect(result.validation).toEqual(validation);
	});

	it.each([
		{ scope: 'isolated_validation' },
		{ cases: 45, samples: 270 },
		{ samples: 36 },
		{ top3: 37 },
		{ top1: 36 },
		{ top1: true },
		{ version: '586' },
		{ p95_ms: -1 },
		{ question: 'private' }
	])('rejects an inconsistent role-specific metric', async (patch) => {
		setup({ ...overview, role_validation: { ...roleCheck, ...patch } });
		await expect(getOfficeCatalog('test-session')).rejects.toMatchObject({ status: 403 });
	});

	it('keeps independent question hits separate from repeated regression runs', async () => {
		for (const metrics of [
			{ retrieval, validation },
			{ validation },
			{ validation: { ...validation, top1: 0, top3: 0 } }
		]) {
			setup({ ...overview, ...metrics });
			expect(await getOfficeCatalog('test-session')).toEqual({ ...overview, ...metrics });
		}
	});

	it('accepts all 45 distinct hits over the new six-run validation set', async () => {
		const expanded = { ...validation, cases: 45, samples: 270, top1: 42, top3: 45 };
		setup({ ...overview, retrieval, validation: expanded });
		const result = await getOfficeCatalog('test-session');
		expect(result.validation).toEqual(expanded);
		expect(result.retrieval).toEqual(retrieval);
	});

	it.each([
		{ scope: 'production' },
		{ scope: 'isolated_fixture' },
		{ version: '586' },
		{ method: 'keyword' },
		{ cases: 55 },
		{ samples: 330 },
		{ cases: 45, samples: 180 },
		{ cases: 30, samples: 270 },
		{ cases: 40, samples: 240 },
		{ cases: 45, samples: 270, top3: 46 },
		{ top1: -1 },
		{ top1: 23.5 },
		{ top1: 25 },
		{ top3: 31 },
		{ top1: 138, top3: 144 },
		{ p95_ms: -1 },
		{ p95_ms: 0 },
		{ p95_ms: 60000 },
		{ p95_ms: '1' },
		{ p95_ms: null },
		{ measured_on: '2026-02-31' },
		{ hit_rate: '100%' }
	])('blocks inconsistent validation even alongside a passing regression', async (patch) => {
		setup({ ...overview, retrieval, validation: { ...validation, ...patch } });
		await expect(getOfficeCatalog('test-session')).rejects.toMatchObject({ status: 403 });
	});

	it('rejects validation and regression values exchanged between fields', async () => {
		setup({ ...overview, retrieval: validation, validation: retrieval });
		await expect(getOfficeCatalog('test-session')).rejects.toMatchObject({ status: 403 });
	});

	it.each([
		{ scope: 'production' },
		{ version: '586' },
		{ top1: 331 },
		{ top3: 329 },
		{ cases: 30 },
		{ samples: 180, top1: 180, top3: 180 },
		{ p95_ms: -1 },
		{ method: 'unspecified' }
	])('rejects ambiguous or inconsistent metrics', async (patch) => {
		setup({ ...overview, retrieval: { ...retrieval, ...patch } });
		await expect(getOfficeCatalog('test-session')).rejects.toMatchObject({ status: 403 });
	});

	it('permits optional read-only historical projections and unknown versions', async () => {
		const reviewed_systems = [
			historical,
			{
				...historical,
				system: 'slot',
				source_status: 'unverified',
				release: null,
				observed_date: null
			}
		];
		const payload = {
			...overview,
			reviewed_systems,
			index: { ...overview.index, status: 'source_unavailable', retry_at: null }
		};
		setup(payload);
		expect(await getOfficeCatalog('test-session')).toEqual(payload);
	});

	it.each([
		{ system: 'finance' },
		{ source_status: 'active' },
		{ version_difference: 'confirmed' },
		{ locatable: true },
		{ viewable: true },
		{ executable: true },
		{ pending_records: -1 },
		{ release: 'not/a/version' },
		{ observed_date: 'yesterday' }
	])('rejects inconsistent historical evidence', async (patch) => {
		setup({ ...overview, reviewed_systems: [{ ...historical, ...patch }] });
		await expect(getOfficeCatalog('test-session')).rejects.toMatchObject({ status: 403 });
	});

	it('rejects duplicate historical systems', async () => {
		setup({ ...overview, reviewed_systems: [historical, historical] });
		await expect(getOfficeCatalog('test-session')).rejects.toMatchObject({ status: 403 });
	});

	const blocked = {
		...overview.index, generation: 2, previous_generation: 1, failures: 0,
		paused: true, next_check: null, retry_at: null, automation: 'paused',
		last_update: { at: 1800000001, outcome: 'failed' },
		source_delta: { added: 0, removed: 0, changed: 0 },
		history: [2, 1].map((generation) => ({
			generation, version: '576', added: 1, removed: 0, changed: 0,
			updated_at: 1800000000, matches_source: generation === 2
		}))
	};

	it('shows a declined rollback independently from a healthy paused index', async () => {
		setup({ ...overview, index: blocked });
		const result = await getOfficeCatalog('test-session');
		expect(result.index.last_update).toEqual(blocked.last_update);
		expect(result.permissions.rollback).toBe(false);
	});

	it.each([
		{ automation: 'off', paused: false },
		{ generation: 1, previous_generation: null, history: blocked.history.slice(1) },
		{ failures: undefined },
		{ retry_at: 1800001000 },
		{ updated_at: null },
		{ history: undefined },
		{ status: 'failed' }
	])('rejects a paused failure without coherent index evidence', async (patch) => {
		setup({ ...overview, index: { ...blocked, ...patch } });
		await expect(getOfficeCatalog('test-session')).rejects.toMatchObject({ status: 403 });
	});

	it.each([
		['synced', false, 0],
		['restored', true, 0],
		['failed', false, 2]
	] as const)('accepts a scoped %s receipt', async (outcome, paused, failures) => {
		const last_update = { at: 1800000001, outcome };
		const index = { ...overview.index, paused, failures, last_update };
		setup({ ...overview, index });
		expect((await getOfficeCatalog('test-session')).index.last_update).toEqual(last_update);
	});

	it.each([
		null,
		{ at: 1800000001, outcome: 'synced', actor: 'private' },
		{ at: 1800000001, outcome: 'failed' },
		{ at: 1800000001, outcome: 'restored' },
		{ at: 1799999999, outcome: 'synced' },
		{ at: '1800000001', outcome: 'synced' },
		{ at: 1800000001, outcome: 'pending' }
	])('rejects a malformed or contradictory last update %j', async (last_update) => {
		setup({ ...overview, index: { ...overview.index, paused: false, last_update } });
		await expect(getOfficeCatalog('test-session')).rejects.toMatchObject({ status: 403 });
	});

	it.each(['damaged', 'source_unavailable'])('holds unverifiable %s publications', async (status) => {
		const index = {
			...overview.index,
			publication_unverified: true,
			status,
			automation: 'off',
			next_check: null
		};
		const permissions = { sync: false, rollback: false };
		setup({ ...overview, index, permissions });
		expect((await getOfficeCatalog('test-session')).index.publication_unverified).toBe(true);
		for (const patch of [
			{ permissions: overview.permissions },
			{ permissions: { sync: false, rollback: true } },
			{ index: { ...index, publication_unverified: 'true' } },
			{ index: { ...index, status: 'ready' } },
			{ index: { ...index, automation: 'scheduled', next_check: 1800000010 } },
			{ index: { ...index, last_update: { at: 1800000001, outcome: 'synced' } } }
		]) {
			setup({ ...overview, permissions, index, ...patch });
			await expect(getOfficeCatalog('test-session')).rejects.toMatchObject({ status: 403 });
		}
	});

	it('requests an uncached, authenticated view without a user or tenant selector', async () => {
		const fetchMock = setup(overview);
		const { signal } = new AbortController();
		expect(await getOfficeCatalog('test-session', signal)).toEqual(overview);
		const [url, options] = fetchMock.mock.calls[0];
		expect(url).toBe('/api/v1/there/office/catalog');
		expect(options.redirect).toBe('error');
		expect(options.cache).toBe('no-store');
		expect(options.signal).toBeInstanceOf(AbortSignal);
		expect(options.signal.aborted).toBe(false);
		expect(options.headers.get('Authorization')).toBe('Bearer test-session');
	});

	it.each([
		{ status: 'denied' },
		{ ...overview, permissions: { sync: 'true', rollback: false } },
		{ ...overview, source_catalog: overview.candidate_catalogs[0] },
		{ ...overview, candidate_catalogs: [overview.source_catalog] },
		{ ...overview, index: { ...overview.index, generation: -1 } },
		{ ...overview, index: { ...overview.index, previous_generation: 6 } },
		{ ...overview, index: { ...overview.index, generation: 1, previous_generation: 0 } },
		{ ...overview, index: { ...overview.index, updated_at: 1e280 } },
		{ ...overview, source_catalog: { ...source, by_channel: {} } },
		{ ...overview, source_deployment_status: 'source_version_confirmed' }
	])('does not grant visibility from invalid or mixed data', async (payload) => {
		setup(payload);
		await expect(getOfficeCatalog('test-session')).rejects.toMatchObject({ status: 403 });
	});

	it.each(['sync', 'rollback'] as const)('binds %s to the visible generation', async (action) => {
		const fetchMock = setup({ status: 'applied' });
		expect(await updateOfficeCatalog('test-session', action, 8, 'test-intent')).toEqual({
			status: 'applied'
		});
		const [url, options] = fetchMock.mock.calls[0];
		expect(url).toBe(`/api/v1/there/office/catalog/${action}`);
		expect(options.method).toBe('POST');
		expect(options.redirect).toBe('error');
		expect(options.headers.get('Authorization')).toBe('Bearer test-session');
		expect(options.headers.get('Idempotency-Key')).toBe('test-intent');
		expect(JSON.parse(options.body)).toEqual({ expected_generation: 8 });
	});

	it.each(['duplicate', 'unchanged'])(
		'recognizes a %s receipt without repeating writes',
		async (status) => {
			const fetchMock = setup({ status, extra: 'discard' });
			await expect(updateOfficeCatalog('test-session', 'sync', 0, 'test-intent')).resolves.toEqual({
				status
			});
			expect(fetchMock).toHaveBeenCalledOnce();
		}
	);

	it.each([null, {}, { status: 'ok' }, { status: 'denied' }, { status: 'pending' }])(
		'treats unrecognized success responses as unconfirmed',
		async (body) => {
			const fetchMock = setup(body);
			await expect(
				updateOfficeCatalog('test-session', 'rollback', 8, 'test-intent')
			).rejects.toMatchObject({
				status: 503,
				catalogUpdateFailed: false
			});
			expect(fetchMock).toHaveBeenCalledOnce();
		}
	);

	it.each([
		['rollback', 0],
		['rollback', 1],
		['sync', -1],
		['sync', 3.5],
		['sync', Number.MAX_SAFE_INTEGER + 1]
	] as const)('does not submit %s at invalid generation %i', async (action, generation) => {
		const fetchMock = setup({ status: 'applied' });
		await expect(
			updateOfficeCatalog('test-session', action, generation, 'test-intent')
		).rejects.toMatchObject({
			status: 409
		});
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it.each([
		[422, 'catalog_update_failed', true],
		[422, { message: 'catalog_update_failed' }, false],
		[422, [{ msg: 'catalog_update_failed' }], false],
		[422, { detail: { code: 'catalog_update_failed' } }, false],
		[422, 'invalid_field', false],
		[503, 'catalog_update_failed', false]
	] as const)(
		'only abandons a confirmed failed update (%i, %s)',
		async (status, detail, terminal) => {
			setup({ detail }, status);
			await expect(
				updateOfficeCatalog('test-session', 'sync', 8, 'test-intent')
			).rejects.toMatchObject({ status, catalogUpdateFailed: terminal });
		}
	);

	it.each([401, 403, 404, 409, 503])(
		'propagates status %i without repeating intent',
		async (status) => {
			const fetchMock = setup({ detail: 'Synthetic error' }, status);
			await expect(
				updateOfficeCatalog('test-session', 'sync', 8, 'test-intent')
			).rejects.toMatchObject({ status });
			expect(fetchMock).toHaveBeenCalledOnce();
		}
	);
});
