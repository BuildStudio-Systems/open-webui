<script lang="ts">
	import { onMount } from 'svelte';
	import i18n from '$lib/i18n';
	import {
		financeRollbackPreview,
		getOfficeCatalog,
		hasOfficeReviewSource,
		officeAccessState,
		officeDeploymentState,
		officeOperationsRemaining,
		officeReviewDate,
		portfolioRollbackPreview,
		ThereRequestError,
		type OfficeCatalog,
		type OfficeOperations,
		type OfficePortfolioSystem,
		type OfficeReviewedSystem,
		type OfficeUpdateReceipt
	} from '$lib/apis/there';
	import ArrowPath from '$lib/components/icons/ArrowPath.svelte';
	import ClockRotateRight from '$lib/components/icons/ClockRotateRight.svelte';

	export let onDenied: () => void;
	export let submit: (
		action: 'sync' | 'rollback',
		generation: number,
		signal: AbortSignal,
		system?: OfficePortfolioSystem
	) => Promise<OfficeUpdateReceipt>;

	const languages = [['zh', 'Chinese'], ['en', 'English'], ['ja', 'Japanese']] as const;
	const sourceLabels: Record<OfficeCatalog['source_deployment_status'], string> = {
		source_version_confirmed: 'Deployed version verified',
		unverified: 'Deployment unverified',
		expired_attestation: 'Verification expired',
		invalid_attestation: 'Invalid verification',
		source_mismatch: 'Deployment mismatch',
		unavailable: 'Verification unavailable'
	};
	const accessLabels = [
		['inventory', 'View the business catalog'],
		['portfolio', 'View historical sources for four systems'],
		['sync', 'Manual index sync'],
		['rollback', 'Restore the previous index generation'],
		['business_data', 'Read business data'],
		['execute', 'Run business actions']
	] as const;
	const accessStates = {
		allowed: 'Access granted',
		denied: 'Not available',
		unknown: 'Access unverified'
	};
	const operationFields = [
		['source_status', 'Source intake'],
		['asset_binding', 'Asset binding'],
		['local_restore', 'Local restore check'],
		['independent_restore', 'Independent recovery'],
		['audit_status', 'Audit log']
	] as const;
	const operationStates: Record<OfficeOperations[(typeof operationFields)[number][0]], string> = {
		recent_snapshot: 'Recent snapshot',
		stale: 'Outdated snapshot',
		missing: 'Missing observations',
		unverified: 'Unverified',
		confirmed: 'Confirmed',
		consistent: 'Consistent',
		normal: 'Normal',
		warning: 'Approaching capacity',
		full: 'At capacity'
	};
	const publicationWarning =
		'Index publication could not be verified. Reconcile the operation records before resuming updates.';
	const indexLabels: Record<OfficeCatalog['index']['status'], string> = {
		ready: 'Index ready',
		stale: 'Index out of date',
		failed: 'Index update failed',
		empty: 'No index',
		source_unavailable: 'Source unavailable. Showing the last verified catalog only.',
		damaged:
			'Index data is missing or damaged. Affected pages cannot be located. Check the source. Missing entries can be synced again. Damaged entries require a controlled restore.'
	};
	const reviewLabels = {
		published_source: 'Historical release',
		pending_review: 'Pending review',
		unverified: 'Source unverified'
	};
	const updateLabels = {
		synced: 'Index synced',
		restored: 'Index restored',
		failed: 'Index update failed'
	};
	const automationLabels = {
		off: 'Automatic sync off',
		paused: 'Automatic sync paused',
		scheduled: 'Automatic sync scheduled',
		retry: 'Automatic sync retry scheduled'
	};
	const systems = { share: 'Share', order: 'Order', slot: 'Slot', web: 'Web' };
	const portfolioMessages = {
		sync: 'Historical index synced.',
		rollback: 'Previous historical index restored.',
		unchanged: 'Historical index unchanged.',
		duplicate: 'Historical index request already processed.',
		conflict: 'Historical index changed. Check the latest generation before retrying.',
		failed: 'Historical index update failed. Retry with a new request.',
		unconfirmed: 'Historical index update unconfirmed. Check the index before retrying.',
		denied: 'Historical index access changed. Review your permissions.'
	};
	const financeMessages = {
		sync: 'Index synced',
		rollback: 'Index restored',
		unchanged: 'The request completed without creating a new index generation.',
		duplicate: 'This request was already processed. No further update was made.',
		conflict: 'The index changed. Review the latest version before retrying.',
		failed: 'Catalog update failed. Retry with a new request.',
		unconfirmed: 'Update unconfirmed. Check the index before retrying.',
		denied: 'Finance index update denied. You can still view the catalog.'
	};
	type IndexOutcome =
		| OfficeUpdateReceipt['status']
		| 'conflict'
		| 'failed'
		| 'unconfirmed'
		| 'denied';
	type IndexNotice = {
		system: OfficePortfolioSystem | undefined;
		outcome: IndexOutcome;
		label: string;
		generation: number;
		action: 'sync' | 'rollback';
		unread: boolean;
		allowNext?: boolean;
	};
	let pendingNotice: IndexNotice | undefined;
	let portfolioNotice: IndexNotice | undefined;
	let portfolioConfirm: OfficeReviewedSystem | undefined;
	let expanded: Partial<Record<OfficePortfolioSystem, boolean>> = {};
	const reviewTopics = {
		review_workflow: 'Review workflow',
		possible_initialization: 'Possible data initialization',
		provider_review: 'External services',
		individual_scope: 'Personal data scope',
		separate_identity: 'Separate identity checks',
		aggregation: 'Cross-company aggregation'
	} as const;
	const channels = { web: 'Web', api: 'API', protocol: 'Protocols', action: 'Actions' };
	const button =
		'inline-flex items-center justify-center gap-2 rounded-xl border border-gray-200 px-3 py-2 text-sm hover:bg-gray-50 disabled:opacity-40 dark:border-gray-700 dark:hover:bg-gray-800';
	const secondary = 'text-xs text-gray-500 dark:text-gray-400';
	let snapshot: OfficeCatalog | null = null;
	let sessionToken: string;
	let busy = false;
	let confirming = false;
	let showHistory = false;
	let showAllTests = false;
	let message = '';
	let receipt: OfficeUpdateReceipt['status'] | undefined;
	let catalogOutcome = false;
	let pendingPortfolio = false;
	let failed = false;
	let operation: AbortController | undefined;
	let verificationTimer: number | undefined;
	let operations: OfficeOperations | undefined;
	let operationsTimer: number | undefined;
	let operationsDuration = 0;
	let blurred = false;
	let focusEpoch = 0;
	let deployment: OfficeCatalog['source_deployment_status'] = 'unverified';
	let secondsLeft = 0;

	$: number = new Intl.NumberFormat($i18n.language);
	$: date = new Intl.DateTimeFormat($i18n.language, {
		dateStyle: 'medium',
		timeStyle: 'short'
	});

	let displayTimer: number | undefined;
	// This deadline also covers polls, manual writes and their readback.
	// Clearing the UI before a write must not cancel the login deadline.
	let display: { start: number; wall: number; duration: number } | undefined;
	let closed = false;

	function releaseDisplay() {
		window.clearTimeout(displayTimer);
		display = undefined;
	}

	function expire() {
		if (closed) return;
		closed = true;
		releaseDisplay();
		clear();
		onDenied();
	}

	// Short deployment and operations evidence shares the read's start,
	// not its longer session lifetime. A suspended tab may pause performance.now().
	function displayElapsed() {
		if (!display) return Infinity;
		const elapsed = performance.now() - display.start;
		const wall = Date.now() - display.wall;
		return elapsed >= 0 && wall >= 0 ? Math.max(elapsed, wall) : Infinity;
	}

	function hasTime() {
		if (closed) return false;
		if (sessionToken !== localStorage.token) {
			expire();
			return false;
		}
		if (!display || displayElapsed() < display.duration) return true;
		expire();
		return false;
	}

	function bindDisplay(start: number, wall: number, duration: number) {
		releaseDisplay();
		const lease = { start, wall, duration };
		display = lease;
		if (!hasTime()) return false;
		const left = duration - displayElapsed();
		if (!(left >= 1)) {
			expire();
			return false;
		}
		displayTimer = window.setTimeout(() => {
			if (display === lease) expire();
		}, Math.floor(left));
		return true;
	}

	function suspend() {
		releaseDisplay();
		clear();
	}

	function clearConfirmation() {
		confirming = false;
		portfolioConfirm = undefined;
	}

	function clearOperations() {
		window.clearTimeout(operationsTimer);
		operationsDuration = 0;
		operations = undefined;
	}

	function loseFocus() {
		blurred = true;
		focusEpoch++;
		clearConfirmation();
		// Retain only the deadline, never a status value, until focus returns.
		operations = undefined;
	}

	function resumeOperations() {
		if (busy || blurred || document.hidden || !document.hasFocus() || operations || !operationsDuration)
			return;
		const valid = displayElapsed() < operationsDuration;
		clearOperations();
		// Read back the catalog once. Never replay a write or its confirmation.
		if (valid) void refresh(undefined, undefined, true);
	}

	function hideNotice() {
		portfolioNotice = undefined;
		message = '';
		receipt = undefined;
	}

	function clear() {
		operation?.abort();
		clearConfirmation();
		clearOperations();
		window.clearTimeout(verificationTimer);
		deployment = 'unverified';
		secondsLeft = 0;
		snapshot = null;
		showAllTests = false;
		pendingPortfolio = false;
		pendingNotice = undefined;
		hideNotice();
		busy = false;
		catalogOutcome = false;
	}

	function isCurrent(signal: AbortSignal) {
		return !signal.aborted && hasTime();
	}

	const denied = (error: unknown) =>
		error instanceof ThereRequestError && [401, 403, 404].includes(error.status);

	function updateVerification(next: OfficeCatalog) {
		if (snapshot !== next || !hasTime()) return;
		window.clearTimeout(verificationTimer);
		const evidence = officeDeploymentState(next, 0, displayElapsed());
		deployment = evidence.status;
		secondsLeft = Math.ceil(evidence.remaining / 1000);
		if (evidence.remaining > 0) {
			verificationTimer = window.setTimeout(
				() => updateVerification(next),
				evidence.remaining % 1000 || 1000
			);
		}
	}

	function keepConfirmation(next: OfficeCatalog) {
		if (confirming && snapshot) {
			const before = financeRollbackPreview(snapshot);
			const after = financeRollbackPreview(next);
			confirming =
				!!before && !!after && snapshot.index.updated_at === next.index.updated_at &&
				JSON.stringify(before) === JSON.stringify(after);
		}
		if (portfolioConfirm) {
			const previous = portfolioConfirm;
			const current = next.access?.portfolio
				? next.reviewed_systems?.find((row) => row.system === previous.system)
				: undefined;
			const before = portfolioRollbackPreview(previous);
			const after = current && portfolioRollbackPreview(current);
			portfolioConfirm =
				before && current && after && current.release === previous.release &&
				current.observed_date === previous.observed_date &&
				current.index?.updated_at === previous.index?.updated_at &&
				current.index?.history?.[1]?.updated_at === previous.index?.history?.[1]?.updated_at &&
				JSON.stringify(before) === JSON.stringify(after)
					? current
					: undefined;
		}
	}

	function matchesNotice(notice: IndexNotice, index: OfficeCatalog['index']) {
		if (index.publication_unverified || index.status === 'damaged') return false;
		if (index.generation !== notice.generation &&
			!(notice.allowNext && index.generation === notice.generation + 1)) return false;

		// A failed update, a rejected rollback and a no-change sync can all
		// leave the generation fixed. The latest operation is not a personal
		// receipt. Use it only to withhold contradictory notices.
		const last = index.last_update?.outcome;
		const failed = index.status === 'failed' || (index.failures ?? 0) > 0 || last === 'failed';
		if (notice.outcome === 'failed') return failed;
		if (notice.outcome !== 'applied' && notice.outcome !== 'unchanged') return true;
		const rollback = notice.action === 'rollback';
		return !failed && (index.paused === undefined || index.paused === rollback) &&
			(!last || last === (rollback ? 'restored' : 'synced'));
	}

	function recheckNotice(next: OfficeCatalog) {
		hideNotice();
		const notice = pendingNotice;
		if (!notice) return;
		const row = notice.system
			? next.access?.portfolio && next.reviewed_systems?.find((item) => item.system === notice.system)
			: next;
		// The write grant can expire independently of permission to read the result.
		if (!next.access?.inventory || !row || !row.permissions || !row.index || !matchesNotice(notice, row.index)) {
			pendingNotice = undefined;
			catalogOutcome = false;
			return;
		}
		// Pin an ambiguous result to the first authorized readback without inferring success.
		pendingNotice = { ...notice, generation: row.index.generation, allowNext: false, unread: false };
		if (notice.system) {
			portfolioNotice = pendingNotice;
		} else {
			message = notice.label;
			const outcome = notice.outcome;
			if (outcome === 'applied' || outcome === 'duplicate' || outcome === 'unchanged') {
				receipt = outcome;
			}
		}
	}

	async function refresh(action?: 'sync' | 'rollback', target?: OfficeReviewedSystem, polling = false) {
		if (busy || document.hidden || !hasTime()) return;
		const system = target?.system;
		const prior = system
			? snapshot?.reviewed_systems?.find((row) => row.system === system)
			: snapshot;
		if (system && (!snapshot?.access?.portfolio || prior !== target)) return;
		if (action && (failed || !prior?.permissions?.[action])) return;
		if (action === 'sync' && (confirming || portfolioConfirm)) return;
		if (
			action === 'rollback' &&
			((target
				? portfolioConfirm !== target || !portfolioRollbackPreview(target)
				: !confirming || !snapshot || !financeRollbackPreview(snapshot)) ||
				prior?.index?.previous_generation == null ||
				prior.index.status === 'source_unavailable')
		)
			return;
		if (system) expanded = { ...expanded, [system]: true };
		// Refresh after a missed first readback retries only the GET. The
		// original display deadline and hidden result still apply.
		if (!polling && !(failed && !action && pendingNotice?.unread)) clear();
		operation = new AbortController();
		const signal = operation.signal;
		if (!isCurrent(signal)) return;
		busy = true;
		pendingPortfolio = !!target;
		if (!polling) failed = false;
		try {
			if (action && prior?.index) {
				catalogOutcome = true;
				const generation = prior.index.generation;
				let outcome: IndexOutcome;
				try {
					const { status } = await submit(action, generation, signal, system);
					if (!isCurrent(signal)) return;
					outcome = status;
				} catch (error) {
					if (!isCurrent(signal)) return;
					// A forbidden write alone does not prove that catalog read access was revoked.
					if (
						error instanceof ThereRequestError &&
						(error.status === 401 || (!system && error.status === 404))
					)
						throw error;
					if (denied(error)) outcome = 'denied';
					else if (error instanceof ThereRequestError && error.catalogUpdateFailed) outcome = 'failed';
					else if (error instanceof ThereRequestError && error.status === 409) outcome = 'conflict';
					else outcome = 'unconfirmed';
				}
				const labels = system ? portfolioMessages : financeMessages;
				pendingNotice = {
					system, action, outcome, unread: true,
					label: labels[outcome === 'applied' ? action : outcome],
					generation: outcome === 'applied' ? generation + 1 : generation,
					allowNext: outcome === 'duplicate' || outcome === 'unconfirmed' || outcome === 'conflict'
				};
			}
			const wall = Date.now();
			const requestedAt = performance.now();
			const focus = !blurred && document.hasFocus() ? focusEpoch : -1;
			const next = await getOfficeCatalog(sessionToken, signal);
			if (isCurrent(signal) && bindDisplay(requestedAt, wall, next.session_valid_for_ms)) {
				const status = next.operations;
				// The main catalog and its verification timer can outlive this short lease.
				delete next.operations;
				clearOperations();
				if (polling) keepConfirmation(next);
				recheckNotice(next);
				snapshot = next;
				failed = false;
				updateVerification(next);
				if (status && next.access?.inventory && !document.hidden && isCurrent(signal)) {
					const remaining = officeOperationsRemaining(status, 0, displayElapsed());
					if (remaining > 0) {
						operationsDuration = status.valid_for_ms;
						if (!blurred && focus === focusEpoch && document.hasFocus()) operations = status;
						operationsTimer = window.setTimeout(clearOperations, remaining);
					}
				}
			}
		} catch (error) {
			if (!isCurrent(signal)) return;
			if (denied(error)) {
				expire();
			} else {
				clearOperations();
				window.clearTimeout(verificationTimer);
				deployment = 'unverified';
				secondsLeft = 0;
				// A later outage is not a retry of an already displayed operation.
				if (!pendingNotice?.unread) {
					pendingNotice = undefined;
					catalogOutcome = false;
				}
				hideNotice();
				snapshot = null;
				clearConfirmation();
				failed = true;
			}
		} finally {
			if (!signal.aborted) {
				busy = false;
				pendingPortfolio = false;
				resumeOperations();
			}
		}
	}

	onMount(() => {
		sessionToken = localStorage.token;
		const visibility = () => (document.hidden ? suspend() : void refresh());
		const restore = (event: PageTransitionEvent) => {
			if (event.persisted && !snapshot) void refresh();
		};
		const checkSession = () => {
			if (!hasTime()) return;
			if (operationsDuration && displayElapsed() >= operationsDuration) clearOperations();
			if (snapshot && deployment === 'source_version_confirmed') updateVerification(snapshot);
		};
		const regainFocus = () => {
			blurred = false;
			checkSession();
			resumeOperations();
		};
		const tokenChanged = (event: StorageEvent) => {
			if (!event.key || event.key === 'token') expire();
		};
		document.addEventListener('visibilitychange', visibility);
		window.addEventListener('pagehide', suspend);
		window.addEventListener('pageshow', restore);
		window.addEventListener('focus', regainFocus);
		// Same-tab account changes do not dispatch storage events.
		const sessionCheck = window.setInterval(checkSession, 1000);
		window.addEventListener('blur', loseFocus);
		window.addEventListener('storage', tokenChanged);
		const interval = window.setInterval(() => {
			void refresh(undefined, undefined, true);
		}, 60_000);
		void refresh();
		return () => {
			closed = true;
			suspend();
			document.removeEventListener('visibilitychange', visibility);
			window.removeEventListener('pagehide', suspend);
			window.removeEventListener('pageshow', restore);
			window.removeEventListener('focus', regainFocus);
			window.clearInterval(sessionCheck);
			window.removeEventListener('blur', loseFocus);
			window.removeEventListener('storage', tokenChanged);
			window.clearInterval(interval);
		};
	});
</script>

{#snippet syncChanges(item: OfficeCatalog['index'], system: string)}
	{#if item.last_update}
		{@const receipt = item.last_update}
		<p class="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-xs" data-office-update={system}>
			<span class={secondary}>{$i18n.t('Last index operation')}</span>
			<span class="font-medium">{$i18n.t(updateLabels[receipt.outcome])}</span>
			<time class={secondary} datetime={new Date(receipt.at * 1000).toISOString()}>
				{date.format(receipt.at * 1000)}
			</time>
		</p>
	{/if}
	{#if item.source_delta && item.status !== 'ready'}
		{@const changes = item.source_delta}
		<div class="space-y-1 break-words" data-office-source-delta={system}>
			<p class={secondary}>{$i18n.t('Changes on next sync')}</p>
			{#if changes.added || changes.changed || changes.removed}
				<p class="flex flex-wrap gap-x-4 tabular-nums">
					<span>{$i18n.t('Added')} {number.format(changes.added)}</span>
					<span>{$i18n.t('Changed')} {number.format(changes.changed)}</span>
					<span>{$i18n.t('Removed')} {number.format(changes.removed)}</span>
				</p>
			{:else}
				<p>{$i18n.t('Only the source version differs')}</p>
			{/if}
		</div>
	{/if}
{/snippet}

<section class="min-w-0 space-y-4 text-sm" aria-busy={busy}>
	<header class="flex flex-wrap items-center justify-between gap-2">
		<h2 class="text-lg font-semibold">{$i18n.t('Business catalog')}</h2>
		<button type="button" class={button} disabled={busy} on:click={() => refresh()}>
			<ArrowPath className={busy ? 'size-4 animate-spin' : 'size-4'} />
			{$i18n.t(busy ? '刷新中…' : 'Refresh')}
		</button>
	</header>
	{#if snapshot && message}<p role="status" data-office-receipt={receipt}>{$i18n.t(message)}</p>{/if}
	{#if pendingPortfolio}
		<p role="status" class={secondary}>
			{$i18n.t('Updating the historical index and checking access…')}
		</p>
	{/if}
	{#if failed}
		<p role="alert" class="text-red-600 dark:text-red-400">
			{$i18n.t(
				catalogOutcome
					? 'Could not reload the catalog. Use Refresh to check the result without resubmitting.'
					: 'Catalog unavailable. Refresh to try again.'
			)}
		</p>
	{/if}
	{#if snapshot}
		{@const source = snapshot.source_catalog}
		{@const metrics = [
			snapshot.holdout_validation, snapshot.validation, snapshot.transfer_validation,
			snapshot.context_validation, snapshot.regression_validation, snapshot.followup_validation, snapshot.workflow_validation,
			snapshot.role_validation, snapshot.retrieval
		].filter((item): item is NonNullable<typeof item> => item !== undefined)}
		{@const index = snapshot.index}
		{@const rollback = financeRollbackPreview(snapshot)}
		{@const confirmed = deployment === 'source_version_confirmed'}
		{#if index.status === 'source_unavailable' || index.status === 'damaged'}
			<p
				role={index.publication_unverified || index.status === 'damaged' ? 'alert' : 'status'}
				class="rounded-xl bg-amber-50 p-3 text-amber-800 dark:bg-amber-950/30 dark:text-amber-300"
			>
				{$i18n.t(index.publication_unverified ? publicationWarning : indexLabels[index.status])}
			</p>
		{/if}
		<section
			data-office-access
			class="min-w-0 space-y-3 break-words rounded-2xl border border-gray-200 p-4 sm:p-5 dark:border-gray-800"
		>
			<h3 class="text-base font-semibold">{$i18n.t('Source access and verification')}</h3>
			<div
				data-office-deployment={deployment}
				class="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-gray-50 px-3 py-2 dark:bg-gray-850"
			>
				<p class="min-w-0">
					<span class="font-medium">Finance · {$i18n.t('Production version')}</span>
					{#if confirmed}{source.version}{/if}
				</p>
				<p class="flex min-w-0 items-center gap-2 text-xs">
					<span class="size-2 shrink-0 rounded-full {confirmed ? 'bg-emerald-500' : 'bg-amber-500'}"
					></span>
					{$i18n.t(sourceLabels[deployment])}
				</p>
				{#if confirmed && snapshot.source_verified_at}
					<p class="{secondary} flex w-full flex-wrap justify-between gap-1">
						<span>
							{$i18n.t('Verified at')}
							<time
								data-office-verified
								datetime={new Date(snapshot.source_verified_at * 1000).toISOString()}
								>{date.format(snapshot.source_verified_at * 1000)}</time
							>
						</span>
						<span data-office-valid-for aria-live="off" class="tabular-nums">
							{$i18n.t('Verification expires in {{seconds}} s', { seconds: secondsLeft })}
						</span>
					</p>
				{/if}
			</div>
			<h4 class="font-medium">{$i18n.t('Your current catalog access')}</h4>
			<dl class="grid grid-cols-1 gap-x-6 gap-y-2 text-xs sm:grid-cols-2 sm:text-sm">
				{#each accessLabels as [right, label]}
					{@const state = officeAccessState(snapshot.access, right)}
					<div
						data-office-right={right}
						data-access-state={state}
						class="flex min-w-0 flex-wrap items-baseline justify-between gap-x-2 gap-y-1"
					>
						<dt class="min-w-0">{$i18n.t(label)}</dt>
						<dd
							class="ms-auto font-medium {state === 'allowed'
								? 'text-emerald-700 dark:text-emerald-400'
								: state === 'unknown'
									? 'text-amber-700 dark:text-amber-300'
									: 'text-gray-500 dark:text-gray-400'}"
						>
							{$i18n.t(accessStates[state])}
						</dd>
					</div>
				{/each}
			</dl>
			{#if snapshot.access?.portfolio && !snapshot.reviewed_systems?.length}
				<p class={secondary}>{$i18n.t('No historical source records are available.')}</p>
			{/if}
			<p class="{secondary} border-t border-gray-100 pt-3 dark:border-gray-800">
				{$i18n.t(
					'Historical sources do not confirm live deployments. This catalog grants no access to business data or actions.'
				)}
			</p>
		</section>
		{#if operations}
			<section
				data-office-operations
				class="min-w-0 space-y-3 break-words rounded-2xl border border-gray-200 p-4 sm:p-5 dark:border-gray-800"
			>
				<h3 class="text-base font-semibold">{$i18n.t('Systems and Monitor')}</h3>
				<p class={secondary}>{$i18n.t('Five sources. This snapshot does not show live status.')}</p>
				<dl class="grid grid-cols-1 gap-x-6 gap-y-2 text-xs sm:grid-cols-2 sm:text-sm">
					{#each operationFields as [field, label]}
						{@const state = operations[field]}
						<div
							data-operations-field={field}
							data-operations-state={state}
							class="flex min-w-0 flex-wrap items-baseline justify-between gap-x-2 gap-y-1"
						>
							<dt class="min-w-0">{$i18n.t(label)}</dt>
							<dd
								class="ms-auto min-w-0 font-medium {state === 'full'
									? 'text-red-700 dark:text-red-400'
									: ['warning', 'missing', 'stale'].includes(state)
										? 'text-amber-700 dark:text-amber-300'
										: state === 'unverified'
											? 'text-gray-500 dark:text-gray-400'
											: ''}"
							>
								{$i18n.t(operationStates[state])}
							</dd>
						</div>
					{/each}
				</dl>
				<div
					class="{secondary} flex flex-wrap gap-x-6 gap-y-1 border-t border-gray-100 pt-3 dark:border-gray-800"
				>
					<p class="min-w-0">
						{$i18n.t('Checked at')}
						<time
							data-operations-checked
							datetime={new Date(operations.checked_at * 1000).toISOString()}
						>
							{date.format(operations.checked_at * 1000)}
						</time>
					</p>
					{#if operations.oldest_observed_at !== null}
						<p class="min-w-0">
							{$i18n.t('Oldest observation')}
							<time
								data-operations-oldest
								datetime={new Date(operations.oldest_observed_at * 1000).toISOString()}
							>
								{date.format(operations.oldest_observed_at * 1000)}
							</time>
						</p>
					{/if}
				</div>
				<p class={secondary}>
					{$i18n.t('Local consistency does not confirm independent recovery.')}
				</p>
			</section>
		{/if}
		<article class="space-y-4 rounded-2xl border border-gray-200 p-4 sm:p-5 dark:border-gray-800">
			<h3 class="text-base font-semibold">
				Finance · {$i18n.t('Source release')}
				{source.version}
			</h3>
			<dl class="grid grid-cols-2 gap-4 sm:grid-cols-4">
				{#each [['Source records', source.total], ['Eligible for navigation', source.navigation_candidates], ['Non-navigation records on hold', source.held], ['Executable actions', source.executable]] as [label, count]}
					<div>
						<dt class={secondary}>{$i18n.t(String(label))}</dt>
						<dd class="text-xl font-semibold tabular-nums">{number.format(Number(count))}</dd>
					</div>
				{/each}
			</dl>
			<div
				class="flex flex-wrap gap-x-5 gap-y-2 border-t border-gray-100 pt-3 dark:border-gray-800"
			>
				{#each Object.entries(channels) as [channel, label]}
					<span
						>{$i18n.t(label)}
						<strong class="tabular-nums"
							>{number.format(source.by_channel[channel as keyof typeof channels])}</strong
						></span
					>
				{/each}
			</div>
			{#if source.reviewed_navigation !== undefined}
				<div class="min-w-0 space-y-2" data-office-policy>
					<div class="flex flex-wrap items-baseline justify-between gap-1 text-sm">
						<span id="office-policy-label">{$i18n.t('Pages covered by the local access policy')}</span>
						<strong class="tabular-nums">
							{number.format(source.reviewed_navigation)} / {number.format(source.navigation_candidates)}
						</strong>
					</div>
					<progress
						class="block h-2 w-full overflow-hidden rounded-full accent-blue-600"
						aria-labelledby="office-policy-label"
						value={source.reviewed_navigation}
						max={source.navigation_candidates}
					></progress>
					<p class={secondary}>
						{$i18n.t('Another {{remaining}} pages are on hold. Each lookup still needs live authorization.', {
							remaining: number.format(source.navigation_candidates - source.reviewed_navigation)
						})}
					</p>
				</div>
			{/if}
			<div class="min-w-0 space-y-2" data-office-coverage>
				<div class="flex flex-wrap items-baseline justify-between gap-1 text-sm">
					<span id="office-evidence-label">{$i18n.t('Reviewed page-to-API links')}</span>
					<strong class="tabular-nums">
						{number.format(source.reviewed_held_relations)} / {number.format(source.held)}
					</strong>
				</div>
				<progress
					class="block h-2 w-full overflow-hidden rounded-full accent-blue-600"
					aria-labelledby="office-evidence-label"
					value={source.reviewed_held_relations}
					max={source.held}
				></progress>
				<p class={secondary}>
					{$i18n.t('Records without a reviewed link', {
						remaining: number.format(source.held - source.reviewed_held_relations)
					})}
					{$i18n.t('Reviewing a link does not enable API access.')}
				</p>
			</div>
			{#if source.review_coverage}
				{@const coverage = source.review_coverage}
				<details class="min-w-0 border-t border-gray-100 pt-3 dark:border-gray-800" data-office-breakdown>
					<summary class="cursor-pointer text-sm font-medium">{$i18n.t('Review coverage by channel')}</summary>
					<dl class="mt-3 space-y-1">
						<div class="flex justify-between gap-3">
							<dt>{$i18n.t('Root pages with reviewed links')}</dt>
							<dd class="shrink-0 tabular-nums">{coverage.linked_roots} / {source.navigation_candidates}</dd>
						</div>
						<div class="flex justify-between gap-3">
							<dt class={secondary}>{$i18n.t('Also covered by local policy')}</dt>
							<dd class="tabular-nums">{coverage.linked_in_policy}</dd>
						</div>
						{#if source.reviewed_guides !== undefined && source.reviewed_navigation !== undefined}
							<div class="flex justify-between gap-3" data-office-guides>
								<dt>{$i18n.t('Pages with trilingual guidance')}</dt>
								<dd class="shrink-0 tabular-nums">
									{number.format(source.reviewed_guides)} / {number.format(source.reviewed_navigation)}
								</dd>
							</div>
						{/if}
					</dl>
					{#if source.reviewed_guides !== undefined && source.reviewed_navigation !== undefined}
						<p class="{secondary} mt-1">
							{#if source.reviewed_navigation > 0 && source.reviewed_guides === source.reviewed_navigation}
								{$i18n.t('Every page in the local policy has a guide. Viewing a guide requires separate permission.')}
							{:else}
								{$i18n.t('Guidance is missing for {{remaining}} policy pages. Viewing a guide requires separate permission.', {
									remaining: number.format(source.reviewed_navigation - source.reviewed_guides)
								})}
							{/if}
						</p>
						{#if source.page_only_guides}
							<p class="{secondary} mt-1" data-office-page-only>
								{$i18n.t('{{pages}} guides rely on page source alone. They grant no API access.', {
									pages: number.format(source.page_only_guides)
								})}
							</p>
						{/if}
					{/if}
					{#if source.navigation_review && source.reviewed_navigation !== undefined}
						{@const groups = source.navigation_review}
						<div class="mt-3 space-y-2" data-office-pending>
							<h4 class="flex justify-between gap-3 text-sm font-medium">
								<span>{$i18n.t('Pages outside local policy')}</span>
								<span class="tabular-nums" data-pending-total>
									{number.format(source.navigation_candidates - source.reviewed_navigation)}
								</span>
							</h4>
							<p class={secondary}>{$i18n.t('Each page is counted once by its main review topic. These pages remain unavailable for lookup.')}</p>
							<dl class="grid grid-cols-1 gap-x-4 gap-y-1 text-sm sm:grid-cols-2">
								{#each Object.entries(reviewTopics) as [topic, label]}
									<div class="flex min-w-0 justify-between gap-2" data-review-topic={topic}>
										<dt class={secondary}>{$i18n.t(label)}</dt>
										<dd class="tabular-nums">{number.format(groups[topic as keyof typeof reviewTopics])}</dd>
									</div>
								{/each}
							</dl>
							<p class="flex justify-between gap-2 border-t border-gray-100 pt-1 dark:border-gray-800 {secondary}">
								<span>{$i18n.t('Pages with source links in this group')}</span>
								<span class="tabular-nums" data-pending-linked>
									{number.format(coverage.linked_roots - coverage.linked_in_policy)}
								</span>
							</p>
						</div>
					{/if}
					<h4 class="mt-3 text-sm font-medium">{$i18n.t('Records still missing a link')}</h4>
					<dl class="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
						{#each Object.entries(channels) as [key, label]}
							<div class="min-w-0 rounded-lg bg-gray-50 px-3 py-2 dark:bg-gray-850" data-review-channel={key}>
								<dt class={secondary}>{$i18n.t(label)}</dt>
								<dd class="font-medium tabular-nums">{number.format(coverage[key as keyof typeof channels])}</dd>
							</div>
						{/each}
					</dl>
					<div class="mt-2 flex justify-between gap-3">
						<span>{$i18n.t('GET requests within the API total')}</span>
						<strong class="tabular-nums" data-review-get>{number.format(coverage.get)}</strong>
					</div>
					<p class="mt-2 {secondary}">{$i18n.t('These are source counts. They do not indicate your access rights.')}</p>
				</details>
			{/if}
			{#if source.reviewed_effects}
				{@const effects = source.reviewed_effects}
				<details class="min-w-0 border-t border-gray-100 pt-3 dark:border-gray-800" data-office-effects>
					<summary class="cursor-pointer text-sm font-medium">
						{$i18n.t('Possible effects of page actions and exports')}
						<span class="ms-1 tabular-nums">({number.format(effects.distinct)})</span>
					</summary>
					<dl class="mt-3 grid grid-cols-1 gap-2 text-sm sm:grid-cols-2">
						{#each [['Acquire a lock', effects.may_lock], ['Create missing records', effects.may_initialize], ['Contact a provider', effects.may_contact_provider], ['Archive a PDF', effects.may_archive_pdf], ['Record export issuance', effects.may_record_issuance]] as [label, count]}
							<div class="flex items-baseline justify-between gap-2 rounded-lg bg-gray-50 px-3 py-2 dark:bg-gray-850">
								<dt class={secondary}>{$i18n.t(String(label))}</dt>
								<dd class="font-medium tabular-nums">{number.format(Number(count))}</dd>
							</div>
						{/each}
						<div
							data-office-effect="save-before-read"
							class="flex items-baseline justify-between gap-2 rounded-lg bg-gray-50 px-3 py-2 dark:bg-gray-850"
						>
							<dt class={secondary}>{$i18n.t('May save or issue before reading')}</dt>
							<dd class="font-medium tabular-nums">{number.format(effects.may_save_before_read)}</dd>
						</div>
					</dl>
					<p class="mt-2 {secondary}" data-office-save-before-read>
						{$i18n.t('The first five counts can overlap. Issuance does not confirm receipt. Flows that may save a price list or issue a document before reading are counted separately. No API calls are enabled.')}
					</p>
				</details>
			{/if}
		</article>
		<article class="space-y-4 rounded-2xl border border-gray-200 p-4 sm:p-5 dark:border-gray-800">
			<header class="flex flex-wrap items-center justify-between gap-2">
				<h3 class="text-base font-semibold">{$i18n.t('Index generation')} {index.generation}</h3>
				{#if index.status !== 'source_unavailable' && index.status !== 'damaged'}
					<span class="text-xs font-medium">{$i18n.t(indexLabels[index.status])}</span>
				{/if}
			</header>
			{#if index.automation}
				<div
					class="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-gray-50 px-3 py-2 dark:bg-gray-850"
					data-office-automation={index.automation}
				>
					<span class="font-medium">{$i18n.t(automationLabels[index.automation])}</span>
					{#if index.next_check != null}
						<span class={secondary}>
							{$i18n.t(index.automation === 'retry' ? 'Next retry' : 'Next check')} ·
							<time
								data-office-next-check
								datetime={new Date(index.next_check * 1000).toISOString()}
								>{date.format(index.next_check * 1000)}</time
							>
						</span>
					{/if}
				</div>
			{:else if index.paused}
				<p class="text-amber-700 dark:text-amber-300">{$i18n.t('Automatic sync paused')}</p>
			{/if}
			<dl class="grid grid-cols-1 gap-3 sm:grid-cols-2">
				<div>
					<dt class={secondary}>{$i18n.t('Last updated')}</dt>
					<dd>{index.updated_at ? date.format(index.updated_at * 1000) : '—'}</dd>
				</div>
				{#if index.previous_generation != null}
					<div>
						<dt class={secondary}>
							{$i18n.t('Changes since generation {{generation}}', {
								generation: index.previous_generation
							})}
						</dt>
						<dd class="flex flex-wrap gap-x-4 tabular-nums">
							<span>{$i18n.t('Added')} {number.format(index.added)}</span>
							<span>{$i18n.t('Changed')} {number.format(index.changed)}</span>
							<span>{$i18n.t('Removed')} {number.format(index.removed)}</span>
						</dd>
					</div>
				{/if}
				{#if index.failures}
					<div>
						<dt class={secondary}>{$i18n.t('Failed attempts')}</dt>
						<dd>{number.format(index.failures)}</dd>
					</div>
				{/if}
				{#if !index.automation && index.retry_at}
					<div>
						<dt class={secondary}>{$i18n.t('Next retry')}</dt>
						<dd>{date.format(index.retry_at * 1000)}</dd>
					</div>
				{/if}
			</dl>
			{@render syncChanges(index, 'finance')}
			{#if index.history}
				<details data-office-history bind:open={showHistory} class="min-w-0 break-words">
					<summary class="cursor-pointer select-none py-1 font-medium">
						{$i18n.t('Index history')}
					</summary>
					{#if index.history.length}
						<ol class="divide-y divide-gray-100 dark:divide-gray-800">
							{#each index.history as entry (entry.generation)}
								<li class="space-y-1 py-3" data-generation={entry.generation}>
									<div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
										<span class="font-medium">
											{$i18n.t('Index generation')}
											{entry.generation} · Finance {entry.version}
										</span>
										<time
											class={secondary}
											datetime={new Date(entry.updated_at * 1000).toISOString()}
											>{date.format(entry.updated_at * 1000)}</time
										>
									</div>
									<div class="flex flex-wrap gap-x-4 tabular-nums">
										<span>{$i18n.t('Added')} {number.format(entry.added)}</span>
										<span>{$i18n.t('Changed')} {number.format(entry.changed)}</span>
										<span>{$i18n.t('Removed')} {number.format(entry.removed)}</span>
									</div>
									{#if index.status !== 'source_unavailable' && !index.publication_unverified}
										<p class={secondary} data-source-match={String(entry.matches_source)}>
											{$i18n.t(
												entry.matches_source
													? 'Matches the verified local source'
													: 'Differs from the verified local source'
											)}
										</p>
									{/if}
								</li>
							{/each}
						</ol>
					{:else}
						<p class={secondary}>{$i18n.t('No index history yet')}</p>
					{/if}
				</details>
			{/if}
			<div
				class="flex flex-wrap items-center gap-2 border-t border-gray-100 pt-3 dark:border-gray-800"
			>
				<span class="{secondary} me-auto">{$i18n.t('Permissions')}</span>
				{#if !snapshot.permissions.sync && !snapshot.permissions.rollback}
					<span>{$i18n.t('Read only')}</span>
				{/if}
				{#if rollback}
					<button
						type="button"
						class={button}
						disabled={busy || index.previous_generation == null || confirming || !!portfolioConfirm}
						on:click={() => { if (hasTime()) confirming = true; }}
					>
						<ClockRotateRight />{$i18n.t('Roll back index')}
					</button>
				{/if}
				{#if snapshot.permissions.sync}
					<button
						type="button"
						class="rounded-xl bg-gray-900 px-4 py-2 font-medium text-white disabled:opacity-40 dark:bg-white dark:text-gray-900"
						disabled={busy || confirming || !!portfolioConfirm}
						on:click={() => refresh('sync')}
					>
						{$i18n.t(index.paused ? 'Sync and resume' : 'Sync now')}
					</button>
				{/if}
			</div>
			{#if confirming && rollback}
				<div
					data-office-rollback
					data-office-from={rollback.from}
					data-office-to={rollback.to}
					class="flex flex-wrap items-center gap-2 rounded-xl bg-gray-50 p-3 dark:bg-gray-850"
				>
					<p class="w-full break-words font-medium">
						{$i18n.t('Restore the index from generation {{generation}}?', {
							generation: rollback.to
						})}
					</p>
					<p class="w-full break-words">
						{$i18n.t('Current generation {{current}} · Restore from {{target}}', {
							current: rollback.from,
							target: rollback.to
						})}
					</p>
					<p class="{secondary} w-full">
						Finance {rollback.version} ·
						<time datetime={new Date(rollback.updated * 1000).toISOString()}
							>{date.format(rollback.updated * 1000)}</time
						>
					</p>
					<div class="flex w-full flex-wrap gap-x-3 gap-y-1 tabular-nums" data-office-preview>
						<span>{$i18n.t('Added')} {number.format(rollback.added)}</span>
						<span>{$i18n.t('Changed')} {number.format(rollback.changed)}</span>
						<span>{$i18n.t('Removed')} {number.format(rollback.removed)}</span>
					</div>
					<p class="{secondary} w-full">
						{$i18n.t(
							'Restoring the index pauses automatic sync until the next successful manual sync.'
						)}
					</p>
					<button type="button" class={button} on:click={() => (confirming = false)}
						>{$i18n.t('Cancel')}</button
					>
					<button
						type="button"
						class="{button} text-red-600 dark:text-red-400"
						disabled={busy}
						on:click={() => refresh('rollback')}>{$i18n.t('Confirm rollback')}</button
					>
				</div>
			{/if}
		</article>
		{#if metrics.length}
			<div class="flex flex-wrap items-center justify-between gap-2">
				<h3 class="font-semibold">{$i18n.t('Search quality')}</h3>
				{#if metrics.length > 1}
					<button type="button" class="rounded-lg border border-gray-200 px-3 py-2 dark:border-gray-700"
						data-office-show-tests aria-expanded={showAllTests} on:click={() => (showAllTests = !showAllTests)}>
						{$i18n.t(showAllTests ? 'Show fewer test groups' : 'Show all test groups')}
					</button>
				{/if}
			</div>
		{/if}
		{#each showAllTests ? metrics : metrics.slice(0, 1) as metric (metric.scope)}
			{#if metric}
				{@const roles = metric.scope === 'isolated_roles'}
				{@const workflows = metric.scope === 'isolated_workflows'}
				{@const holdout = metric.scope === 'isolated_holdout'}
				{@const validation = metric.scope !== 'isolated_fixture'}
				{@const denominator = number.format(validation ? metric.cases : metric.samples)}
				{@const split = 'languages' in metric
					? metric.languages
					: validation
					? snapshot.search_languages?.[holdout ? 'holdout_validation' : workflows ? 'workflow_validation' : roles ? 'role_validation' : 'validation']
					: undefined}
				<section
					data-office-metric={metric.scope === 'isolated_fixture' ? 'regression'
						: metric.scope === 'isolated_regression' ? 'fields'
						: metric.scope.replace('isolated_', '')}
					class="space-y-3 rounded-2xl border border-gray-200 p-4 sm:p-5 dark:border-gray-800"
				>
					<header class="flex flex-wrap items-center justify-between gap-2">
						<h3 class="text-base font-semibold">
							{#if holdout}
								{$i18n.t('Independent workflow test')}
							{:else if metric.scope === 'isolated_regression'}
								{$i18n.t('Filter and field regression')}
							{:else if metric.scope === 'isolated_context'}
								{$i18n.t('Workflow context regression')}
							{:else if metric.scope === 'isolated_transfer'}
								{$i18n.t('Company export regression')}
							{:else if metric.scope === 'isolated_followup'}
								{$i18n.t('Follow-up regression')}
							{:else if workflows}
								{$i18n.t('Workflow regression')}
							{:else if roles}
								{$i18n.t('Search by role')}
							{:else if validation}
								{$i18n.t('Independent hybrid search validation')}
							{:else}
								{$i18n.t('Local hybrid search test')} · {$i18n.t('Regression examples')}
							{/if}
						</h3>
						<time class={secondary} datetime={metric.measured_on}>{metric.measured_on}</time>
					</header>
					<p class={secondary}>
						{#if validation}
							{#if holdout}
								{$i18n.t('Finance {{version}} · Independently written questions for the same six workflows, tested locally after ranking was fixed. No live access was granted.', {
									version: metric.version
								})}
							{:else if workflows || 'languages' in metric}
								{$i18n.t('Finance {{version}} · Six workflows with simulated accountant and platform administrator permissions. These questions were used to improve search.', {
									version: metric.version
								})}
							{:else if roles}
								{$i18n.t('Finance {{version}} · Six tasks tested with separate accountant and platform administrator permissions. Local test only.', {
									version: metric.version
								})}
								{$i18n.t('Uses existing regression questions.')}
							{:else}
								{$i18n.t(
									'Finance {{version}} · Independent synthetic questions across 15 pages with simulated permissions. This is a local test outside production.',
									{ version: metric.version }
								)}
							{/if}
							{$i18n.t(
								'Hits are counted over {{cases}} questions. p95 is measured over {{samples}} runs.',
								{
									cases: number.format(metric.cases),
									samples: number.format(metric.samples)
								}
							)}
						{:else}
							{$i18n.t(
								'Finance {{version}} with simulated permissions, {{cases}} questions and {{samples}} local runs.',
								{
									version: metric.version,
									cases: number.format(metric.cases),
									samples: number.format(metric.samples)
								}
							)}
						{/if}
					</p>
					<dl class="grid grid-cols-3 gap-2 break-words tabular-nums">
						<div>
							<dt class={secondary}>Top-1</dt>
							<dd>{number.format(metric.top1)}/{denominator}</dd>
						</div>
						<div>
							<dt class={secondary}>Top-3</dt>
							<dd>{number.format(metric.top3)}/{denominator}</dd>
						</div>
						<div>
							<dt class={secondary}>p95</dt>
							<dd>{number.format(metric.p95_ms)} ms</dd>
						</div>
					</dl>
					{#if split}
						<details data-office-languages class="border-t border-gray-100 pt-2 dark:border-gray-800">
							<summary class="cursor-pointer py-1 font-medium">{$i18n.t('Results by language')}</summary>
							{#each languages as [code, label]}
								{@const row = split[code]}
								<div data-language={code} class="mt-2 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
									<span class="font-medium">{$i18n.t(label)}</span>
									<dl class="flex flex-wrap gap-x-3 text-xs tabular-nums">
										<div class="flex gap-1"><dt class={secondary}>Top-1</dt><dd>{row.top1}/{row.cases}</dd></div>
										<div class="flex gap-1"><dt class={secondary}>Top-3</dt><dd>{row.top3}/{row.cases}</dd></div>
										<div class="flex gap-1"><dt class={secondary}>p95</dt><dd>{number.format(row.p95_ms)} ms</dd></div>
									</dl>
								</div>
							{/each}
						</details>
					{/if}
				</section>
			{/if}
		{/each}
		{#if snapshot.candidate_source_status === 'unavailable' && index.status !== 'source_unavailable'}
			<p
				role="status"
				class="rounded-xl bg-amber-50 p-3 text-amber-800 dark:bg-amber-950/30 dark:text-amber-300"
			>
				{$i18n.t(
					'The 586 candidate source could not be verified and has been isolated. The 576 release source catalog is unaffected.'
				)}
			</p>
		{:else if index.status !== 'source_unavailable'}
			{#each snapshot.candidate_catalogs as candidate}
				<aside
					class="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-gray-50 px-4 py-3 dark:bg-gray-850"
				>
					<h3 class="font-medium">Finance · {$i18n.t('Candidate release')} {candidate.version}</h3>
					<span class={secondary}
						>{$i18n.t('Candidate records')} · {number.format(candidate.total)}</span
					>
				</aside>
			{/each}
		{/if}
		{#if snapshot.reviewed_systems?.length}
			<section class="space-y-2 rounded-2xl border border-gray-200 p-4 sm:p-5 dark:border-gray-800">
				<h3 class="text-base font-semibold">{$i18n.t('Other system sources')}</h3>
				<p class={secondary}>
					{$i18n.t(
						'Historical records only. Current deployments are unverified. Navigation, viewing and execution are disabled.'
					)}
				</p>
				<div class="overflow-x-auto">
					<table class="w-full table-fixed text-start text-xs sm:text-sm">
						<thead class={secondary}>
							<tr>
								<th class="w-[40%] py-2 pe-2 text-start font-medium">{$i18n.t('System')}</th>
								<th class="w-[25%] py-2 pe-2 text-start font-medium">{$i18n.t('Observed on')}</th>
								<th class="w-[17%] py-2 text-end font-medium">{$i18n.t('Published records')}</th>
								<th class="py-2 text-end font-medium">{$i18n.t('Pending review')}</th>
							</tr>
						</thead>
						<tbody class="divide-y divide-gray-100 dark:divide-gray-800">
							{#each snapshot.reviewed_systems as row (row.system)}
								<tr>
									<th scope="row" class="py-3 pe-2 text-start font-medium">
										{systems[row.system]}
										<span class="{secondary} block break-all font-normal">{row.release ?? '—'}</span
										>
									</th>
									<td class="py-3 pe-2"
										>{row.observed_date ?? '—'}
										<span class="{secondary} block">{$i18n.t(reviewLabels[row.source_status])}</span
										>
									</td>
									<td class="py-3 text-end tabular-nums">{number.format(row.published_records)}</td>
									<td class="py-3 text-end tabular-nums">{number.format(row.pending_records)}</td>
								</tr>
							{/each}
						</tbody>
					</table>
				</div>
				{#if snapshot.access?.portfolio}
					{#each snapshot.reviewed_systems as row (row.system)}
						{#if row.index && row.permissions}
							{@const portfolio = row.index}
							{@const preview =
								portfolioConfirm === row ? portfolioRollbackPreview(row) : undefined}
							<details
								data-office-portfolio={row.system}
								data-portfolio-index={portfolio.status}
								bind:open={expanded[row.system]}
								on:toggle={(event) => {
									if (!event.currentTarget.open && portfolioConfirm === row)
										portfolioConfirm = undefined;
								}}
								class="min-w-0 break-words rounded-xl border border-gray-100 px-3 dark:border-gray-800"
							>
								<summary class="cursor-pointer select-none py-3 text-sm font-medium">
									{systems[row.system]} · {$i18n.t('Historical index')}
									<span
										data-portfolio-generation={portfolio.generation}
										class="{secondary} ms-1 inline-block"
									>
										{$i18n.t('Index generation')}
										{number.format(portfolio.generation)}
									</span>
								</summary>
								<div class="min-w-0 space-y-2 pb-3 text-xs sm:text-sm">
									{#if portfolioNotice?.system === row.system}
										<p
											role="status"
											data-portfolio-message={row.system}
											data-portfolio-result={portfolioNotice.outcome}
											class="font-medium"
										>
											{systems[row.system]} · {$i18n.t(portfolioNotice.label)}
										</p>
									{/if}
									<p>
										{$i18n.t(
											portfolio.publication_unverified
												? publicationWarning
												: !hasOfficeReviewSource(row)
													? 'Historical source unavailable. Updates disabled.'
													: portfolio.status === 'damaged'
														? 'Historical index damaged. Rollback disabled.'
														: indexLabels[portfolio.status]
										)}
									</p>
									{#if row.historical_links}
										<p class={secondary} data-portfolio-links={row.system}>
											{$i18n.t('Verified historical relationships', {
												total: number.format(row.historical_links)
											})}
										</p>
									{/if}
									<div class="{secondary} flex flex-wrap gap-x-3 gap-y-1">
										{#if portfolio.updated_at}
											<span
												>{$i18n.t('Last updated')} {date.format(portfolio.updated_at * 1000)}</span
											>
										{/if}
										{#if portfolio.automation}
											<span>{$i18n.t(automationLabels[portfolio.automation])}</span>
										{/if}
										{#if portfolio.failures}
											<span>{$i18n.t('Failed attempts')} {number.format(portfolio.failures)}</span>
										{/if}
										{#if portfolio.next_check}
											<span
												>{$i18n.t(portfolio.automation === 'retry' ? 'Next retry' : 'Next check')}
												{date.format(portfolio.next_check * 1000)}</span
											>
										{/if}
									</div>
									{@render syncChanges(portfolio, row.system)}
									{#if portfolio.history?.length}
										<ol class="divide-y divide-gray-100 dark:divide-gray-800">
											{#each portfolio.history as item (item.generation)}
												<li class="space-y-1 py-2" data-portfolio-history={item.generation}>
													<div class="flex min-w-0 flex-wrap justify-between gap-x-2 gap-y-1">
														<span
															>{$i18n.t('Index generation')} {number.format(item.generation)}</span
														>
														<span class={secondary}>
															{$i18n.t('Source review date')}
															{officeReviewDate(item.version)}
														</span>
													</div>
													<div class="flex flex-wrap gap-x-3 gap-y-1 tabular-nums">
														<span>{$i18n.t('Added')} {number.format(item.added)}</span>
														<span>{$i18n.t('Changed')} {number.format(item.changed)}</span>
														<span>{$i18n.t('Removed')} {number.format(item.removed)}</span>
													</div>
												</li>
											{/each}
										</ol>
									{/if}
									<div class="flex flex-wrap gap-2">
										{#if !row.permissions.sync && !row.permissions.rollback}
											<span class={secondary}>{$i18n.t('Read only')}</span>
										{/if}
										{#if row.permissions.sync}
											<button
												type="button"
												data-portfolio-action="sync"
												class="{button} max-w-full"
												disabled={busy || confirming || !!portfolioConfirm}
												on:click={() => refresh('sync', row)}
											>
												{$i18n.t(
													portfolio.paused
														? 'Sync and resume historical index'
														: 'Sync historical index'
												)}
											</button>
										{/if}
										{#if row.permissions.rollback}
											<button
												type="button"
												data-portfolio-action="rollback"
												class="{button} max-w-full"
												disabled={busy || confirming || !!portfolioConfirm}
												on:click={() => { if (hasTime()) portfolioConfirm = row; }}
											>
												{$i18n.t('Roll back historical index')}
											</button>
										{/if}
									</div>
									{#if preview}
										<div
											class="min-w-0 space-y-2 rounded-xl bg-gray-50 p-3 dark:bg-gray-850"
											data-portfolio-from={preview.from}
											data-portfolio-to={preview.to}
										>
											<p class="font-medium">
												{$i18n.t(
													'Restore the {{system}} historical index from generation {{generation}}?',
													{
														system: systems[row.system],
														generation: preview.to
													}
												)}
											</p>
											<p class="break-words">
												{$i18n.t('Current generation {{current}} · Restore from {{target}}', {
													current: preview.from,
													target: preview.to
												})}
											</p>
											<p class={secondary}>{$i18n.t('Source review date')} {preview.date}</p>
											<div
												class="flex flex-wrap gap-x-3 gap-y-1 tabular-nums"
												data-portfolio-preview
											>
												<span>{$i18n.t('Added')} {number.format(preview.added)}</span>
												<span>{$i18n.t('Changed')} {number.format(preview.changed)}</span>
												<span>{$i18n.t('Removed')} {number.format(preview.removed)}</span>
											</div>
											<p class={secondary}>
												{$i18n.t(
													'Restoring the index pauses automatic sync until the next successful manual sync.'
												)}
											</p>
											<div class="flex flex-wrap gap-2">
												<button
													type="button"
													data-portfolio-action="cancel"
													class={button}
													on:click={() => (portfolioConfirm = undefined)}
													>{$i18n.t('Cancel')}</button
												>
												<button
													type="button"
													data-portfolio-action="confirm"
													class="{button} max-w-full text-red-600 dark:text-red-400"
													disabled={busy}
													on:click={() => refresh('rollback', row)}
													>{$i18n.t('Confirm historical rollback')}</button
												>
											</div>
										</div>
									{/if}
								</div>
							</details>
						{/if}
					{/each}
				{/if}
			</section>
		{/if}
	{/if}
</section>
