<script lang="ts">
	import { onMount } from 'svelte';
	import i18n from '$lib/i18n';
	import { locateOfficePage, officeNavigationClock, ThereRequestError, type OfficeMatches } from '$lib/apis/there';

	export let onDenied: () => void;
	let query = '';
	let session: string;
	let current: AbortController | undefined;
	let matches: OfficeMatches | null = null;
	let busy = false;
	let notice = '';
	let expiry: number | undefined;
	let active: (() => number) | undefined;
	let closed = false;
	let language: 'zh' | 'en' | 'ja';
	$: language = $i18n.language?.startsWith('ja')
		? 'ja'
		: $i18n.language?.startsWith('zh')
			? 'zh'
			: 'en';

	function clear() {
		current?.abort();
		active = undefined;
		window.clearTimeout(expiry);
		matches = null;
		query = '';
		busy = false;
		notice = '';
	}

	function deny() {
		if (closed) return;
		closed = true;
		clear();
		onDenied();
	}

	function expire() {
		clear();
		notice = 'Results expired. Search again.';
	}

	function live(signal: AbortSignal) {
		if (closed || signal.aborted || document.hidden) return false;
		if (session === localStorage.token) return true;
		deny();
		return false;
	}

	// A normal lookup has a separate client deadline. A copy must also
	// finish the second lookup before the selected result expires.
	function arm(signal: AbortSignal, remaining: () => number) {
		window.clearTimeout(expiry);
		if (!live(signal)) return false;
		active = remaining;
		const left = remaining();
		if (!left) {
			expire();
			return false;
		}
		expiry = window.setTimeout(() => {
			if (!signal.aborted && active === remaining) expire();
		}, left);
		return true;
	}

	function checkTime() {
		if (active && !active()) {
			expire();
			return false;
		}
		return true;
	}

	async function search(selection?: OfficeMatches['hits'][number]) {
		if (closed || busy || document.hidden) return;
		if (selection && !matches?.hits.includes(selection)) return;
		const prior = selection ? matches?.remaining : undefined;
		const copy = selection?.entry;
		const text = copy ?? query.trim();
		if (!text) return;
		if (prior && !prior()) return expire();
		clear();
		current = new AbortController();
		const signal = current.signal;
		const clock = officeNavigationClock();
		if (!arm(signal, () => Math.min(clock(15_000), prior?.() ?? Infinity))) return;
		busy = true;
		try {
			const result = await locateOfficePage(session, text, signal);
			if (!live(signal) || !checkTime()) return;
			if (copy && (result.status !== 'located' || result.hits[0]?.entry !== copy)) return deny();
			if (!result.hits.length) {
				clear();
				notice = 'No available page matched. Try a different term.';
				return;
			}
			if (prior) {
				// Intersect the two deadlines without retaining previous responses.
				const copyClock = officeNavigationClock();
				const left = Math.min(prior(), result.remaining());
				result.remaining = () => copyClock(left);
			}
			if (!arm(signal, result.remaining)) return;
			matches = result;
			if (copy) {
				try {
					await navigator.clipboard.writeText(copy);
					if (live(signal) && checkTime()) notice = 'Page path copied';
				} catch {
					if (live(signal) && checkTime()) notice = 'Copy failed. Select the path to copy it.';
				}
			}
		} catch (error) {
			if (!live(signal) || !checkTime()) return;
			if (error instanceof ThereRequestError && [401, 403, 404].includes(error.status)) {
				deny();
			} else {
				clear();
				notice = 'Page lookup is unavailable. Try again later.';
			}
		} finally {
			if (!signal.aborted) busy = false;
		}
	}

	onMount(() => {
		session = localStorage.token;
		const tokenChanged = (event: StorageEvent) => {
			if (!event.key || event.key === 'token') deny();
		};
		// Session replacement in this tab does not fire a storage event.
		const checkSession = () => {
			if (session !== localStorage.token) deny();
			else checkTime();
		};
		const sessionCheck = window.setInterval(checkSession, 1000);
		window.addEventListener('pagehide', clear);
		window.addEventListener('pageshow', checkSession);
		window.addEventListener('focus', checkSession);
		window.addEventListener('storage', tokenChanged);
		window.addEventListener('blur', clear);
		document.addEventListener('visibilitychange', clear);
		return () => {
			closed = true;
			clear();
			window.clearInterval(sessionCheck);
			window.removeEventListener('pagehide', clear);
			window.removeEventListener('pageshow', checkSession);
			window.removeEventListener('focus', checkSession);
			window.removeEventListener('storage', tokenChanged);
			window.removeEventListener('blur', clear);
			document.removeEventListener('visibilitychange', clear);
		};
	});
</script>

<section class="space-y-4 text-sm" aria-busy={busy}>
	<h2 class="text-lg font-semibold">{$i18n.t('Find a Finance page')}</h2>
	<form class="flex flex-wrap gap-2" autocomplete="off" on:submit|preventDefault={() => search()}>
		<input
			type="text"
			aria-label={$i18n.t('Find a Finance page')}
			placeholder={$i18n.t('Search by task, page name or path')}
			class="min-w-0 flex-1 rounded-xl border border-gray-200 bg-transparent px-3 py-2 dark:border-gray-700"
			bind:value={query}
			on:input={() => {
				if (busy) return clear();
				window.clearTimeout(expiry);
				active = undefined;
				matches = null;
				notice = '';
			}}
			disabled={busy}
			autocomplete="off"
			spellcheck={false}
			maxlength="256"
			required
		/>
		<button
			type="submit"
			class="rounded-xl bg-gray-900 px-4 py-2 font-medium text-white disabled:opacity-40 dark:bg-white dark:text-gray-900"
			disabled={busy || !query.trim()}
		>
			{$i18n.t(busy ? 'Looking up pages…' : 'Search')}
		</button>
	</form>
	{#if notice}<p role="status">{$i18n.t(notice)}</p>{/if}
	{#if matches}
		{#if matches.status === 'clarify'}
			<p class="text-gray-500">{$i18n.t('Choose the page you need.')}</p>
		{/if}
		<ul
			class="divide-y divide-gray-100 rounded-2xl border border-gray-200 px-4 dark:divide-gray-800 dark:border-gray-800"
		>
			{#each matches.hits as hit}
				<li class="flex flex-wrap items-center justify-between gap-3 py-3">
					<div class="min-w-0 break-words">
						<p class="font-medium">{hit.labels[language]}</p>
						<code class="select-all break-all text-gray-500 dark:text-gray-400">{hit.entry}</code>
						{#if hit.guide}
							<p data-office-guide class="mt-1 max-w-prose text-sm leading-relaxed text-gray-600 dark:text-gray-300">
								{hit.guide[language]}
							</p>
						{/if}
					</div>
					<button
						type="button"
						class="rounded-xl border border-gray-200 px-3 py-2 hover:bg-gray-50 disabled:opacity-40 dark:border-gray-700 dark:hover:bg-gray-800"
						disabled={busy}
						on:click={() => search(hit)}
					>
						{$i18n.t('Copy page path')}
					</button>
				</li>
			{/each}
		</ul>
	{/if}
</section>
