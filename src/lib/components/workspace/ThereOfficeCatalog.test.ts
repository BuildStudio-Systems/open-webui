import { readFileSync } from 'node:fs';
import { compile } from 'svelte/compiler';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	financeRollbackPreview,
	officeDeploymentState,
	officeOperationsRemaining,
	portfolioRollbackPreview,
	ThereRequestError,
	type OfficeCatalog,
	type OfficeOperations
} from '../../apis/there';

vi.mock('$lib/constants', () => ({ WEBUI_API_BASE_URL: '/api/v1' }));

const filename = 'src/lib/components/workspace/ThereOfficeCatalog.svelte';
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
const instantiate = new Function(
	'deps',
	`
const {onMount, window, document, localStorage, getOfficeCatalog, officeDeploymentState,
	officeOperationsRemaining, financeRollbackPreview, portfolioRollbackPreview, ThereRequestError} = deps;
${code}
onDenied = deps.onDenied;
submit = deps.submit;
return { refresh, confirm: () => confirming = true, select: () => portfolioConfirm = snapshot.reviewed_systems[0],
	get state() { return { snapshot, busy, failed, message, receipt, confirming, portfolioConfirm, portfolioNotice, catalogOutcome, operations, deployment, secondsLeft }; } };
`
);

const updated = 1_790_000_000;

function overview(generation: number, rollback = true): OfficeCatalog {
	const history = [generation, generation - 1].map((value) => ({
		generation: value,
		version: '576',
		updated_at: updated,
		matches_source: true,
		added: 1,
		changed: 0,
		removed: 0
	}));
	return {
		status: 'ok',
		system: 'finance',
		session_valid_for_ms: 180000,
		source_catalog: {
			version: '576', catalog_status: 'released_source', total: 90,
			by_channel: { web: 90, api: 0, protocol: 0, action: 0 }, navigation_candidates: 90,
			held: 0, reviewed_held_relations: 0, executable: 0
		},
		source_deployment_status: 'unverified',
		source_verified_at: null,
		candidate_catalogs: [],
		access: { inventory: true, portfolio: true, rollback, sync: true, business_data: false, execute: false },
		permissions: { rollback, sync: true },
		index: {
			generation, previous_generation: generation - 1, updated_at: updated, status: 'ready',
			added: 1, changed: 0, removed: 0, history
		}
	};
}

function reviewed(generation: number, rollback = true): OfficeCatalog {
	const catalog = overview(generation);
	catalog.reviewed_systems = [{
		system: 'share', source_status: 'published_source', release: 'test-release',
		observed_date: '2026-12-31', published_records: 1, pending_records: 0,
		version_difference: 'unverified', locatable: false, viewable: false, executable: false,
		index: { ...catalog.index, history: catalog.index.history?.map((entry) => ({ ...entry, version: '20261231' })) },
		permissions: { rollback, sync: true }
	}];
	return catalog;
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<T>((done, fail) => {
		resolve = done;
		reject = fail;
	});
	return { promise, resolve, reject };
}

function sampleStatus(checked_at = updated): OfficeOperations {
	return {
		source_status: 'recent_snapshot', checked_at, oldest_observed_at: checked_at - 1,
		local_restore: 'consistent', asset_binding: 'confirmed', independent_restore: 'confirmed',
		audit_status: 'normal', valid_for_ms: 2000
	};
}

function verified(generation: number): OfficeCatalog {
	return {
		...overview(generation), operations: sampleStatus(),
		source_deployment_status: 'source_version_confirmed', source_verified_at: updated,
		source_valid_for_ms: 2000
	};
}

let cleanup: () => void;
function mount() {
	let setup!: () => () => void;
	const browser = Object.assign(new EventTarget(), {
		clearTimeout, setTimeout, clearInterval, setInterval
	});
	const document = Object.assign(new EventTarget(), { hidden: false, hasFocus: () => true });
	const getOfficeCatalog = vi.fn();
	const submit = vi.fn();
	const onDenied = vi.fn();
	const localStorage = { token: 'isolated-admin-session' };
	const component = instantiate({
		onMount: (callback: typeof setup) => (setup = callback), window: browser, document,
		localStorage, getOfficeCatalog, submit, onDenied, financeRollbackPreview, portfolioRollbackPreview,
		ThereRequestError, officeDeploymentState,
		officeOperationsRemaining
	});
	return { ...component, get state() { return component.state; }, getOfficeCatalog, submit, onDenied, browser, document, localStorage,
		start: () => { cleanup = setup(); } };
}

describe('Office catalog refresh lifecycle', () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
	});
	afterEach(() => {
		cleanup?.();
		vi.useRealTimers();
	});

	it.each(['finance', 'share'] as const)('expires the %s confirmation before polling', async (scope) => {
		const page = mount();
		page.getOfficeCatalog.mockResolvedValueOnce({ ...reviewed(3), session_valid_for_ms: 1500 });
		page.start();
		await vi.advanceTimersByTimeAsync(1000);
		if (scope === 'share') page.select();
		else page.confirm();
		await vi.advanceTimersByTimeAsync(500);
		expect(page.state.snapshot).toBeNull();
		expect(page.state.portfolioConfirm).toBeUndefined();
		expect(page.state.confirming).toBe(false);
		expect(page.onDenied).toHaveBeenCalledTimes(1);
		await page.refresh('rollback');
		page.browser.dispatchEvent(new Event('focus'));
		await vi.advanceTimersByTimeAsync(60_000);
		expect(page.getOfficeCatalog).toHaveBeenCalledTimes(1);
		expect(page.submit).not.toHaveBeenCalled();
		expect(page.onDenied).toHaveBeenCalledTimes(1);
	});

	it.each(['sync', 'rollback'] as const)('does not renew the display during a delayed %s', async (action) => {
		const page = mount();
		const write = deferred<{ status: 'applied' }>();
		page.getOfficeCatalog.mockResolvedValueOnce({ ...overview(3), session_valid_for_ms: 1000 });
		page.submit.mockReturnValueOnce(write.promise);
		page.start();
		await vi.advanceTimersByTimeAsync(0);
		if (action === 'rollback') page.confirm();
		const outstanding = page.refresh(action);
		await vi.advanceTimersByTimeAsync(1000);
		expect(page.onDenied).toHaveBeenCalledTimes(1);
		expect(page.submit.mock.calls[0][2].aborted).toBe(true);
		write.resolve({ status: 'applied' });
		await outstanding;
		expect(page.state.receipt).toBeUndefined();
		expect(page.state.catalogOutcome).toBe(false);
		expect(page.getOfficeCatalog).toHaveBeenCalledTimes(1);
		expect(page.submit).toHaveBeenCalledTimes(1);
	});

	it.each(['first', 'manual', 'poll', 'readback'] as const)(
		'discards a %s read received after the login limit',
		async (phase) => {
			const page = mount();
			const late = deferred<OfficeCatalog>();
			if (phase !== 'first')
				page.getOfficeCatalog.mockResolvedValueOnce({ ...overview(3), session_valid_for_ms: 61000 });
			page.getOfficeCatalog.mockReturnValueOnce(late.promise);
			page.submit.mockResolvedValue({ status: 'applied' });
			page.start();
			await vi.advanceTimersByTimeAsync(0);
			if (phase === 'manual') void page.refresh();
			if (phase === 'readback') void page.refresh('sync');
			if (phase === 'poll') page.confirm();
			await vi.advanceTimersByTimeAsync(61001);
			late.resolve({ ...overview(4), operations: sampleStatus(), session_valid_for_ms: phase === 'first' ? 1000 : 120000 });
			await vi.advanceTimersByTimeAsync(0);
			expect(page.state.snapshot).toBeNull();
			expect(page.state.confirming).toBe(false);
			expect(page.state.operations).toBeUndefined();
			expect(page.state.message).toBe('');
			expect(page.onDenied).toHaveBeenCalledTimes(1);
			expect(page.submit).toHaveBeenCalledTimes(phase === 'readback' ? 1 : 0);
		}
	);

	it('cancels the old timer only after a successful authorized refresh', async () => {
		const page = mount();
		page.getOfficeCatalog.mockResolvedValueOnce({ ...overview(2), session_valid_for_ms: 61000 })
			.mockResolvedValueOnce({ ...overview(3), session_valid_for_ms: 5000 });
		page.start();
		await vi.advanceTimersByTimeAsync(61000);
		expect(page.state.snapshot?.index.generation).toBe(3);
		expect(page.onDenied).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(4000);
		expect(page.state.snapshot).toBeNull();
		expect(page.onDenied).toHaveBeenCalledTimes(1);
	});

	it.each(['sync', 'focus', 'rollback'] as const)('checks elapsed wall time before %s after sleep', async (trigger) => {
		const page = mount();
		const wall = vi.spyOn(Date, 'now').mockReturnValue(10_000);
		try {
			page.getOfficeCatalog.mockResolvedValueOnce({ ...overview(2), session_valid_for_ms: 3000 });
			page.start();
			await vi.advanceTimersByTimeAsync(0);
			page.confirm();
			wall.mockReturnValue(13_001);
			if (trigger === 'focus') page.browser.dispatchEvent(new Event('focus'));
			else await page.refresh(trigger);
			expect(page.onDenied).toHaveBeenCalledTimes(1);
			expect(page.state.snapshot).toBeNull();
			expect(page.submit).not.toHaveBeenCalled();
		} finally {
			wall.mockRestore();
		}
	});

	it.each(['first', 'poll', 'manual retry'] as const)('charges sleep during the %s GET to both short evidence lifetimes', async (phase) => {
		const page = mount();
		const pending = deferred<OfficeCatalog>();
		const clock = vi.spyOn(Date, 'now').mockReturnValue(10_000);
		try {
			if (phase !== 'first') page.getOfficeCatalog.mockResolvedValueOnce(overview(2));
			if (phase === 'manual retry') {
				page.submit.mockResolvedValueOnce({ status: 'applied' });
				page.getOfficeCatalog.mockRejectedValueOnce(new Error('interrupted'));
			}
			page.getOfficeCatalog.mockReturnValueOnce(pending.promise);
			page.start();
			await vi.advanceTimersByTimeAsync(0);
			if (phase === 'poll') await vi.advanceTimersByTimeAsync(60_000);
			if (phase === 'manual retry') {
				await page.refresh('sync');
				void page.refresh();
			}
			clock.mockReturnValue(12_001);
			pending.resolve(verified(3));
			await vi.advanceTimersByTimeAsync(0);
			expect(page.state.snapshot?.index.generation).toBe(3);
			expect(page.state.operations).toBeUndefined();
			expect(page.state.deployment).toBe('expired_attestation');
			expect(page.state.secondsLeft).toBe(0);
			expect(page.state.receipt).toBe(phase === 'manual retry' ? 'applied' : undefined);
			expect(page.submit).toHaveBeenCalledTimes(phase === 'manual retry' ? 1 : 0);
			expect(page.onDenied).not.toHaveBeenCalled();
		} finally {
			clock.mockRestore();
		}
	});

	it.each(['focus', 'heartbeat', 'blurred'] as const)('retires short evidence on %s without extending it or issuing a write', async (trigger) => {
		const page = mount();
		const clock = vi.spyOn(Date, 'now').mockReturnValue(10_000);
		try {
			page.getOfficeCatalog.mockResolvedValueOnce(verified(2));
			page.start();
			await vi.advanceTimersByTimeAsync(0);
			expect(page.state.deployment).toBe('source_version_confirmed');
			expect(page.state.secondsLeft).toBe(2);
			expect(page.state.operations).toBeDefined();
			if (trigger === 'blurred') page.browser.dispatchEvent(new Event('blur'));
			clock.mockReturnValue(12_000);
			if (trigger === 'heartbeat') await vi.advanceTimersByTimeAsync(1_000);
			else page.browser.dispatchEvent(new Event('focus'));
			expect(page.state.snapshot?.index.generation).toBe(2);
			expect(page.state.operations).toBeUndefined();
			expect(page.state.deployment).toBe('expired_attestation');
			clock.mockReturnValue(10_500);
			page.browser.dispatchEvent(new Event('focus'));
			await vi.advanceTimersByTimeAsync(500);
			expect(page.state.deployment).toBe('expired_attestation');
			expect(page.state.operations).toBeUndefined();
			expect(page.getOfficeCatalog).toHaveBeenCalledTimes(1);
			expect(page.submit).not.toHaveBeenCalled();
		} finally {
			clock.mockRestore();
		}
	});

	it('compiles the real Svelte component', () => {
		expect(compile(source, { filename, generate: 'client' }).js.code).toContain('refresh');
	});

	it.each(['en-US', 'ja-JP', 'zh-CN'])('explains the six review groups in %s', (language) => {
		const translations = JSON.parse(readFileSync(`src/lib/i18n/locales/${language}/translation.json`, 'utf8'));
		for (const key of [
			'Pages outside local policy',
			'Each page is counted once by its main review topic. These pages remain unavailable for lookup.',
			'Review workflow',
			'Possible data initialization',
			'External services',
			'Personal data scope',
			'Separate identity checks',
			'Cross-company aggregation',
			'Pages with source links in this group'
		]) {
			expect(source).toContain(`'${key}'`);
			expect(translations[key]).toBeTruthy();
			if (language !== 'en-US') expect(translations[key]).not.toBe(key);
		}
		expect(source).toContain('coverage.linked_roots - coverage.linked_in_policy');
		expect(source).toContain('source.navigation_candidates - source.reviewed_navigation');
	});

	it.each(['en-US', 'ja-JP', 'zh-CN'])('distinguishes guide coverage from permission in %s', (language) => {
		const translations = JSON.parse(readFileSync(`src/lib/i18n/locales/${language}/translation.json`, 'utf8'));
		const label = 'Pages with trilingual guidance';
		const note = 'Guidance is missing for {{remaining}} policy pages. Viewing a guide requires separate permission.';
		expect(source).toContain('source.reviewed_navigation - source.reviewed_guides');
		expect(source).toContain(`$i18n.t('${note}'`);
		expect(source).toContain(`$i18n.t('${label}')`);
		expect(translations[label]).toBeTruthy();
		expect(translations[note]).toContain('{{remaining}}');
		const complete = 'Every page in the local policy has a guide. Viewing a guide requires separate permission.';
		const pageOnly = '{{pages}} guides rely on page source alone. They grant no API access.';
		expect(source).toContain('source.reviewed_guides === source.reviewed_navigation');
		expect(source).toContain(`$i18n.t('${complete}')`);
		expect(source).toContain(`$i18n.t('${pageOnly}'`);
		expect(translations[complete]).toBeTruthy();
		expect(translations[pageOnly]).toContain('{{pages}}');
	});

	it.each(['en-US', 'ja-JP', 'zh-CN'])('labels potentially saving paths separately in %s', (language) => {
		const label = 'May save or issue before reading';
		const explanation =
			'The first five counts can overlap. Issuance does not confirm receipt. Flows that may save a price list or issue a document before reading are counted separately. No API calls are enabled.';
		const translations = JSON.parse(readFileSync(`src/lib/i18n/locales/${language}/translation.json`, 'utf8'));
		expect(source).toContain('data-office-effect="save-before-read"');
		expect(source).toContain('number.format(effects.may_save_before_read)');
		expect(source).toContain(`$i18n.t('${label}')`);
		expect(source).toContain(`$i18n.t('${explanation}')`);
		expect(translations[label]).toBeTruthy();
		expect(translations[explanation]).toContain(
			({ 'en-US': 'issue a document', 'ja-JP': '帳票を発行', 'zh-CN': '开具单据' } as Record<string, string>)[language]
		);
		expect(source).toContain("['Record export issuance', effects.may_record_issuance]");
		expect(translations['Record export issuance']).toBeTruthy();
	});

	it.each(['en-US', 'ja-JP', 'zh-CN'])('distinguishes independent workflow results from all regression groups in %s', (language) => {
		const translations = JSON.parse(readFileSync(`src/lib/i18n/locales/${language}/translation.json`, 'utf8'));
		const labels = [
			'Workflow regression',
			'Follow-up regression',
			'Workflow context regression',
			'Filter and field regression',
			'Company export regression',
			'Independent workflow test',
			'Finance {{version}} · Six workflows with simulated accountant and platform administrator permissions. These questions were used to improve search.',
			'Finance {{version}} · Independently written questions for the same six workflows, tested locally after ranking was fixed. No live access was granted.',
			'Uses existing regression questions.'
		];
		for (const label of labels) {
			expect(source).toContain(`$i18n.t('${label}'`);
			expect(translations[label]).toBeTruthy();
		}
		expect(source).toContain("snapshot.holdout_validation, snapshot.validation, snapshot.transfer_validation");
		expect(source).toContain("showAllTests ? metrics : metrics.slice(0, 1)");
		expect(source).toContain("metric.scope === 'isolated_regression' ? 'fields'");
		expect(source).toContain("metric.scope.replace('isolated_', '')");
		expect(source).toContain('validation ? metric.cases : metric.samples');
		expect(source).toContain("holdout ? 'holdout_validation' : workflows ? 'workflow_validation' : roles ? 'role_validation'");
	});

	it.each(['finance', 'share', 'slot'] as const)('keeps the unread %s result across repeated manual GET failures', async (system) => {
		const page = mount();
		const finance = system === 'finance';
		const action = system === 'share' ? 'rollback' : 'sync';
		const first = finance ? overview(2) : reviewed(2);
		const next = finance ? overview(3) : reviewed(3);
		const target = first.reviewed_systems?.[0];
		if (!finance) {
			target!.system = system;
			next.reviewed_systems![0].system = system;
		}
		const row = next.reviewed_systems?.[0] ?? next;
		row.permissions = { sync: false, rollback: false };
		if (finance) next.access = { ...next.access!, ...row.permissions };
		row.index!.paused = action === 'rollback';
		row.index!.last_update = { at: updated, outcome: action === 'rollback' ? 'restored' : 'synced' };
		page.getOfficeCatalog.mockResolvedValueOnce(first)
			.mockRejectedValueOnce(new ThereRequestError(503, 'unavailable'))
			.mockRejectedValueOnce(new Error('delayed'))
			.mockResolvedValue(next);
		page.submit.mockResolvedValueOnce({ status: 'applied' });
		page.start();
		await vi.advanceTimersByTimeAsync(0);
		if (action === 'rollback') page.select();
		await page.refresh(action, target);
		await page.refresh();
		expect(page.state.catalogOutcome).toBe(true);
		expect(page.state.snapshot).toBeNull();
		expect(page.state.receipt ?? page.state.portfolioNotice).toBeUndefined();
		await Promise.all([page.refresh(), page.refresh()]);
		expect(page.getOfficeCatalog).toHaveBeenCalledTimes(4);
		expect(page.state.snapshot).toBe(next);
		if (finance) expect(page.state.receipt).toBe('applied');
		else expect(page.state.portfolioNotice).toMatchObject({ system, generation: 3, outcome: 'applied' });
		await page.refresh();
		expect(page.state.receipt ?? page.state.portfolioNotice).toBeUndefined();
		expect(page.submit).toHaveBeenCalledTimes(1);
	});

	it.each(['finance', 'share'] as const)('never repeats an already displayed %s result after an unrelated poll error', async (system) => {
		const page = mount();
		const make = system === 'finance' ? overview : reviewed;
		const first = make(2);
		page.getOfficeCatalog.mockResolvedValueOnce(first).mockResolvedValueOnce(make(3))
			.mockRejectedValueOnce(new Error('later outage')).mockResolvedValue(make(3));
		page.submit.mockResolvedValueOnce({ status: 'applied' });
		page.start();
		await vi.advanceTimersByTimeAsync(0);
		await page.refresh('sync', first.reviewed_systems?.[0]);
		expect(page.state.receipt ?? page.state.portfolioNotice).toBeDefined();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(page.state.failed).toBe(true);
		expect(page.state.catalogOutcome).toBe(false);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(page.state.receipt ?? page.state.portfolioNotice).toBeUndefined();
		expect(page.submit).toHaveBeenCalledTimes(1);
	});

	for (const system of ['finance', 'share'] as const) {
		it.each([
			'failed', 'paused', 'recovered', 'missing proof', 'damaged', 'capacity', 'resumed'
		])(`drops a conflicting ${system} notice permanently on same-generation %s`, async (change) => {
			const page = mount();
			const make = system === 'finance' ? overview : reviewed;
			const first = make(2);
			const generation = change === 'recovered' ? 2 : 3;
			const next = make(generation);
			const index = (next.reviewed_systems?.[0] ?? next).index!;
			const target = first.reviewed_systems?.[0];
			index.failures = 0;
			index.paused = false;
			if (change === 'failed') Object.assign(index, { status: 'failed', failures: 1 });
			if (change === 'paused') index.paused = true;
			if (change === 'missing proof') Object.assign(index, { status: 'source_unavailable', publication_unverified: true });
			if (change === 'damaged') index.status = 'damaged';
			if (change === 'capacity') Object.assign(index, { paused: true, last_update: { at: updated, outcome: 'failed' } });
			if (change === 'recovered' || change === 'resumed') index.last_update = { at: updated, outcome: 'synced' };
			page.getOfficeCatalog.mockResolvedValueOnce(first).mockRejectedValueOnce(new Error('readback'))
				.mockResolvedValueOnce(next).mockResolvedValue(make(generation));
			if (change === 'recovered') page.submit.mockRejectedValueOnce(new ThereRequestError(422, 'catalog_update_failed'));
			else page.submit.mockResolvedValueOnce({ status: 'applied' });
			page.start();
			await vi.advanceTimersByTimeAsync(0);
			const rollback = change === 'capacity' || change === 'resumed';
			if (rollback) target ? page.select() : page.confirm();
			await page.refresh(rollback ? 'rollback' : 'sync', target);
			await vi.advanceTimersByTimeAsync(60_000);
			expect(page.state.snapshot).toBe(next);
			expect(page.state.message).toBe('');
			expect(page.state.receipt ?? page.state.portfolioNotice).toBeUndefined();
			await vi.advanceTimersByTimeAsync(60_000);
			expect(page.state.receipt ?? page.state.portfolioNotice).toBeUndefined();
			expect(page.state.message).toBe('');
			expect(page.submit).toHaveBeenCalledTimes(1);
		});
	}

	it.each(['no read', 'switched login', 'later generation', 'hidden', 'other system', 'expired'] as const)(
		'discards the unread notice on a manual recovery with %s', async (reason) => {
			const page = mount();
			const first = reviewed(2);
			const readback = reviewed(reason === 'later generation' ? 4 : 3);
			if (reason === 'other system') readback.reviewed_systems![0].system = 'slot';
			const pending = deferred<OfficeCatalog>();
			page.getOfficeCatalog.mockResolvedValueOnce({ ...first, session_valid_for_ms: 5000 })
				.mockRejectedValueOnce(new Error('unavailable')).mockReturnValueOnce(pending.promise)
				.mockResolvedValue(reviewed(3));
			page.submit.mockResolvedValueOnce({ status: 'applied' });
			page.start();
			await vi.advanceTimersByTimeAsync(0);
			await page.refresh('sync', first.reviewed_systems![0]);
			const retry = page.refresh();
			if (reason === 'hidden') {
				page.document.hidden = true;
				page.document.dispatchEvent(new Event('visibilitychange'));
			}
			if (reason === 'switched login') page.localStorage.token = 'new-user';
			if (reason === 'expired') await vi.advanceTimersByTimeAsync(5000);
			if (reason === 'no read') pending.reject(new ThereRequestError(403, 'private'));
			else pending.resolve(readback);
			await retry;
			if (reason === 'hidden') {
				page.document.hidden = false;
				page.document.dispatchEvent(new Event('visibilitychange'));
			}
			await vi.advanceTimersByTimeAsync(60_000);
			expect(page.state.portfolioNotice).toBeUndefined();
			expect(page.state.catalogOutcome).toBe(false);
			expect(page.submit).toHaveBeenCalledTimes(1);
			if (['no read', 'switched login', 'expired'].includes(reason)) {
				expect(page.onDenied).toHaveBeenCalledTimes(1);
				expect(page.state.snapshot).toBeNull();
			} else {
				expect(page.onDenied).not.toHaveBeenCalled();
				expect(page.state.snapshot?.reviewed_systems?.[0].system).toBe('share');
			}
		}
	);

	it.each(['finance', 'share', 'order', 'slot', 'web'] as const)(
		'never infers success for %s from another writer after manual recovery', async (system) => {
			const page = mount();
			const first = system === 'finance' ? overview(2) : reviewed(2);
			const next = system === 'finance' ? overview(3) : reviewed(3);
			const target = first.reviewed_systems?.[0];
			if (system !== 'finance') {
				target!.system = system;
				next.reviewed_systems![0].system = system;
			}
			const row = next.reviewed_systems?.[0] ?? next;
			row.index!.last_update = { at: updated, outcome: 'synced' };
			row.index!.paused = false;
			page.submit.mockRejectedValueOnce(new Error('lost acknowledgement'));
			page.getOfficeCatalog.mockResolvedValueOnce(first)
				.mockRejectedValueOnce(new ThereRequestError(503, 'unavailable')).mockResolvedValueOnce(next);
			page.start();
			await vi.advanceTimersByTimeAsync(0);
			await page.refresh('sync', target);
			await page.refresh();
			expect(page.state.receipt).toBeUndefined();
			if (system === 'finance') expect(page.state.message).toContain('unconfirmed');
			else expect(page.state.portfolioNotice).toMatchObject({ system, generation: 3, outcome: 'unconfirmed' });
			expect(page.submit).toHaveBeenCalledTimes(1);
			expect(page.getOfficeCatalog).toHaveBeenCalledTimes(3);
		}
	);

	it('recovers from a transient read error without submitting a write', async () => {
		const page = mount();
		page.getOfficeCatalog.mockRejectedValueOnce(new Error('temporarily unavailable'));
		page.getOfficeCatalog.mockResolvedValueOnce(overview(3));
		page.start();
		await vi.advanceTimersByTimeAsync(0);
		expect(page.state.failed).toBe(true);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(page.getOfficeCatalog).toHaveBeenCalledTimes(2);
		expect(page.state.snapshot?.index.generation).toBe(3);
		expect(page.state.failed).toBe(false);
		expect(page.submit).not.toHaveBeenCalled();
	});

	it('keeps the manual write receipt until an explicit refresh after a periodic read', async () => {
		const page = mount();
		page.getOfficeCatalog.mockResolvedValueOnce(overview(2)).mockResolvedValue(overview(3));
		page.submit.mockResolvedValue({ status: 'applied' });
		page.start();
		await vi.advanceTimersByTimeAsync(0);
		await page.refresh('sync');
		expect(page.state.receipt).toBe('applied');
		await vi.advanceTimersByTimeAsync(60_000);
		expect(page.state.receipt).toBe('applied');
		expect(page.submit).toHaveBeenCalledTimes(1);
		await page.refresh();
		expect(page.state.receipt).toBeUndefined();
	});

	it('retains failure context for a read-only retry and never repeats a failed write', async () => {
		const page = mount();
		page.getOfficeCatalog.mockResolvedValueOnce(overview(2))
			.mockRejectedValueOnce(new Error('temporarily unavailable')).mockResolvedValueOnce(overview(3));
		page.submit.mockRejectedValueOnce(new ThereRequestError(409, 'conflict'));
		page.start();
		await vi.advanceTimersByTimeAsync(0);
		await page.refresh('sync');
		expect(page.state.failed).toBe(true);
		expect(page.state.catalogOutcome).toBe(true);
		expect(page.state.snapshot).toBeNull();
		expect(page.state.message).toBe('');
		await vi.advanceTimersByTimeAsync(60_000);
		expect(page.state.snapshot?.index.generation).toBe(3);
		expect(page.state.message).toBe('The index changed. Review the latest version before retrying.');
		expect(page.submit).toHaveBeenCalledTimes(1);
	});

	it('shows a Finance rollback only after a matching read-only recovery and clears it on advancement', async () => {
		const page = mount();
		const readOnly = overview(3, false);
		readOnly.permissions.sync = false;
		readOnly.access!.sync = false;
		page.getOfficeCatalog.mockResolvedValueOnce(overview(2))
			.mockRejectedValueOnce(new ThereRequestError(503, 'unavailable'))
			.mockResolvedValueOnce(readOnly).mockResolvedValueOnce(overview(4));
		page.submit.mockResolvedValue({ status: 'applied' });
		page.start();
		await vi.advanceTimersByTimeAsync(0);
		page.confirm();
		await page.refresh('rollback');
		expect(page.state.failed).toBe(true);
		expect(page.state.snapshot).toBeNull();
		expect(page.state.confirming).toBe(false);
		expect(page.state.receipt).toBeUndefined();
		expect(page.state.message).toBe('');
		await vi.advanceTimersByTimeAsync(60_000);
		expect(page.state.snapshot).toBe(readOnly);
		expect(page.state.message).toBe('Index restored');
		expect(page.state.receipt).toBe('applied');
		expect(page.state.portfolioNotice).toBeUndefined();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(page.state.receipt).toBeUndefined();
		expect(page.state.message).toBe('');
		expect(page.state.catalogOutcome).toBe(false);
		expect(page.submit).toHaveBeenCalledTimes(1);
		expect(page.submit).toHaveBeenCalledWith('rollback', 2, expect.any(AbortSignal), undefined);
	});

	it('rechecks inventory on a forbidden Finance write and keeps the read-only catalog', async () => {
		const page = mount();
		const readOnly = overview(2, false);
		readOnly.permissions.sync = false;
		readOnly.access!.sync = false;
		page.getOfficeCatalog.mockResolvedValueOnce(overview(2)).mockResolvedValue(readOnly);
		page.submit.mockRejectedValue(new ThereRequestError(403, 'forbidden'));
		page.start();
		await vi.advanceTimersByTimeAsync(0);
		await page.refresh('sync');
		expect(page.state.snapshot).toBe(readOnly);
		expect(page.state.message).toBe('Finance index update denied. You can still view the catalog.');
		expect(page.state.receipt).toBeUndefined();
		expect(page.onDenied).not.toHaveBeenCalled();
		await page.refresh('sync');
		expect(page.submit).toHaveBeenCalledTimes(1);
		expect(page.getOfficeCatalog).toHaveBeenCalledTimes(2);
	});

	it.each([
		[401, 0], [404, 0], [403, 403], [200, 401], [200, 403], [200, 404]
	] as const)('clears a Finance result on denied access (write %i, read %i)', async (write, read) => {
		const page = mount();
		page.getOfficeCatalog.mockResolvedValueOnce(overview(2));
		if (read) page.getOfficeCatalog.mockRejectedValueOnce(new ThereRequestError(read, 'no access'));
		if (write === 200) page.submit.mockResolvedValue({ status: 'applied' });
		else page.submit.mockRejectedValue(new ThereRequestError(write, 'no access'));
		page.start();
		await vi.advanceTimersByTimeAsync(0);
		await page.refresh('sync');
		expect(page.getOfficeCatalog).toHaveBeenCalledTimes(read ? 2 : 1);
		expect(page.onDenied).toHaveBeenCalledTimes(1);
		expect(page.state.snapshot).toBeNull();
		expect(page.state.catalogOutcome).toBe(false);
		expect(page.state.receipt).toBeUndefined();
		expect(page.state.message).toBe('');
		expect(page.submit).toHaveBeenCalledTimes(1);
	});

	it.each([
		['duplicate', 3, 'This request was already processed. No further update was made.'],
		['unchanged', 2, 'The request completed without creating a new index generation.'],
		['failed', 2, 'Catalog update failed. Retry with a new request.'],
		['unconfirmed', 3, 'Update unconfirmed. Check the index before retrying.']
	] as const)('pins a Finance %s result to the first authorized readback', async (outcome, generation, label) => {
		const page = mount();
		const next = overview(generation);
		if (outcome === 'failed') Object.assign(next.index, { failures: 1, status: 'failed' });
		page.getOfficeCatalog.mockResolvedValueOnce(overview(2))
			.mockResolvedValueOnce(next).mockResolvedValueOnce(overview(generation + 1));
		if (outcome === 'failed') page.submit.mockRejectedValue(new ThereRequestError(422, 'catalog_update_failed'));
		else if (outcome === 'unconfirmed') page.submit.mockRejectedValue(new Error('timeout'));
		else page.submit.mockResolvedValue({ status: outcome });
		page.start();
		await vi.advanceTimersByTimeAsync(0);
		await page.refresh('sync');
		expect(page.state.message).toBe(label);
		expect(page.state.receipt).toBe(outcome === 'failed' || outcome === 'unconfirmed' ? undefined : outcome);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(page.state.message).toBe('');
		expect(page.state.receipt).toBeUndefined();
		expect(page.submit).toHaveBeenCalledTimes(1);
	});

	it.each(['missing inventory', 'unexpected generation', 'changed session'])(
		'never revives a pending Finance receipt after %s',
		async (reason) => {
			const page = mount();
			const recovery = overview(reason === 'unexpected generation' ? 4 : 3);
			if (reason === 'missing inventory') delete recovery.access;
			page.getOfficeCatalog.mockResolvedValueOnce(overview(2))
				.mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce(recovery)
				.mockResolvedValue(overview(3));
			page.submit.mockResolvedValue({ status: 'applied' });
			page.start();
			await vi.advanceTimersByTimeAsync(0);
			await page.refresh('sync');
			if (reason === 'changed session') {
				page.localStorage.token = 'other-session';
				page.browser.dispatchEvent(new Event('focus'));
				expect(page.onDenied).toHaveBeenCalledTimes(1);
				expect(page.state.snapshot).toBeNull();
			} else {
				await vi.advanceTimersByTimeAsync(120_000);
				expect(page.state.snapshot?.index.generation).toBe(3);
			}
			expect(page.state.receipt).toBeUndefined();
			expect(page.state.message).toBe('');
			expect(page.state.catalogOutcome).toBe(false);
			expect(page.submit).toHaveBeenCalledTimes(1);
		}
	);

	it.each([
		['applied', 3, 'Previous historical index restored.'],
		['conflict', 3, 'Historical index changed. Check the latest generation before retrying.'],
		['failed', 2, 'Historical index update failed. Retry with a new request.'],
		['denied', 2, 'Historical index access changed. Review your permissions.'],
		['unconfirmed', 3, 'Historical index update unconfirmed. Check the index before retrying.']
	] as const)('restores only the Share rollback notice after a missed readback (%s)', async (outcome, generation, label) => {
		const page = mount();
		const current = reviewed(2);
		const next = reviewed(generation);
		if (outcome === 'failed') Object.assign(next.reviewed_systems![0].index!, {
			failures: 0, paused: true, last_update: { at: updated, outcome: 'failed' }
		});
		next.permissions = { sync: false, rollback: false };
		next.access = { ...next.access!, ...next.permissions };
		next.reviewed_systems![0].permissions = { sync: false, rollback: false };
		page.getOfficeCatalog.mockResolvedValueOnce(current)
			.mockRejectedValueOnce(new ThereRequestError(503, 'unavailable')).mockResolvedValue(next);
		if (outcome === 'applied') page.submit.mockResolvedValue({ status: 'applied' });
		else if (outcome === 'conflict') page.submit.mockRejectedValue(new ThereRequestError(409, 'conflict'));
		else if (outcome === 'denied') page.submit.mockRejectedValue(new ThereRequestError(403, 'denied'));
		else if (outcome === 'failed') page.submit.mockRejectedValue(new ThereRequestError(422, 'catalog_update_failed'));
		else page.submit.mockRejectedValue(new Error('timeout'));
		page.start();
		await vi.advanceTimersByTimeAsync(0);
		page.select();
		await page.refresh('rollback', current.reviewed_systems![0]);
		expect(page.state.failed).toBe(true);
		expect(page.state.snapshot).toBeNull();
		expect(page.state.receipt).toBeUndefined();
		expect(page.state.message).toBe('');
		await vi.advanceTimersByTimeAsync(60_000);
		expect(page.state.snapshot).toBe(next);
		expect(page.state.portfolioNotice).toMatchObject({ system: 'share', outcome, generation, label });
		expect(page.state.catalogOutcome).toBe(true);
		expect(page.state.portfolioConfirm).toBeUndefined();
		await page.refresh();
		expect(page.state.portfolioNotice).toBeUndefined();
		expect(page.submit).toHaveBeenCalledTimes(1);
		expect(page.submit).toHaveBeenCalledWith('rollback', 2, expect.any(AbortSignal), 'share');
	});

	it.each(['read revoked', 'different system', 'missing index', 'later generation', 'hidden'])(
		'discards a historical notice permanently after %s',
		async (condition) => {
			const page = mount();
			const current = reviewed(2);
			const next = reviewed(condition === 'later generation' ? 4 : 3);
			if (condition === 'read revoked') next.access!.portfolio = false;
			if (condition === 'different system') next.reviewed_systems![0].system = 'order';
			if (condition === 'missing index') delete next.reviewed_systems![0].index;
			page.getOfficeCatalog.mockResolvedValueOnce(current)
				.mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce(next)
				.mockResolvedValue(reviewed(3));
			page.submit.mockResolvedValue({ status: 'applied' });
			page.start();
			await vi.advanceTimersByTimeAsync(0);
			await page.refresh('sync', current.reviewed_systems![0]);
			if (condition === 'hidden') {
				page.document.hidden = true;
				page.document.dispatchEvent(new Event('visibilitychange'));
				expect(page.state.portfolioNotice).toBeUndefined();
				page.document.hidden = false;
				page.document.dispatchEvent(new Event('visibilitychange'));
			}
			await vi.advanceTimersByTimeAsync(120_000);
			expect(page.state.snapshot?.reviewed_systems?.[0].system).toBe('share');
			expect(page.state.portfolioNotice).toBeUndefined();
			expect(page.state.catalogOutcome).toBe(false);
			expect(page.state.message).toBe('');
			expect(page.state.receipt).toBeUndefined();
			expect(page.submit).toHaveBeenCalledTimes(1);
		}
	);

	it.each(['duplicate', 'unchanged'])('expires a %s notice when the observed index advances', async (status) => {
		const page = mount();
		const current = reviewed(2);
		page.getOfficeCatalog.mockResolvedValueOnce(current).mockResolvedValueOnce(reviewed(2))
			.mockResolvedValue(reviewed(3));
		page.submit.mockResolvedValue({ status });
		page.start();
		await vi.advanceTimersByTimeAsync(0);
		await page.refresh('sync', current.reviewed_systems![0]);
		expect(page.state.portfolioNotice).toMatchObject({ system: 'share', generation: 2, outcome: status });
		await vi.advanceTimersByTimeAsync(60_000);
		expect(page.state.portfolioNotice).toBeUndefined();
		expect(page.submit).toHaveBeenCalledTimes(1);
	});

	it('revalidates a confirmation after the poll and blocks double reads and actions while it is pending', async () => {
		const page = mount();
		const next = deferred<OfficeCatalog>();
		page.getOfficeCatalog.mockResolvedValueOnce(overview(2)).mockReturnValueOnce(next.promise);
		page.start();
		await vi.advanceTimersByTimeAsync(0);
		page.confirm();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(page.state.confirming).toBe(true);
		expect(page.state.snapshot?.index.generation).toBe(2);
		await page.refresh();
		await page.refresh('rollback');
		await vi.advanceTimersByTimeAsync(60_000);
		expect(page.getOfficeCatalog).toHaveBeenCalledTimes(2);
		expect(page.submit).not.toHaveBeenCalled();
		next.resolve(overview(3));
		await vi.advanceTimersByTimeAsync(0);
		expect(page.state.confirming).toBe(false);
		expect(page.state.snapshot?.index.generation).toBe(3);
	});

	it('keeps an unchanged historical preview but cancels it if its scope loses rollback access', async () => {
		const page = mount();
		const current = reviewed(2);
		const unchanged = reviewed(2);
		page.getOfficeCatalog.mockResolvedValueOnce(current).mockResolvedValueOnce(unchanged)
			.mockResolvedValueOnce(reviewed(2, false));
		page.start();
		await vi.advanceTimersByTimeAsync(0);
		page.select();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(page.state.portfolioConfirm).toBe(unchanged.reviewed_systems?.[0]);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(page.state.portfolioConfirm).toBeUndefined();
	});

	it('discards a late response after leaving the tab or changing sessions', async () => {
		const page = mount();
		const hidden = deferred<OfficeCatalog>();
		const changed = deferred<OfficeCatalog>();
		page.getOfficeCatalog.mockReturnValueOnce(hidden.promise).mockReturnValueOnce(changed.promise);
		page.start();
		page.document.hidden = true;
		page.document.dispatchEvent(new Event('visibilitychange'));
		hidden.resolve(overview(2));
		await vi.advanceTimersByTimeAsync(0);
		expect(page.state.snapshot).toBeNull();
		page.document.hidden = false;
		page.document.dispatchEvent(new Event('visibilitychange'));
		page.localStorage.token = 'another-isolated-session';
		changed.resolve(overview(3));
		await vi.advanceTimersByTimeAsync(0);
		expect(page.state.snapshot).toBeNull();
		expect(page.onDenied).toHaveBeenCalledTimes(1);
	});

	it('drops an operations lease on blur, refuses the pending renewal, and still refreshes the main catalog', async () => {
		const page = mount();
		const pending = deferred<OfficeCatalog>();
		const ops = sampleStatus();
		page.getOfficeCatalog.mockResolvedValueOnce({ ...overview(2), operations: ops })
			.mockReturnValueOnce(pending.promise);
		page.start();
		await vi.advanceTimersByTimeAsync(0);
		expect(page.state.operations).toBe(ops);
		await vi.advanceTimersByTimeAsync(60_000);
		page.browser.dispatchEvent(new Event('blur'));
		pending.resolve({ ...overview(3), operations: ops });
		await vi.advanceTimersByTimeAsync(0);
		expect(page.state.operations).toBeUndefined();
		expect(page.state.snapshot?.index.generation).toBe(3);
	});

	it('drops a live sample on blur and reads once on focus without restoring the previous value', async () => {
		const page = mount();
		const next = deferred<OfficeCatalog>();
		const first = sampleStatus();
		const fresh = sampleStatus(updated + 1);
		page.getOfficeCatalog.mockResolvedValueOnce({ ...overview(2), operations: first })
			.mockReturnValueOnce(next.promise);
		page.start();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(page.state.operations).toBe(first);
		page.confirm();
		page.browser.dispatchEvent(new Event('blur'));
		expect(page.state.operations).toBeUndefined();
		expect(page.state.confirming).toBe(false);
		page.browser.dispatchEvent(new Event('focus'));
		page.browser.dispatchEvent(new Event('focus'));
		expect(page.getOfficeCatalog).toHaveBeenCalledTimes(2);
		expect(page.state.operations).toBeUndefined();
		await vi.advanceTimersByTimeAsync(500);
		next.resolve({ ...overview(2), operations: fresh });
		await vi.advanceTimersByTimeAsync(0);
		expect(page.state.operations).toBe(fresh);
		expect(page.state.confirming).toBe(false);
		await vi.advanceTimersByTimeAsync(1_500);
		expect(page.state.operations).toBeUndefined();
		page.browser.dispatchEvent(new Event('focus'));
		expect(page.getOfficeCatalog).toHaveBeenCalledTimes(2);
		expect(page.submit).not.toHaveBeenCalled();
	});

	it.each(['intact', 'removed', 'expired', 'denied', 'unavailable'])(
		'coalesces focus during a delayed catalog read and respects a %s response',
		async (result) => {
			const page = mount();
			const pending = deferred<OfficeCatalog>();
			const fresh = sampleStatus(updated + 1);
			page.getOfficeCatalog.mockReturnValueOnce(pending.promise)
				.mockResolvedValueOnce({ ...overview(3), operations: fresh });
			page.start();
			page.browser.dispatchEvent(new Event('blur'));
			page.browser.dispatchEvent(new Event('focus'));
			page.browser.dispatchEvent(new Event('focus'));
			expect(page.getOfficeCatalog).toHaveBeenCalledTimes(1);
			if (result === 'expired') await vi.advanceTimersByTimeAsync(2_001);
			if (result === 'denied' || result === 'unavailable') {
				pending.reject(new ThereRequestError(result === 'denied' ? 403 : 503, 'unavailable'));
			} else {
				pending.resolve(result === 'removed' ? overview(2) : { ...overview(2), operations: sampleStatus() });
			}
			await vi.advanceTimersByTimeAsync(0);
			page.browser.dispatchEvent(new Event('focus'));
			expect(page.getOfficeCatalog).toHaveBeenCalledTimes(result === 'intact' ? 2 : 1);
			expect(page.state.operations).toBe(result === 'intact' ? fresh : undefined);
			expect(page.onDenied).toHaveBeenCalledTimes(result === 'denied' ? 1 : 0);
			expect(page.submit).not.toHaveBeenCalled();
		}
	);

	it.each(['hidden', 'unmounted', 'changed login', 'expired', 'no grant'])(
		'does not request an operations renewal when %s',
		async (reason) => {
			const page = mount();
			page.getOfficeCatalog.mockResolvedValueOnce(
				reason === 'no grant' ? overview(2) : { ...overview(2), operations: sampleStatus() }
			);
			page.start();
			await vi.advanceTimersByTimeAsync(0);
			page.browser.dispatchEvent(new Event('blur'));
			if (reason === 'expired') await vi.advanceTimersByTimeAsync(2_001);
			if (reason === 'changed login') page.localStorage.token = 'different-login';
			if (reason === 'hidden') {
				page.document.hidden = true;
				page.document.dispatchEvent(new Event('visibilitychange'));
			}
			if (reason === 'unmounted') cleanup();
			page.browser.dispatchEvent(new Event('focus'));
			expect(page.state.operations).toBeUndefined();
			expect(page.getOfficeCatalog).toHaveBeenCalledTimes(1);
			expect(page.onDenied).toHaveBeenCalledTimes(reason === 'changed login' ? 1 : 0);
		}
	);

	it.each(['sync', 'rollback'] as const)('does not replay %s on focus during readback', async (action) => {
		const page = mount();
		const pending = deferred<OfficeCatalog>();
		page.getOfficeCatalog.mockResolvedValueOnce(overview(2)).mockReturnValueOnce(pending.promise)
			.mockResolvedValueOnce(overview(3));
		page.submit.mockResolvedValue({ status: 'applied' });
		page.start();
		await vi.advanceTimersByTimeAsync(0);
		if (action === 'rollback') page.confirm();
		const completion = page.refresh(action);
		await vi.advanceTimersByTimeAsync(0);
		expect(page.getOfficeCatalog).toHaveBeenCalledTimes(2);
		page.browser.dispatchEvent(new Event('blur'));
		page.browser.dispatchEvent(new Event('focus'));
		pending.resolve({ ...overview(3), operations: sampleStatus() });
		await completion;
		await vi.advanceTimersByTimeAsync(0);
		expect(page.getOfficeCatalog).toHaveBeenCalledTimes(3);
		expect(page.submit).toHaveBeenCalledTimes(1);
		expect(page.state.operations).toBeUndefined();
		expect(page.state.receipt).toBe('applied');
		expect(page.state.confirming).toBe(false);
	});
});
