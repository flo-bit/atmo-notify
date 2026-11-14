<script lang="ts">
	import { onMount } from 'svelte';
	import { Button, Checkbox } from '@atmo-dev/kit';
	import { createNotifyClient, type PushState } from '@atmo-dev/notify/client';
	import type { Notification, Preference } from '@atmo-dev/notify';

	const notify = createNotifyClient();

	let items = $state<Notification[]>([]);
	let cursor = $state<string | null>(null);
	let unread = $state(0);
	let preferences = $state<Preference[]>([]);
	let push = $state<PushState>('off');
	let busy = $state(false);
	let failure = $state('');

	const time = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

	async function guard(action: () => Promise<void>) {
		failure = '';
		try {
			await action();
		} catch (cause) {
			failure = cause instanceof Error ? cause.message : 'Something went wrong';
		}
	}

	async function refresh() {
		const page = await notify.inbox();
		({ items, cursor, unread } = page);
	}

	async function more() {
		const page = await notify.inbox({ cursor });
		items = [...items, ...page.items];
		cursor = page.cursor;
	}

	async function read(ids?: string[]) {
		({ unread } = await notify.markRead(ids));
		const now = Date.now();
		items = items.map((item) =>
			item.readAt === null && (!ids || ids.includes(item.id)) ? { ...item, readAt: now } : item
		);
	}

	async function togglePush() {
		busy = true;
		await guard(async () => {
			push = push === 'on' ? await notify.push.disable() : await notify.push.enable();
		});
		busy = false;
	}

	async function setPreference(preference: Preference, channels: string[] | 'off') {
		await guard(async () => {
			({ preferences } = await notify.setPreference(preference.category, channels));
		});
	}

	async function sample(category: string) {
		await guard(async () => {
			const response = await fetch('/api/demo', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ category })
			});
			if (!response.ok) throw new Error('Could not send');
			await refresh();
		});
	}

	onMount(() => {
		guard(async () => {
			await refresh();
			({ preferences } = await notify.preferences());
			push = await notify.push.sync();
		});
		// Pick up notifications that arrive while the page is open.
		const onFocus = () => guard(refresh);
		window.addEventListener('focus', onFocus);
		return () => window.removeEventListener('focus', onFocus);
	});
</script>

<svelte:head><title>Notifications</title></svelte:head>

<main class="mx-auto flex max-w-xl flex-col gap-10 px-4 py-10 text-base-950 dark:text-base-50">
	<section class="flex flex-col gap-3">
		<div class="flex items-center justify-between gap-4">
			<h1 class="text-lg font-semibold">
				Notifications
				{#if unread > 0}<span class="text-accent-700 dark:text-accent-300">({unread})</span>{/if}
			</h1>
			{#if unread > 0}
				<Button variant="ghost" size="sm" onclick={() => guard(() => read())}>Mark all read</Button>
			{/if}
		</div>

		{#if failure}
			<p role="alert" class="text-sm text-accent-700 dark:text-accent-300">{failure}</p>
		{/if}

		{#if items.length === 0}
			<p class="text-sm text-base-500">Nothing yet.</p>
		{:else}
			<ul class="divide-y divide-base-200 dark:divide-base-800">
				{#each items as item (item.id)}
					<li>
						<a
							href={item.uri ?? '/'}
							onclick={() => item.readAt === null && guard(() => read([item.id]))}
							class="flex items-start gap-3 py-3 no-underline"
						>
							<span
								class={[
									'mt-1.5 size-2 shrink-0 rounded-full',
									item.readAt === null ? 'bg-accent-500' : 'bg-transparent'
								]}
								aria-hidden="true"
							></span>
							<span class="flex min-w-0 flex-col">
								<span class={['text-sm', item.readAt === null && 'font-semibold']}>
									{item.title}{#if item.readAt === null}<span class="sr-only"> (unread)</span>{/if}
								</span>
								{#if item.body}
									<span class="text-sm text-base-600 dark:text-base-400">{item.body}</span>
								{/if}
								<time class="text-xs text-base-500" datetime={new Date(item.sendAt).toISOString()}>
									{time.format(item.sendAt)}
								</time>
							</span>
						</a>
					</li>
				{/each}
			</ul>
			{#if cursor}
				<Button variant="secondary" size="sm" class="self-start" onclick={() => guard(more)}>
					Show more
				</Button>
			{/if}
		{/if}
	</section>

	<section class="flex flex-col gap-3">
		<h2 class="text-sm font-semibold">Push</h2>
		{#if push === 'unsupported'}
			<p class="text-sm text-base-500">This browser does not support push notifications.</p>
		{:else if push === 'denied'}
			<p class="text-sm text-base-500">Notifications are blocked in your browser settings.</p>
		{:else}
			<Button class="self-start" variant={push === 'on' ? 'secondary' : 'primary'} loading={busy} onclick={togglePush}>
				{push === 'on' ? 'Turn off on this device' : 'Turn on on this device'}
			</Button>
		{/if}
	</section>

	<section class="flex flex-col gap-3">
		<h2 class="text-sm font-semibold">What to notify me about</h2>
		<table class="text-sm">
			<thead>
				<tr class="text-left text-xs text-base-500">
					<td></td>
					<th scope="col" class="w-16 pb-2 font-normal">Here</th>
					<th scope="col" class="w-16 pb-2 font-normal">Push</th>
				</tr>
			</thead>
			<tbody>
				{#each preferences as preference (preference.category)}
					<tr>
						<th scope="row" class="py-1.5 text-left font-normal">
							{preference.title}
							{#if preference.description}
								<span class="text-base-500">· {preference.description}</span>
							{/if}
						</th>
						<td>
							<Checkbox
								aria-label="{preference.title} here"
								checked={preference.enabled}
								onchange={(event) =>
									setPreference(preference, event.currentTarget.checked ? [] : 'off')}
							/>
						</td>
						<td>
							<Checkbox
								aria-label="{preference.title} as push"
								checked={preference.channels.includes('push')}
								disabled={!preference.enabled}
								onchange={(event) =>
									setPreference(preference, event.currentTarget.checked ? ['push'] : [])}
							/>
						</td>
					</tr>
				{/each}
			</tbody>
		</table>
	</section>

	<section class="flex flex-col gap-3">
		<h2 class="text-sm font-semibold">Send a sample</h2>
		<div class="flex flex-wrap gap-2">
			{#each preferences as preference (preference.category)}
				<Button variant="secondary" size="sm" onclick={() => sample(preference.category)}>
					{preference.title}
				</Button>
			{/each}
		</div>
	</section>
</main>
