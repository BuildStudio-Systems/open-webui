import { WEBUI_API_BASE_URL } from '$lib/constants';

export type PersonalHistoryPage = {
	items: {
		chat_id: string;
		message_id: string;
		title: string;
		question: string;
		answer: string;
		truncated: boolean;
	}[];
	page: number;
	has_more: boolean;
	scope: string;
	audit_id?: string;
};
export const getPersonalHistory = (token: string, query: string, page: number, owner?: string) =>
	request<PersonalHistoryPage>(
		token,
		`${owner === undefined ? '/personal/history' : `/admin/personal-history/${encodeURIComponent(owner)}`}?${new URLSearchParams({ query, page: String(page) })}`
	);

export type ThereModule = { id: string; name: string; state: string; detail?: string };
export type ThereKnowledge = {
	id: string;
	name: string;
	description?: string;
	created_at?: number | string;
	state?: string;
	base_type?: 'document' | 'faq';
	type?: 'document' | 'faq';
};
export type ThereDocument = {
	id: string;
	title?: string;
	file_name?: string;
	parse_status?: string;
	created_at?: number | string;
};
export type ThereChunk = {
	id: string;
	content: string;
	content_revision?: number;
	chunk_index?: number;
	chunk_type?: string;
	index_status?: string;
};
export type ThereChunkRevision = {
	id?: string;
	revision: number;
	content: string;
	edited_at?: string;
	created_at?: string;
};
export type ThereFaq = {
	id: string;
	standard_question: string;
	answers: string[];
	similar_questions?: string[];
};
export type ThereFaqInput = {
	question: string;
	answers: string[];
	similar_questions: string[];
};
export type TherePage<T> = { items: T[]; total?: number; has_more?: boolean };
export type ThereSearchResult = {
	id?: string;
	content: string;
	score?: number;
	knowledge_id?: string;
	title?: string;
};
export type ThereSkill = {
	id: string;
	name: string;
	description?: string;
};
export type ThereSkillDetail = ThereSkill & {
	content: string;
	digest: string;
	version: string;
};
export type TherePaper = {
	id?: string;
	title: string;
	url?: string;
	authors?: (string | { name: string })[] | string;
	year?: string | number;
	source?: string;
	abstract?: string;
	doi?: string;
};
export type ThereResearch = {
	items: TherePaper[];
	sources?: { source: string; status: string; returned: number; retryable?: boolean }[];
	partial?: boolean;
};
export type ThereOperation = {
	id: string;
	resource_id?: string;
	action: string;
	state: string;
	error_code?: string;
	created_at?: number | string;
	updated_at?: number | string;
};
export type TherePaperInput = {
	title: string;
	url: string;
	authors: string[];
	year?: string | number;
	source?: string;
	abstract?: string;
};

const detailMessage = (detail: unknown): string | null => {
	if (typeof detail === 'string') return detail;
	if (detail && typeof detail === 'object') {
		if (Array.isArray(detail)) {
			return detail.map(detailMessage).filter(Boolean).join('；') || null;
		}
		const value = detail as Record<string, unknown>;
		for (const key of ['message', 'detail', 'msg', 'error', 'code']) {
			const message = detailMessage(value[key]);
			if (message) return message;
		}
	}
	return null;
};
const intentHeaders = (key: string) => ({ 'Idempotency-Key': key });

export class ThereRequestError extends Error {
	readonly catalogUpdateFailed: boolean;

	constructor(
		public readonly status: number,
		message: string,
		detail: unknown = message
	) {
		super(message);
		// Only the router's literal failure code confirms an update. A
		// formatted validation message can contain identical display text.
		this.catalogUpdateFailed = status === 422 && detail === 'catalog_update_failed';
	}
}

const request = async <T>(token: string, path: string, init: RequestInit = {}): Promise<T> => {
	const headers = new Headers(init.headers);
	headers.set('Accept', 'application/json');
	headers.set('Authorization', `Bearer ${token}`);
	if (init.body && !(init.body instanceof FormData)) {
		headers.set('Content-Type', 'application/json');
	}
	const response = await fetch(`${WEBUI_API_BASE_URL}/there${path}`, {
		...init,
		headers,
		cache: 'no-store'
	});
	if (!response.ok) {
		const payload = await response.json().catch(() => null);
		const detail = payload?.detail;
		const message =
			detailMessage(detail) ??
			(response.status === 401
				? '登录已过期，请重新登录。'
				: response.status === 403
					? '当前账号没有执行此操作的权限。'
					: `请求未完成（${response.status}），请稍后重试。`);
		throw new ThereRequestError(response.status, message, detail);
	}
	return response.status === 204 ? (undefined as T) : response.json();
};

export const hasOfficeNavigation = async (token: string, signal: AbortSignal) => {
	const result = await catalogRequest<{ available: boolean }>(token, '/office/navigation', {
		signal,
		redirect: 'error'
	});
	return result?.available === true;
};

type OfficePage = {
	entry: string;
	guide?: { zh: string; en: string; ja: string };
	labels: { zh: string; en: string; ja: string };
};

type NavigationReply = {
	status: 'located' | 'clarify' | 'unavailable';
	version: string;
	stage: string;
	executable: false;
	valid_for_ms?: number;
	hits: (OfficePage & { id: string; executable: false })[];
};

export type OfficeMatches = {
	status: NavigationReply['status'];
	hits: OfficePage[];
	remaining: () => number;
};

const validPageLabel = (label: string) =>
	typeof label === 'string' &&
	label.trim().length > 0 &&
	label.length <= 160 &&
	!/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(label);

// Account for time in transit, including sleep on platforms whose performance
// clock pauses. A regressing clock invalidates this result permanently.
export function officeNavigationClock() {
	const start = performance.now();
	const wall = Date.now();
	let lastTick = start;
	let lastWall = wall;
	let invalid = false;
	return (duration: number) => {
		const tick = performance.now();
		const now = Date.now();
		if (invalid || !(tick >= lastTick && now >= lastWall)) {
			invalid = true;
			return 0;
		}
		lastTick = tick;
		lastWall = now;
		return Math.max(0, Math.floor(duration - Math.max(tick - start, now - wall)));
	};
}

export async function locateOfficePage(
	token: string,
	query: string,
	signal: AbortSignal
): Promise<OfficeMatches> {
	const clock = officeNavigationClock();
	const result = await request<NavigationReply>(token, '/office/locate', {
		method: 'POST',
		body: JSON.stringify({ query }),
		redirect: 'error',
		signal
	});
	if (
		signal.aborted ||
		result?.version !== '576' ||
		result.stage !== 'released_source_catalog' ||
		result.executable !== false ||
		!Array.isArray(result.hits) ||
		!['located', 'clarify', 'unavailable'].includes(result.status) ||
		(result.status === 'located' && result.hits.length !== 1) ||
		(result.status === 'unavailable' && result.hits.length !== 0) ||
		result.hits.length > 3
	)
		throw new ThereRequestError(403, 'Navigation unavailable');
	if (!result.hits.length) return { status: 'unavailable', hits: [], remaining: () => 0 };
	const lease = result.valid_for_ms;
	if (
		typeof lease !== 'number' ||
		!Number.isSafeInteger(lease) ||
		lease <= 0 ||
		lease > 30_000
	)
		throw new ThereRequestError(403, 'Navigation unavailable');
	const hits = result.hits.map((row) => {
		if (
			row?.executable !== false ||
			typeof row.entry !== 'string' ||
			!/^#\/[a-z0-9-]{1,120}$/.test(row.entry) ||
			row.id !== 'finance.formal576.web.' + row.entry.slice(2) ||
			![row.labels?.zh, row.labels?.en, row.labels?.ja].every(validPageLabel)
		)
			throw new ThereRequestError(403, 'Navigation unavailable');
		const { zh, en, ja } = row.labels;
		const page: OfficePage = { entry: row.entry, labels: { zh, en, ja } };
		const guide = row.guide;
		if (guide !== undefined) {
			if (
				!guide || typeof guide !== 'object' || Array.isArray(guide) ||
				Object.keys(guide).length !== 3 ||
				![guide.zh, guide.en, guide.ja].every(
					(text) => validPageLabel(text) && !/(?:#\/|:\/\/|\/api\/|[<>])/i.test(text)
				)
			)
				throw new ThereRequestError(403, 'Navigation unavailable');
			page.guide = { zh: guide.zh, en: guide.en, ja: guide.ja };
		}
		return page;
	});
	const remaining = () => clock(lease);
	if (!remaining()) throw new ThereRequestError(403, 'Navigation unavailable');
	return { status: result.status, hits, remaining };
}

export type OfficeCatalogInventory = {
	version: string;
	catalog_status: 'released_source' | 'candidate';
	total: number;
	by_channel: { web: number; api: number; protocol: number; action: number };
	navigation_candidates: number;
	reviewed_navigation?: number;
	reviewed_guides?: number;
	page_only_guides?: number;
	navigation_review?: {
		review_workflow: number;
		possible_initialization: number;
		provider_review: number;
		individual_scope: number;
		separate_identity: number;
		aggregation: number;
	};
	held: number;
	reviewed_held_relations: number;
	review_coverage?: {
		linked_roots: number;
		linked_in_policy: number;
		web: number;
		api: number;
		get: number;
		protocol: number;
		action: number;
	};
	reviewed_effects?: {
		distinct: number;
		may_lock: number;
		may_initialize: number;
		may_contact_provider: number;
		may_archive_pdf: number;
		may_record_issuance: number;
		may_save_before_read: number;
	};
	executable: number;
};

const portfolioSystems = ['share', 'order', 'slot', 'web'] as const;
export type OfficePortfolioSystem = (typeof portfolioSystems)[number];
export type OfficeReviewedSystem = {
	system: OfficePortfolioSystem;
	source_status: 'published_source' | 'pending_review' | 'unverified';
	release: string | null;
	observed_date: string | null;
	published_records: number;
	historical_links?: number;
	pending_records: number;
	version_difference: 'unverified';
	locatable: false;
	viewable: false;
	executable: false;
	index?: OfficeCatalog['index'];
	permissions?: OfficeCatalog['permissions'];
};

const indexStatuses = [
	'ready',
	'stale',
	'failed',
	'empty',
	'source_unavailable',
	'damaged'
] as const;

type OfficeIndexGeneration = {
	generation: number;
	version: string;
	updated_at: number;
	added: number;
	changed: number;
	removed: number;
	matches_source: boolean;
};

type OfficeAutomation =
	| { automation?: undefined; next_check?: undefined }
	| { automation: 'off' | 'paused'; next_check: null }
	| { automation: 'scheduled' | 'retry'; next_check: number };

type OfficeQuestionCounts = {
	cases: number;
	samples: number;
	top1: number;
	top3: number;
	p95_ms: number;
};

type LanguageResults = Record<'zh' | 'en' | 'ja', OfficeQuestionCounts>;

type OfficeSearchMetrics = {
	version: '576';
	method: 'hybrid';
	top1: number;
	top3: number;
	p95_ms: number;
	measured_on: string;
};

const registeredValidationSizes = [
	{ cases: 30, samples: 180 },
	{ cases: 45, samples: 270 }
] as const;

const deploymentStatuses = [
	'source_version_confirmed',
	'unverified',
	'expired_attestation',
	'invalid_attestation',
	'source_mismatch',
	'unavailable'
] as const;

type OfficeAccess = {
	inventory: true;
	portfolio: boolean;
	sync: boolean;
	rollback: boolean;
	business_data: false;
	execute: false;
};

export type OfficeOperations = {
	checked_at: number;
	oldest_observed_at: number | null;
	valid_for_ms: number;
	source_status: 'recent_snapshot' | 'stale' | 'missing' | 'unverified';
	local_restore: 'consistent' | 'unverified';
	asset_binding: 'confirmed' | 'unverified';
	independent_restore: 'confirmed' | 'unverified';
	audit_status: 'normal' | 'warning' | 'full' | 'unverified';
};

type WorkflowRegression<Scope extends string> = OfficeSearchMetrics & {
	scope: Scope;
	cases: 36;
	samples: 216;
	languages: LanguageResults;
};

export type OfficeCatalog = {
	session_valid_for_ms: number;
	status: 'ok';
	system: 'finance';
	source_catalog: OfficeCatalogInventory;
	source_deployment_status: (typeof deploymentStatuses)[number];
	source_verified_at: number | null;
	source_valid_for_ms?: number;
	candidate_source_status?: 'verified' | 'absent' | 'unavailable';
	candidate_catalogs: OfficeCatalogInventory[];
	reviewed_systems?: OfficeReviewedSystem[];
	retrieval?: OfficeSearchMetrics & {
		scope: 'isolated_fixture';
		cases: 55;
		samples: 330;
	};
	search_languages?: Partial<Record<'validation' | 'role_validation' | 'workflow_validation' | 'holdout_validation', LanguageResults>>;
	role_validation?: OfficeSearchMetrics & {
		scope: 'isolated_roles';
		cases: 36;
		samples: 216;
	};
	// Older clients reject new fields in search_languages, so each
	// subsequent regression result carries its own language breakdown.
	followup_validation?: WorkflowRegression<'isolated_followup'>;
	regression_validation?: WorkflowRegression<'isolated_regression'>;
	transfer_validation?: WorkflowRegression<'isolated_transfer'>;
	context_validation?: WorkflowRegression<'isolated_context'>;
	holdout_validation?: OfficeSearchMetrics & {
		scope: 'isolated_holdout';
		cases: 36;
		samples: 216;
	};
	workflow_validation?: OfficeSearchMetrics & {
		scope: 'isolated_workflows';
		cases: 36;
		samples: 216;
	};
	validation?: OfficeSearchMetrics & {
		scope: 'isolated_validation';
	} & (typeof registeredValidationSizes)[number];
	index: OfficeAutomation & {
		status: (typeof indexStatuses)[number];
		generation: number;
		updated_at: number | null;
		previous_generation: number | null;
		added: number;
		changed: number;
		removed: number;
		retry_at?: number | null;
		failures?: number;
		paused?: boolean;
		history?: OfficeIndexGeneration[];
		publication_unverified?: true;
		last_update?: { at: number; outcome: 'synced' | 'restored' | 'failed' };
		source_delta?: { added: number; changed: number; removed: number };
	};
	permissions: { sync: boolean; rollback: boolean };
	access?: OfficeAccess;
	operations?: OfficeOperations;
};

const isCount = (value: number) => Number.isSafeInteger(value) && value >= 0;
const validSearchMetrics = (result: OfficeSearchMetrics, version: string) =>
	result.method === 'hybrid' &&
	result.version === '576' &&
	result.version === version &&
	isCount(result.top1) &&
	isCount(result.top3) &&
	result.top1 <= result.top3 &&
	Number.isFinite(result.p95_ms) &&
	result.p95_ms > 0 &&
	result.p95_ms < 60000 &&
	typeof result.measured_on === 'string' &&
	/^\d{4}-\d{2}-\d{2}$/.test(result.measured_on) &&
	Number.isFinite(Date.parse(result.measured_on)) &&
	new Date(result.measured_on).toISOString().startsWith(result.measured_on);

const validRetrieval = (result: OfficeCatalog['retrieval'], version: string) =>
	result === undefined ||
	(result?.scope === 'isolated_fixture' &&
		validSearchMetrics(result, version) &&
		result.cases === 55 &&
		result.samples === 330 &&
		result.top3 <= result.samples &&
		Object.keys(result).length === 9);

const validScopedValidation = (
	result: OfficeCatalog['role_validation'] | OfficeCatalog['workflow_validation'] | OfficeCatalog['holdout_validation'],
	version: string,
	scope: 'isolated_roles' | 'isolated_workflows' | 'isolated_holdout'
) =>
	result === undefined ||
	(result?.scope === scope &&
		validSearchMetrics(result, version) &&
		result.cases === 36 &&
		result.samples === 216 &&
		result.top3 <= result.cases &&
		Object.keys(result).length === 9);

// Validation counts hits per distinct question. Repeats only measure latency.
const validValidation = (result: OfficeCatalog['validation'], version: string) =>
	result === undefined ||
	(result?.scope === 'isolated_validation' &&
		validSearchMetrics(result, version) &&
		registeredValidationSizes.some(
			(size) => size.cases === result.cases && size.samples === result.samples
		) &&
		result.top3 <= result.cases &&
		Object.keys(result).length === 9);

const validLanguageResults = (
	overall: { cases: number; top1: number; top3: number } | undefined,
	group?: LanguageResults
) => {
	if (!overall || !group || typeof group !== 'object' || Object.keys(group).length !== 3)
		return false;
	const rows = [group.zh, group.en, group.ja];
	return (
		rows.every(
			(r) =>
				r && typeof r === 'object' && Object.keys(r).length === 5 &&
				r.cases === overall.cases / 3 && r.samples === r.cases * 6 &&
				isCount(r.top1) && isCount(r.top3) && r.top1 <= r.top3 && r.top3 <= r.cases &&
				Number.isFinite(r.p95_ms) && r.p95_ms > 0 && r.p95_ms < 60000
		) &&
		rows.reduce((n, r) => n + r.top1, 0) === overall.top1 &&
		rows.reduce((n, r) => n + r.top3, 0) === overall.top3
	);
};

const validRegression = (
	result: OfficeCatalog['followup_validation' | 'regression_validation' | 'transfer_validation' | 'context_validation'],
	version: string,
	scope: 'isolated_followup' | 'isolated_regression' | 'isolated_transfer' | 'isolated_context'
) =>
	result === undefined ||
	(result?.scope === scope &&
		validSearchMetrics(result, version) &&
		result.cases === 36 &&
		result.samples === 216 &&
		Object.keys(result).length === 10 &&
		validLanguageResults(result, result.languages));

const validSearchLanguages = (catalog: OfficeCatalog) => {
	const groups = catalog.search_languages;
	if (groups === undefined) return true;
	if (!groups || typeof groups !== 'object' || Array.isArray(groups) || !Object.keys(groups).length)
		return false;
	return Object.keys(groups).every((name) => {
		if (name !== 'validation' && name !== 'role_validation' && name !== 'workflow_validation' && name !== 'holdout_validation') return false;
		return validLanguageResults(catalog[name], groups[name]);
	});
};

const validReview = (row: OfficeReviewedSystem) =>
	portfolioSystems.includes(row?.system) &&
	['published_source', 'pending_review', 'unverified'].includes(row.source_status) &&
	row.version_difference === 'unverified' &&
	row.locatable === false &&
	row.viewable === false &&
	row.executable === false &&
	isCount(row.published_records) &&
	isCount(row.pending_records) &&
	(row.release === null ||
		(typeof row.release === 'string' && /^[a-zA-Z0-9._-]{1,96}$/.test(row.release))) &&
	(row.observed_date === null ||
		(typeof row.observed_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(row.observed_date)));

const validReviews = (rows?: OfficeReviewedSystem[]) =>
	rows === undefined ||
	(Array.isArray(rows) &&
		rows.length <= 4 &&
		rows.every(validReview) &&
		new Set(rows.map((row) => row.system)).size === rows.length);

const validTime = (seconds: number | null) =>
	seconds === null || (Number.isFinite(seconds) && seconds > 0 && seconds < 1e12);

// The isolated operations grant is conveyed only by this bounded projection.
// Reject the entire optional section if an unreviewed field or combination appears.
const validOperations = (row: OfficeOperations) => {
	if (!row || typeof row !== 'object' || Object.keys(row).length !== 8) return false;
	const observed = row.oldest_observed_at;
	const dated = row.source_status === 'recent_snapshot' || row.source_status === 'stale';
	return (
		Number.isFinite(row.checked_at) &&
		validTime(row.checked_at) &&
		row.checked_at < 253402300800 &&
		(dated
			? observed !== null &&
				validTime(observed) &&
				observed <= row.checked_at &&
				row.local_restore === 'consistent'
			: (row.source_status === 'missing' || row.source_status === 'unverified') &&
				observed === null &&
				row.local_restore === 'unverified' &&
				row.asset_binding === 'unverified' &&
				row.independent_restore === 'unverified') &&
		Number.isSafeInteger(row.valid_for_ms) &&
		row.valid_for_ms >= 1 &&
		row.valid_for_ms <= 30000 &&
		['confirmed', 'unverified'].includes(row.asset_binding) &&
		['confirmed', 'unverified'].includes(row.independent_restore) &&
		['normal', 'warning', 'full', 'unverified'].includes(row.audit_status)
	);
};

export function officeOperationsRemaining(
	row: OfficeOperations,
	requestedAt: number,
	now = performance.now()
) {
	const elapsed = now - requestedAt;
	return elapsed >= 0 ? Math.max(0, Math.floor(row.valid_for_ms - elapsed)) : 0;
}

const validSecond = (seconds: number) =>
	Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 253402300799;
const validAutomation = ({ automation, next_check, paused, retry_at }: OfficeCatalog['index']) => {
	if (automation === undefined) return next_check === undefined;
	if ((automation === 'paused') !== (paused === true)) return false;
	if (automation === 'retry') return validSecond(next_check) && next_check === retry_at;
	if (retry_at != null) return false;
	if (automation === 'scheduled') return validSecond(next_check);
	return (automation === 'off' || automation === 'paused') && next_check === null;
};

const validHistory = ({ generation, history }: OfficeCatalog['index']) =>
	history === undefined ||
	(Array.isArray(history) &&
		history.length === Math.min(generation, 5) &&
		history.every(
			(row, position) =>
				row?.generation === generation - position &&
				typeof row.version === 'string' &&
				/^[0-9]{1,12}$/.test(row.version) &&
				validSecond(row.updated_at) &&
				[row.added, row.changed, row.removed].every((count) => isCount(count) && count <= 10000) &&
				typeof row.matches_source === 'boolean' &&
				Object.keys(row).length === 7
		));

function validSourceDelta(index: OfficeCatalog['index'], sourceCount: number) {
	const delta = index.source_delta;
	if (delta === undefined) return true;
	if (
		!delta ||
		Object.keys(delta).length !== 3 ||
		![delta.added, delta.changed, delta.removed].every(isCount) ||
		delta.added + delta.changed > sourceCount ||
		delta.removed + sourceCount - delta.added > 10000
	) return false;
	if (index.status === 'empty') {
		return index.generation === 0 && delta.added === sourceCount && !delta.removed && !delta.changed;
	}
	if (!index.generation || delta.removed + sourceCount <= delta.added) return false;
	if (index.status === 'ready') {
		return !delta.added && !delta.changed && !delta.removed && index.history?.[0]?.matches_source === true;
	}
	return index.status === 'stale' && index.history?.[0]?.matches_source === false;
}

function validUpdateReceipt(index: OfficeCatalog['index']) {
	const receipt = index.last_update;
	if (receipt === undefined) return true;
	if (
		!receipt || Object.keys(receipt).length !== 2 || !validSecond(receipt.at) ||
		receipt.at < (index.updated_at ?? 0)
	) return false;
	if (receipt.outcome === 'failed') {
		if ((index.failures ?? 0) > 0) return true;
		// A capacity refusal records a failed operation but leaves the checked
		// generation intact. The source may since have changed or gone offline.
		return (
			index.failures === 0 && index.paused === true && index.automation === 'paused' &&
			index.retry_at === null && index.generation >= 2 && index.updated_at !== null &&
			index.previous_generation === index.generation - 1 &&
			index.history?.[0]?.updated_at === index.updated_at &&
			((index.status === 'source_unavailable' && index.source_delta === undefined) ||
				((index.status === 'ready' || index.status === 'stale') && index.source_delta !== undefined))
		);
	}
	if (!index.generation || !index.updated_at || index.failures) return false;
	if (receipt.outcome === 'restored') return index.generation >= 3 && index.paused === true;
	return receipt.outcome === 'synced' && index.paused === false;
}

const validIndex = (
	index: OfficeCatalog['index'],
	sourceCount: number,
	rights: OfficeCatalog['permissions'] | undefined
) =>
	isCount(index?.generation) &&
	indexStatuses.includes(index.status) &&
	(index.paused === undefined || typeof index.paused === 'boolean') &&
	validTime(index.updated_at) &&
	validTime(index.retry_at ?? null) &&
	validAutomation(index) &&
	validHistory(index) &&
	(index.publication_unverified === undefined ||
		(index.publication_unverified === true &&
			index.generation > 0 &&
			(index.status === 'damaged' || index.status === 'source_unavailable') &&
			(index.automation === 'off' || index.automation === 'paused') &&
			!index.history?.some((entry) => entry.matches_source) &&
			index.last_update === undefined &&
			index.source_delta === undefined &&
			rights?.sync === false &&
			rights.rollback === false)) &&
	validSourceDelta(index, sourceCount) &&
	validUpdateReceipt(index) &&
	(index.previous_generation === null ||
		(index.generation >= 2 && index.previous_generation === index.generation - 1)) &&
	[index.added, index.changed, index.removed, index.failures ?? 0].every(isCount);

export function officeReviewDate(version: string) {
	if (!/^[1-9][0-9]{7}$/.test(version)) return null;
	const day = [version.slice(0, 4), version.slice(4, 6), version.slice(6)].join('-');
	const instant = Date.parse(day);
	return Number.isFinite(instant) && new Date(instant).toISOString().startsWith(day) ? day : null;
}

export function hasOfficeReviewSource(row: OfficeReviewedSystem) {
	return (
		row.source_status === 'published_source' &&
		row.release !== null &&
		row.observed_date !== null &&
		officeReviewDate(row.observed_date.replaceAll('-', '')) === row.observed_date &&
		row.index?.status !== 'source_unavailable'
	);
}

// The destination is always the immediate predecessor of the observed head.
// A rollback creates a new generation and reverses the current generation's delta.
function rollbackPair(index?: OfficeCatalog['index']) {
	const [head, target] = index?.history ?? [];
	if (
		!index ||
		index.status === 'source_unavailable' ||
		index.status === 'damaged' ||
		index.status === 'empty' ||
		!head ||
		!target ||
		head.generation !== index.generation ||
		target.generation !== index.previous_generation ||
		target.generation !== head.generation - 1 ||
		head.updated_at !== index.updated_at ||
		head.added !== index.added ||
		head.changed !== index.changed ||
		head.removed !== index.removed
	)
		return;
	return {
		head,
		target,
		from: head.generation,
		to: target.generation,
		added: head.removed,
		changed: head.changed,
		removed: head.added
	};
}

export function financeRollbackPreview(catalog: OfficeCatalog) {
	const pair = rollbackPair(catalog.index);
	if (
		!pair ||
		catalog.permissions.rollback !== true ||
		catalog.access?.rollback !== true ||
		pair.head.version !== catalog.source_catalog.version ||
		pair.target.version !== catalog.source_catalog.version
	)
		return;
	const { target, from, to, added, changed, removed } = pair;
	return { from, to, version: target.version, updated: target.updated_at, added, changed, removed };
}

export function portfolioRollbackPreview(row: OfficeReviewedSystem) {
	const pair = rollbackPair(row.index);
	if (!pair || !row.permissions?.rollback || !hasOfficeReviewSource(row)) return;
	const { target, from, to, added, changed, removed } = pair;
	const date = officeReviewDate(target.version);
	if (!date) return;
	return { system: row.system, from, to, date, added, changed, removed };
}

// A historical summary can be displayed without any permission to maintain its index.
// Drop incomplete or malformed index pairs locally. Do not borrow Finance's grants.
function restrictPortfolioIndex(row: OfficeReviewedSystem, portfolio?: boolean) {
	const { index, permissions } = row;
	const links = row.historical_links;
	delete row.historical_links;
	if (index === undefined && permissions === undefined) return;
	if (
		portfolio !== true ||
		!index ||
		!validIndex(index, row.published_records, permissions) ||
		index.history?.some((entry) => !officeReviewDate(entry.version)) ||
		typeof permissions?.sync !== 'boolean' ||
		typeof permissions.rollback !== 'boolean' ||
		Object.keys(permissions).length !== 2
	) {
		delete row.index;
		delete row.permissions;
		return;
	}
	const available = hasOfficeReviewSource(row);
	const records = row.published_records;
	// Several directed links can leave each record. Retain the single-record summary format.
	const maxLinks = records === 1 ? 1 : records * (records - 1);
	if (
		available &&
		typeof links === 'number' &&
		Number.isSafeInteger(links) &&
		links > 0 &&
		links <= maxLinks &&
		index.status === 'ready' &&
		index.history?.[0]?.matches_source === true &&
		officeReviewDate(index.history[0].version) === row.observed_date
	) {
		row.historical_links = links;
	}
	row.permissions = {
		sync: available && permissions.sync,
		rollback: !!portfolioRollbackPreview(row)
	};
}

const validInventory = (row: OfficeCatalogInventory) =>
	typeof row?.version === 'string' &&
	[
		row.total,
		row.navigation_candidates,
		row.reviewed_navigation ?? 0,
		row.held,
		row.reviewed_held_relations,
		row.executable,
		row.by_channel?.web,
		row.by_channel?.api,
		row.by_channel?.protocol,
		row.by_channel?.action
	].every(isCount);

// The first five effects can overlap. Save-before-read paths form a separate group.
const validReviewedEffects = (row: OfficeCatalogInventory) => {
	const data = row.reviewed_effects;
	if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length !== 7)
		return false;
	const counts = [
		data.may_lock,
		data.may_initialize,
		data.may_contact_provider,
		data.may_archive_pdf,
		data.may_record_issuance
	];
	const saveBeforeRead = data.may_save_before_read;
	return (
		isCount(data.distinct) &&
		isCount(saveBeforeRead) &&
		counts.every(isCount) &&
		data.distinct <= row.reviewed_held_relations &&
		saveBeforeRead + Math.max(...counts) <= data.distinct &&
		data.distinct <= saveBeforeRead + counts.reduce((sum, n) => sum + n, 0)
	);
};

// Only approved GET links count. A linked page may still be outside
// the local policy. Held Web records are a separate, non-navigation set.
const validCoverage = (row: OfficeCatalogInventory) => {
	const detail = row.review_coverage;
	const pageOnly = row.page_only_guides;
	if (detail === undefined) return row.reviewed_guides === undefined && pageOnly === undefined;
	if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return false;
	const { linked_roots, linked_in_policy, web, api, get, protocol, action } = detail;
	const policy = row.reviewed_navigation;
	const links = row.reviewed_held_relations;
	return (
		policy !== undefined &&
		Object.keys(detail).length === 7 &&
		[linked_roots, linked_in_policy, web, api, get, protocol, action].every(isCount) &&
		linked_roots <= Math.min(links, row.navigation_candidates) &&
		(links === 0) === (linked_roots === 0) &&
		linked_in_policy <= Math.min(policy, linked_roots) &&
		// A page can have independently reviewed UI evidence without a reviewed GET.
		(pageOnly === undefined || (isCount(pageOnly) && pageOnly <= policy - linked_in_policy)) &&
		(row.reviewed_guides === undefined
			? pageOnly === undefined
			: isCount(row.reviewed_guides) &&
				row.reviewed_guides >= (pageOnly ?? 0) &&
				row.reviewed_guides - (pageOnly ?? 0) <= linked_in_policy) &&
		policy + linked_roots - linked_in_policy <= row.navigation_candidates &&
		web + row.navigation_candidates === row.by_channel.web &&
		api + links === row.by_channel.api &&
		get + links === 545 &&
		protocol === row.by_channel.protocol && action === row.by_channel.action &&
		web + api + protocol + action + links === row.held
	);
};

// This partition applies only to the pinned 576 policy. Do not accept
// additional fields, raw page names or unreviewed changes in group counts.
const validNavigationReview = (row: OfficeCatalogInventory) => {
	const groups = row.navigation_review;
	if (groups === undefined) return true;
	if (!groups || typeof groups !== 'object' || Array.isArray(groups)) return false;
	const coverage = row.review_coverage;
	if (!coverage || row.reviewed_navigation === undefined) return false;
	return (
		Object.keys(groups).length === 6 &&
		groups.review_workflow === 1 &&
		groups.possible_initialization === 3 &&
		groups.provider_review === 6 &&
		groups.individual_scope === 3 &&
		groups.separate_identity === 3 &&
		groups.aggregation === 2 &&
		Object.values(groups).reduce((total, count) => total + count, 0) ===
			row.navigation_candidates - row.reviewed_navigation &&
		coverage.linked_roots - coverage.linked_in_policy === 9
	);
};

// The reviewed 576 release is immutable. Only its source-review count can grow.
const validFinanceSource = (row: OfficeCatalogInventory) =>
	validInventory(row) &&
	row.catalog_status === 'released_source' &&
	row.version === '576' &&
	row.total === 1230 &&
	row.held === 1140 &&
	row.navigation_candidates === 90 &&
	(row.reviewed_navigation === undefined || row.reviewed_navigation === 72) &&
	row.executable === 0 &&
	row.reviewed_held_relations <= 545 &&
	validCoverage(row) &&
	validNavigationReview(row) &&
	validReviewedEffects(row) &&
	Object.keys(row.by_channel).length === 4 &&
	row.by_channel.web === 119 &&
	row.by_channel.api === 1034 &&
	row.by_channel.protocol === 71 &&
	row.by_channel.action === 6;

const validCandidates = ({
	candidate_source_status: status,
	candidate_catalogs: rows
}: OfficeCatalog) => {
	if (!Array.isArray(rows)) return false;
	if (status === 'absent' || status === 'unavailable') return rows.length === 0;
	if (!rows.every((row) => validInventory(row) && row.catalog_status === 'candidate')) return false;
	if (status === undefined && rows.length === 0) return true;
	if ((status !== undefined && status !== 'verified') || rows.length !== 1) return false;
	const [row] = rows;
	const { web, api, protocol, action } = row.by_channel;
	return (
		row.version === '586' &&
		row.total === 51 &&
		row.held === 51 &&
		row.navigation_candidates === 0 &&
		(row.reviewed_navigation === undefined || row.reviewed_navigation === 0) &&
		row.executable === 0 &&
		row.reviewed_held_relations === 0 &&
		row.reviewed_effects === undefined &&
		row.review_coverage === undefined &&
		row.reviewed_guides === undefined &&
		row.page_only_guides === undefined &&
		row.navigation_review === undefined &&
		Object.keys(row.by_channel).length === 4 &&
		web === 12 &&
		api === 22 &&
		protocol === 12 &&
		action === 5 &&
		web + api + protocol + action === row.total
	);
};

const validOfficeAccess = ({
	access,
	permissions,
	reviewed_systems,
	index,
	source_catalog
}: OfficeCatalog) =>
	access === undefined ||
	(access?.inventory === true &&
		typeof access.portfolio === 'boolean' &&
		(access.portfolio || !reviewed_systems?.length) &&
		access.sync === permissions.sync &&
		access.rollback === permissions.rollback &&
		(!access.rollback ||
			(index.status !== 'source_unavailable' &&
				index.previous_generation !== null &&
				(!index.history || index.history[1]?.version === source_catalog.version))) &&
		access.business_data === false &&
		access.execute === false &&
		Object.keys(access).length === 6);

// Historical rows and a Web administrator role never imply an office grant.
export function officeAccessState(access: OfficeAccess | undefined, right: keyof OfficeAccess) {
	if (right === 'business_data' || right === 'execute') return 'denied';
	if (access?.[right] === true) return 'allowed';
	return access?.[right] === false ? 'denied' : 'unknown';
}

// Count from the start of this GET so network and parsing time consume the lease.
export function officeDeploymentState(
	catalog: OfficeCatalog,
	requestedAt: number,
	now = performance.now()
): { status: OfficeCatalog['source_deployment_status']; remaining: number } {
	const { source_deployment_status: status, source_valid_for_ms: duration } = catalog;
	if (catalog.index.status === 'source_unavailable') {
		return { status: 'unverified', remaining: 0 };
	}
	if (status !== 'source_version_confirmed') return { status, remaining: 0 };
	if (duration === undefined) return { status: 'unverified', remaining: 0 };
	const remaining = Math.floor(duration - (now - requestedAt));
	return remaining > 0 && remaining <= duration
		? { status, remaining }
		: { status: 'expired_attestation', remaining: 0 };
}

// A timed out POST remains indeterminate. Never automatically repeat a write.
// Keep the parent signal alive so the component can do a separate, bounded GET.
async function catalogRequest<T>(token: string, path: string, init: RequestInit) {
	const parent = init.signal;
	if (parent?.aborted) throw parent.reason;
	const controller = new AbortController();
	const cancel = () => controller.abort();
	parent?.addEventListener('abort', cancel, { once: true });
	const timer = setTimeout(cancel, init.method === 'POST' ? 30000 : 15000);
	try {
		const result = await request<T>(token, path, { ...init, signal: controller.signal });
		controller.signal.throwIfAborted();
		return result;
	} catch (error) {
		// The response body may settle after a timeout or account switch.
		// A late 422 cannot retire an intent that still needs confirmation.
		controller.signal.throwIfAborted();
		throw error;
	} finally {
		clearTimeout(timer);
		parent?.removeEventListener('abort', cancel);
	}
}

export const getOfficeCatalog = async (token: string, signal?: AbortSignal) => {
	const wall = Date.now();
	const start = performance.now();
	const result = await catalogRequest<OfficeCatalog>(token, '/office/catalog', {
		signal,
		redirect: 'error'
	});
	if (
		result?.status !== 'ok' ||
		result.system !== 'finance' ||
		!Number.isSafeInteger(result.session_valid_for_ms) ||
		result.session_valid_for_ms < 1 ||
		result.session_valid_for_ms > 180000 ||
		!validFinanceSource(result.source_catalog) ||
		!validCandidates(result) ||
		!deploymentStatuses.includes(result.source_deployment_status) ||
		!validTime(result.source_verified_at) ||
		(result.source_valid_for_ms !== undefined &&
			(result.source_deployment_status !== 'source_version_confirmed' ||
				!Number.isSafeInteger(result.source_valid_for_ms) ||
				result.source_valid_for_ms <= 0 ||
				result.source_valid_for_ms > 300000)) ||
		!validReviews(result.reviewed_systems) ||
		!validRetrieval(result.retrieval, result.source_catalog.version) ||
		!validValidation(result.validation, result.source_catalog.version) ||
		!validScopedValidation(result.role_validation, result.source_catalog.version, 'isolated_roles') ||
		!validScopedValidation(result.workflow_validation, result.source_catalog.version, 'isolated_workflows') ||
		!validScopedValidation(result.holdout_validation, result.source_catalog.version, 'isolated_holdout') ||
		!validRegression(result.followup_validation, result.source_catalog.version, 'isolated_followup') ||
		!validRegression(result.regression_validation, result.source_catalog.version, 'isolated_regression') ||
		!validRegression(result.transfer_validation, result.source_catalog.version, 'isolated_transfer') ||
		!validRegression(result.context_validation, result.source_catalog.version, 'isolated_context') ||
		!validSearchLanguages(result) ||
		(result.source_deployment_status === 'source_version_confirmed') !==
			(result.source_verified_at !== null) ||
		!validIndex(result.index, result.source_catalog.navigation_candidates, result.permissions) ||
		typeof result.permissions?.sync !== 'boolean' ||
		typeof result.permissions?.rollback !== 'boolean' ||
		!validOfficeAccess(result)
	) {
		throw new ThereRequestError(403, 'Catalog unavailable');
	}
	if (
		result.operations !== undefined &&
		(!result.access?.inventory || !validOperations(result.operations))
	) {
		delete result.operations;
	}
	if (result.permissions.rollback && !financeRollbackPreview(result)) {
		result.permissions.rollback = false;
		if (result.access) result.access.rollback = false;
	}
	for (const row of result.reviewed_systems ?? []) {
		restrictPortfolioIndex(row, result.access?.portfolio);
	}
	// The workspace also uses this GET to decide whether to offer the catalog tab.
	const elapsed = performance.now() - start;
	const wallElapsed = Date.now() - wall;
	if (!(elapsed >= 0 && wallElapsed >= 0 && Math.max(elapsed, wallElapsed) < result.session_valid_for_ms)) {
		throw new ThereRequestError(403, 'Catalog unavailable');
	}
	return result;
};

const successfulUpdates = ['applied', 'unchanged', 'duplicate'] as const;
export type OfficeUpdateReceipt = { status: (typeof successfulUpdates)[number] };

export const updateOfficeCatalog = async (
	token: string,
	action: 'sync' | 'rollback',
	generation: number,
	key: string,
	signal?: AbortSignal,
	system?: OfficePortfolioSystem
): Promise<OfficeUpdateReceipt> => {
	if (
		(system !== undefined && !portfolioSystems.includes(system)) ||
		(action !== 'sync' && action !== 'rollback')
	) {
		throw new ThereRequestError(403, 'Catalog unavailable');
	}
	if (!isCount(generation) || (action === 'rollback' && generation < 2)) {
		throw new ThereRequestError(409, 'Invalid generation');
	}
	const target = system ? `${system}/${action}` : action;
	const result = await catalogRequest<OfficeUpdateReceipt>(token, `/office/catalog/${target}`, {
		method: 'POST',
		redirect: 'error',
		headers: intentHeaders(key),
		body: JSON.stringify({ expected_generation: generation }),
		signal
	});
	// Unrecognized 2xx replies must not consume the pending idempotency key.
	if (!successfulUpdates.includes(result?.status)) {
		throw new ThereRequestError(503, 'Unconfirmed update');
	}
	return { status: result.status };
};

const identifier = (id: string) => encodeURIComponent(id);

export type ThereWikiPage = {
	slug: string;
	title: string;
	content?: string;
	version?: number;
	status?: string;
};
export type ThereWikiInput = {
	slug: string;
	title: string;
	content: string;
};
const wikiPath = (id: string) => `/knowledge/${identifier(id)}/wiki`;
const wikiSlug = (slug: string) => new URLSearchParams({ slug });
export const getThereWikiPages = (token: string, id: string, page = 1) =>
	request<TherePage<ThereWikiPage>>(token, `${wikiPath(id)}/pages?page=${page}`);
export const getThereWikiPage = (token: string, id: string, slug: string) =>
	request<{ data: ThereWikiPage }>(token, `${wikiPath(id)}/page?${wikiSlug(slug)}`);
export const searchThereWiki = (token: string, id: string, q: string) =>
	request<{ items: ThereWikiPage[] }>(
		token,
		`${wikiPath(id)}/search?${new URLSearchParams({ q })}`
	);
export const createThereWikiPage = (
	token: string,
	id: string,
	payload: ThereWikiInput,
	key: string
) =>
	request<{ data: ThereWikiPage }>(token, `${wikiPath(id)}/pages`, {
		method: 'POST',
		headers: intentHeaders(key),
		body: JSON.stringify(payload)
	});
export const updateThereWikiPage = (
	token: string,
	id: string,
	slug: string,
	content: string,
	expectedVersion: number,
	key: string
) =>
	request<{ data: ThereWikiPage }>(token, `${wikiPath(id)}/page?${wikiSlug(slug)}`, {
		method: 'PUT',
		headers: intentHeaders(key),
		body: JSON.stringify({ content, expected_version: expectedVersion })
	});
export const deleteThereWikiPage = (token: string, id: string, slug: string, key: string) =>
	request<{ deleted: boolean }>(token, `${wikiPath(id)}/page?${wikiSlug(slug)}`, {
		method: 'DELETE',
		headers: intentHeaders(key)
	});

export const getThereStatus = (token: string) =>
	request<{ modules: ThereModule[]; version: string }>(token, '/status');

export const getThereKnowledge = (token: string) =>
	request<{ items: ThereKnowledge[] }>(token, '/knowledge');

export const createThereKnowledge = (
	token: string,
	name: string,
	description: string,
	key: string,
	baseType: 'document' | 'faq' = 'document'
) =>
	request<ThereKnowledge>(token, '/knowledge', {
		method: 'POST',
		headers: intentHeaders(key),
		body: JSON.stringify({ name, description, base_type: baseType })
	});

export const deleteThereKnowledge = (token: string, id: string, key: string) =>
	request<void>(token, `/knowledge/${identifier(id)}`, {
		method: 'DELETE',
		headers: intentHeaders(key)
	});

export const getThereDocuments = (token: string, id: string, page = 1) =>
	request<{ items: ThereDocument[]; total?: number; has_more?: boolean }>(
		token,
		`/knowledge/${identifier(id)}/documents?page=${page}`
	);

export const createThereDocument = (
	token: string,
	id: string,
	title: string,
	content: string,
	key: string
) =>
	request<ThereDocument>(token, `/knowledge/${identifier(id)}/documents/manual`, {
		method: 'POST',
		headers: intentHeaders(key),
		body: JSON.stringify({ title, content })
	});

export const uploadThereDocument = (token: string, id: string, file: File, key: string) => {
	const body = new FormData();
	body.append('file', file);
	return request<ThereDocument>(token, `/knowledge/${identifier(id)}/documents/file`, {
		method: 'POST',
		headers: intentHeaders(key),
		body
	});
};

export const deleteThereDocument = (token: string, id: string, documentId: string, key: string) =>
	request<void>(token, `/knowledge/${identifier(id)}/documents/${identifier(documentId)}`, {
		method: 'DELETE',
		headers: intentHeaders(key)
	});

export const searchThereKnowledge = (token: string, id: string, query: string) =>
	request<{ items: ThereSearchResult[] }>(token, `/knowledge/${identifier(id)}/search`, {
		method: 'POST',
		body: JSON.stringify({ query, limit: 5 })
	});

export const searchThereCatalog = (token: string, query: string, limit = 30) =>
	request<{ items: ThereSkill[]; total: number }>(
		token,
		`/catalog?${new URLSearchParams({ q: query, limit: String(limit) })}`
	);

export const getThereSkill = (token: string, id: string) =>
	request<ThereSkillDetail>(token, `/catalog/${identifier(id)}`);

export const activateThereSkill = (token: string, id: string, digest: string, key: string) =>
	request<{ skill_id: string; name: string }>(token, `/catalog/${identifier(id)}/activate`, {
		method: 'POST',
		headers: intentHeaders(key),
		body: JSON.stringify({ digest, reviewed: true })
	});

export const searchThereResearch = (token: string, query: string, limit = 10) =>
	request<ThereResearch>(
		token,
		`/research?${new URLSearchParams({ q: query, limit: String(limit) })}`
	);

export const getTherePapers = (token: string) => request<{ items: TherePaper[] }>(token, '/papers');

export const saveTherePaper = (token: string, paper: TherePaperInput, key: string) =>
	request<TherePaper>(token, '/papers', {
		method: 'POST',
		headers: intentHeaders(key),
		body: JSON.stringify(paper)
	});

export const getThereOperations = (token: string) =>
	request<{ items: ThereOperation[] }>(token, '/operations');

const documentPath = (id: string, documentId: string) =>
	`/knowledge/${identifier(id)}/documents/${identifier(documentId)}`;
const chunkPath = (id: string, documentId: string, chunkId: string) =>
	`${documentPath(id, documentId)}/chunks/${identifier(chunkId)}`;

export const reparseThereDocument = (token: string, id: string, documentId: string, key: string) =>
	request<unknown>(token, `${documentPath(id, documentId)}/reparse`, {
		method: 'POST',
		headers: intentHeaders(key),
		body: JSON.stringify({})
	});

export const getThereChunks = (token: string, id: string, documentId: string, page = 1) =>
	request<TherePage<ThereChunk>>(token, `${documentPath(id, documentId)}/chunks?page=${page}`);

export const updateThereChunk = (
	token: string,
	id: string,
	documentId: string,
	chunkId: string,
	content: string,
	expectedRevision: number,
	key: string
) =>
	request<unknown>(token, chunkPath(id, documentId, chunkId), {
		method: 'PUT',
		headers: intentHeaders(key),
		body: JSON.stringify({ content, expected_revision: expectedRevision })
	});

export const getThereChunkRevisions = (
	token: string,
	id: string,
	documentId: string,
	chunkId: string
) =>
	request<{ items: ThereChunkRevision[]; current_revision?: number }>(
		token,
		`${chunkPath(id, documentId, chunkId)}/revisions`
	);

export const restoreThereChunk = (
	token: string,
	id: string,
	documentId: string,
	chunkId: string,
	version: number,
	expectedRevision: number,
	key: string
) =>
	request<unknown>(token, `${chunkPath(id, documentId, chunkId)}/revert`, {
		method: 'POST',
		headers: intentHeaders(key),
		body: JSON.stringify({ version, expected_revision: expectedRevision })
	});

export const getThereFaq = (token: string, id: string, page = 1) =>
	request<TherePage<ThereFaq>>(token, `/knowledge/${identifier(id)}/faq?page=${page}`);

export const getThereFaqEntry = (token: string, id: string, entryId: string) =>
	request<{ data: ThereFaq }>(
		token,
		`/knowledge/${identifier(id)}/faq/${identifier(entryId)}`
	).then((result) => result.data);

export const createThereFaq = (token: string, id: string, payload: ThereFaqInput, key: string) =>
	request<unknown>(token, `/knowledge/${identifier(id)}/faq`, {
		method: 'POST',
		headers: intentHeaders(key),
		body: JSON.stringify(payload)
	});

export const updateThereFaq = (
	token: string,
	id: string,
	entryId: string,
	payload: ThereFaqInput,
	key: string
) =>
	request<unknown>(token, `/knowledge/${identifier(id)}/faq/${identifier(entryId)}`, {
		method: 'PUT',
		headers: intentHeaders(key),
		body: JSON.stringify(payload)
	});

export const deleteThereFaq = (token: string, id: string, entryId: string, key: string) =>
	request<unknown>(token, `/knowledge/${identifier(id)}/faq/${identifier(entryId)}`, {
		method: 'DELETE',
		headers: intentHeaders(key)
	});
