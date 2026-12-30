import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	getOfficeCatalog,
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
	total: 2,
	by_channel: { web: 1, api: 1, protocol: 0, action: 0 },
	navigation_candidates: 1,
	held: 1,
	reviewed_held_relations: 0,
	executable: 0
};

const overview = {
	status: 'ok',
	system: 'finance',
	source_catalog: source,
	source_deployment_status: 'unverified',
	source_verified_at: null,
	candidate_catalogs: [{ ...source, version: '586', catalog_status: 'candidate' }],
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

describe('THERE business catalog', () => {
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
		{ executable: 1 },
		{ reviewed_held_relations: 1 },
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

	it.each([
		{ scope: 'production' },
		{ version: '586' },
		{ top1: 331 },
		{ top3: 329 },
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

	it('requests an uncached, authenticated view without a user or tenant selector', async () => {
		const fetchMock = setup(overview);
		const { signal } = new AbortController();
		expect(await getOfficeCatalog('test-session', signal)).toEqual(overview);
		const [url, options] = fetchMock.mock.calls[0];
		expect(url).toBe('/api/v1/there/office/catalog');
		expect(options.cache).toBe('no-store');
		expect(options.signal).toBe(signal);
		expect(options.headers.get('Authorization')).toBe('Bearer test-session');
	});

	it.each([
		{ status: 'denied' },
		{ ...overview, permissions: { sync: 'true', rollback: false } },
		{ ...overview, source_catalog: overview.candidate_catalogs[0] },
		{ ...overview, candidate_catalogs: [overview.source_catalog] },
		{ ...overview, index: { ...overview.index, generation: -1 } },
		{ ...overview, index: { ...overview.index, updated_at: 1e280 } },
		{ ...overview, source_catalog: { ...source, by_channel: {} } },
		{ ...overview, source_deployment_status: 'source_version_confirmed' }
	])('does not grant visibility from invalid or mixed data', async (payload) => {
		setup(payload);
		await expect(getOfficeCatalog('test-session')).rejects.toMatchObject({ status: 403 });
	});

	it.each(['sync', 'rollback'] as const)('binds %s to the visible generation', async (action) => {
		const fetchMock = setup({ status: 'ok' });
		await updateOfficeCatalog('test-session', action, 8, 'test-intent');
		const [url, options] = fetchMock.mock.calls[0];
		expect(url).toBe(`/api/v1/there/office/catalog/${action}`);
		expect(options.method).toBe('POST');
		expect(options.headers.get('Authorization')).toBe('Bearer test-session');
		expect(options.headers.get('Idempotency-Key')).toBe('test-intent');
		expect(JSON.parse(options.body)).toEqual({ expected_generation: 8 });
	});

	it.each([
		[422, 'catalog_update_failed', true],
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
