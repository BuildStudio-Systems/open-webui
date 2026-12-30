<script lang="ts">
	import { onMount } from 'svelte';
	import i18n from '$lib/i18n';
	import { getOfficeCatalog, ThereRequestError, type OfficeCatalog } from '$lib/apis/there';
	import ArrowPath from '$lib/components/icons/ArrowPath.svelte';
	import ClockRotateRight from '$lib/components/icons/ClockRotateRight.svelte';

	export let onDenied: () => void;
	export let submit: (
		action: 'sync' | 'rollback',
		generation: number,
		signal: AbortSignal
	) => Promise<unknown>;

	const sourceLabels = {
		source_version_confirmed: 'Deployed version verified',
		unverified: 'Deployment unverified',
		expired_attestation: 'Verification expired',
		invalid_attestation: 'Invalid verification',
		source_mismatch: 'Deployment mismatch',
		unavailable: 'Verification unavailable'
	};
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
	const systems = { share: 'Share', order: 'Order', slot: 'Slot', web: 'Web' };
	const channels = { web: 'Web', api: 'API', protocol: 'Protocols', action: 'Actions' };
	const button =
		'inline-flex items-center justify-center gap-2 rounded-xl border border-gray-200 px-3 py-2 text-sm hover:bg-gray-50 disabled:opacity-40 dark:border-gray-700 dark:hover:bg-gray-800';
	const secondary = 'text-xs text-gray-500 dark:text-gray-400';
	let snapshot: OfficeCatalog | null = null;
	let sessionToken: string;
	let busy = false;
	let confirming = false;
	let message = '';
	let failed = false;
	let operation: AbortController | undefined;

	$: number = new Intl.NumberFormat($i18n.language);
	$: date = new Intl.DateTimeFormat($i18n.language, {
		dateStyle: 'medium',
		timeStyle: 'short'
	});

	function clear() {
		operation?.abort();
		snapshot = null;
		confirming = false;
		busy = false;
		message = '';
	}

	function isCurrent(signal: AbortSignal) {
		if (signal.aborted) return false;
		if (sessionToken === localStorage.token) return true;
		clear();
		onDenied();
		return false;
	}

	const denied = (error: unknown) =>
		error instanceof ThereRequestError && [401, 403, 404].includes(error.status);

	async function refresh(action?: 'sync' | 'rollback') {
		if (busy || document.hidden) return;
		const prior = snapshot;
		if (action && !prior?.permissions[action]) return;
		clear();
		operation = new AbortController();
		const signal = operation.signal;
		if (!isCurrent(signal)) return;
		busy = true;
		failed = false;
		try {
			if (action && prior) {
				try {
					await submit(action, prior.index.generation, signal);
					if (!isCurrent(signal)) return;
					message = action === 'sync' ? 'Sync request accepted' : 'Rollback request accepted';
				} catch (error) {
					if (!isCurrent(signal)) return;
					if (denied(error)) throw error;
					if (error instanceof ThereRequestError && error.catalogUpdateFailed) {
						message = 'Catalog update failed. Retry with a new request.';
					} else if (error instanceof ThereRequestError && error.status === 409) {
						message = 'The index changed. Review the latest version before retrying.';
					} else {
						message = 'Update unconfirmed. Check the index before retrying.';
					}
				}
			}
			const next = await getOfficeCatalog(sessionToken, signal);
			if (isCurrent(signal)) snapshot = next;
		} catch (error) {
			if (!isCurrent(signal)) return;
			if (denied(error)) onDenied();
			else failed = true;
		} finally {
			if (!signal.aborted) busy = false;
		}
	}

	onMount(() => {
		sessionToken = localStorage.token;
		const visibility = () => (document.hidden ? clear() : void refresh());
		const tokenChanged = (event: StorageEvent) => {
			if (!event.key || event.key === 'token') {
				clear();
				onDenied();
			}
		};
		document.addEventListener('visibilitychange', visibility);
		window.addEventListener('storage', tokenChanged);
		const interval = window.setInterval(() => {
			if (!failed) void refresh();
		}, 60_000);
		void refresh();
		return () => {
			clear();
			document.removeEventListener('visibilitychange', visibility);
			window.removeEventListener('storage', tokenChanged);
			window.clearInterval(interval);
		};
	});
</script>

<section class="min-w-0 space-y-4 text-sm" aria-busy={busy}>
	<header class="flex flex-wrap items-center justify-between gap-2">
		<h2 class="text-lg font-semibold">{$i18n.t('Business catalog')}</h2>
		<button type="button" class={button} disabled={busy} on:click={() => refresh()}>
			<ArrowPath className={busy ? 'size-4 animate-spin' : 'size-4'} />
			{$i18n.t(busy ? '刷新中…' : 'Refresh')}
		</button>
	</header>
	{#if message}<p role="status">{$i18n.t(message)}</p>{/if}
	{#if failed}
		<p role="alert" class="text-red-600 dark:text-red-400">
			{$i18n.t('Catalog unavailable. Refresh to try again.')}
		</p>
	{/if}
	{#if snapshot}
		{@const source = snapshot.source_catalog}
		{@const index = snapshot.index}
		{@const confirmed =
			index.status !== 'source_unavailable' &&
			snapshot.source_deployment_status === 'source_version_confirmed'}
		{#if index.status === 'source_unavailable' || index.status === 'damaged'}
			<p
				role={index.status === 'damaged' ? 'alert' : 'status'}
				class="rounded-xl bg-amber-50 p-3 text-amber-800 dark:bg-amber-950/30 dark:text-amber-300"
			>
				{$i18n.t(indexLabels[index.status])}
			</p>
		{/if}
		<article class="space-y-4 rounded-2xl border border-gray-200 p-4 sm:p-5 dark:border-gray-800">
			<header class="flex flex-wrap items-start justify-between gap-3">
				<div>
					<h3 class="text-base font-semibold">
						Finance · {$i18n.t('Source release')}
						{source.version}
					</h3>
					{#if confirmed && snapshot.source_verified_at}
						<p class={secondary}>
							{$i18n.t('Verified at')}
							{date.format(snapshot.source_verified_at * 1000)}
						</p>
					{/if}
				</div>
				<span class="inline-flex items-center gap-2 text-xs">
					<span class="size-2 rounded-full {confirmed ? 'bg-emerald-500' : 'bg-amber-500'}"></span>
					{$i18n.t(
						index.status === 'source_unavailable'
							? 'Deployment unverified'
							: (sourceLabels[snapshot.source_deployment_status] ?? 'Unknown')
					)}
				</span>
			</header>
			<dl class="grid grid-cols-2 gap-4 sm:grid-cols-4">
				{#each [['Source records', source.total], ['Eligible for navigation', source.navigation_candidates], ['Pending review', source.held], ['Executable actions', source.executable]] as [label, count]}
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
			<p class={secondary}>
				{$i18n.t('Reviewed page-to-API links')} · {number.format(source.reviewed_held_relations)}
				{#if source.held > 0}
					{$i18n.t('of {{held}} pending records', { held: number.format(source.held) })}
				{/if}
			</p>
		</article>
		<article class="space-y-4 rounded-2xl border border-gray-200 p-4 sm:p-5 dark:border-gray-800">
			<header class="flex flex-wrap items-center justify-between gap-2">
				<h3 class="text-base font-semibold">{$i18n.t('Index generation')} {index.generation}</h3>
				{#if index.status !== 'source_unavailable' && index.status !== 'damaged'}
					<span class="text-xs font-medium">{$i18n.t(indexLabels[index.status])}</span>
				{/if}
			</header>
			{#if index.paused}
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
				{#if index.retry_at}
					<div>
						<dt class={secondary}>{$i18n.t('Next retry')}</dt>
						<dd>{date.format(index.retry_at * 1000)}</dd>
					</div>
				{/if}
			</dl>
			<div
				class="flex flex-wrap items-center gap-2 border-t border-gray-100 pt-3 dark:border-gray-800"
			>
				<span class="{secondary} me-auto">{$i18n.t('Permissions')}</span>
				{#if !snapshot.permissions.sync && !snapshot.permissions.rollback}
					<span>{$i18n.t('Read only')}</span>
				{/if}
				{#if snapshot.permissions.rollback}
					<button
						type="button"
						class={button}
						disabled={index.previous_generation == null || confirming}
						on:click={() => (confirming = true)}
					>
						<ClockRotateRight />{$i18n.t('Roll back index')}
					</button>
				{/if}
				{#if snapshot.permissions.sync}
					<button
						type="button"
						class="rounded-xl bg-gray-900 px-4 py-2 font-medium text-white disabled:opacity-40 dark:bg-white dark:text-gray-900"
						disabled={confirming}
						on:click={() => refresh('sync')}
					>
						{$i18n.t(index.paused ? 'Sync and resume' : 'Sync now')}
					</button>
				{/if}
			</div>
			{#if confirming && snapshot.permissions.rollback && index.previous_generation != null}
				<div class="flex flex-wrap items-center gap-2 rounded-xl bg-gray-50 p-3 dark:bg-gray-850">
					<p class="me-auto">
						{$i18n.t('Restore the index from generation {{generation}}?', {
							generation: index.previous_generation
						})}
					</p>
					<button type="button" class={button} on:click={() => (confirming = false)}
						>{$i18n.t('Cancel')}</button
					>
					<button
						type="button"
						class="{button} text-red-600 dark:text-red-400"
						on:click={() => refresh('rollback')}>{$i18n.t('Confirm rollback')}</button
					>
				</div>
			{/if}
		</article>
		{#if snapshot.retrieval}
			{@const retrieval = snapshot.retrieval}
			<section class="space-y-3 rounded-2xl border border-gray-200 p-4 sm:p-5 dark:border-gray-800">
				<header class="flex flex-wrap items-center justify-between gap-2">
					<h3 class="text-base font-semibold">{$i18n.t('Local hybrid search test')}</h3>
					<time class={secondary} datetime={retrieval.measured_on}>{retrieval.measured_on}</time>
				</header>
				<p class={secondary}>
					{$i18n.t(
						'Finance {{version}} with simulated permissions, {{cases}} questions and {{samples}} local runs.',
						{
							version: retrieval.version,
							cases: number.format(retrieval.cases),
							samples: number.format(retrieval.samples)
						}
					)}
				</p>
				<dl class="grid grid-cols-3 gap-2 break-words tabular-nums">
					<div>
						<dt class={secondary}>Top-1</dt>
						<dd>{number.format(retrieval.top1)}/{number.format(retrieval.samples)}</dd>
					</div>
					<div>
						<dt class={secondary}>Top-3</dt>
						<dd>{number.format(retrieval.top3)}/{number.format(retrieval.samples)}</dd>
					</div>
					<div>
						<dt class={secondary}>p95</dt>
						<dd>{number.format(retrieval.p95_ms)} ms</dd>
					</div>
				</dl>
			</section>
		{/if}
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
			</section>
		{/if}
	{/if}
</section>
