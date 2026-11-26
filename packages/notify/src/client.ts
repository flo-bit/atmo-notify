// Browser client for the routes served by `createNotifyHandler`.
import type { InboxPage, Preference } from './types';

export type PushState = 'unsupported' | 'denied' | 'off' | 'on';

export interface NotifyClientOptions {
	/** Where the handler is mounted. Default `/api/notify`. */
	base?: string;
	fetch?: typeof fetch;
}

function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> {
	const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
	const binary = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
	const out = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
	return out;
}

export function createNotifyClient(options: NotifyClientOptions = {}) {
	const base = (options.base ?? '/api/notify').replace(/\/$/, '');
	const request = options.fetch ?? ((input, init) => fetch(input, init));

	async function call<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
		const response = await request(base + path, {
			method,
			signal,
			headers: body === undefined ? undefined : { 'content-type': 'application/json' },
			body: body === undefined ? undefined : JSON.stringify(body)
		});
		const data = (await response.json().catch(() => ({}))) as T & { error?: string };
		if (!response.ok) throw new Error(data.error ?? `Request failed: ${response.status}`);
		return data;
	}

	const pushSupported = () =>
		typeof navigator !== 'undefined' &&
		'serviceWorker' in navigator &&
		typeof window !== 'undefined' &&
		'PushManager' in window &&
		'Notification' in window;

	async function subscription(): Promise<PushSubscription | null> {
		// `ready` never resolves on a page without a registered worker.
		const registration = await navigator.serviceWorker.getRegistration();
		return registration ? registration.pushManager.getSubscription() : null;
	}

	return {
		inbox(query: { cursor?: string | null; limit?: number } = {}) {
			const params = new URLSearchParams();
			if (query.cursor) params.set('cursor', query.cursor);
			if (query.limit) params.set('limit', String(query.limit));
			const suffix = params.size ? `?${params}` : '';
			return call<InboxPage & { unread: number }>('GET', `/inbox${suffix}`);
		},
		/** Reads the badge count without enrolling or returning inbox items. */
		unread() {
			return call<{ unread: number }>('GET', '/unread');
		},
		/** Marks the given notifications read, or all of them when omitted. */
		markRead(ids?: string[]) {
			return call<{ unread: number }>('POST', '/read', { ids });
		},
		preferences() {
			return call<{ preferences: Preference[]; channels: string[] }>('GET', '/preferences');
		},
		/** Channels to use (empty = postbox only), `'off'` for nothing, `null` for the default. */
		setPreference(category: string, channels: string[] | 'off' | null) {
			return call<{ preferences: Preference[] }>('PUT', '/preferences', { category, channels });
		},
		push: {
			supported: pushSupported,
			/** Whether this browser currently receives push for the app. */
			async state(): Promise<PushState> {
				if (!pushSupported()) return 'unsupported';
				if (Notification.permission === 'denied') return 'denied';
				if (Notification.permission !== 'granted') return 'off';
				return (await subscription()) ? 'on' : 'off';
			},
			/**
			 * Asks for permission and subscribes this browser. Call it from a click
			 * handler; a service worker must already be registered.
			 */
			async enable(label?: string): Promise<PushState> {
				if (!pushSupported()) return 'unsupported';
				const permission = await Notification.requestPermission();
				if (permission !== 'granted') return permission === 'denied' ? 'denied' : 'off';
				const { publicKey } = await call<{ publicKey: string }>('GET', '/push');
				const registration = await navigator.serviceWorker.ready;
				const current = await registration.pushManager.subscribe({
					userVisibleOnly: true,
					applicationServerKey: base64UrlToBytes(publicKey)
				});
				await call('POST', '/push', { subscription: current.toJSON(), label });
				return 'on';
			},
			/**
			 * Re-registers an existing subscription with the signed-in account.
			 * Call on load so a browser follows whoever is signed in.
			 */
			async sync(): Promise<PushState> {
				if (!pushSupported() || Notification.permission !== 'granted') return this.state();
				const current = await subscription();
				if (!current) return 'off';
				await call('POST', '/push', { subscription: current.toJSON() });
				return 'on';
			},
			async disable(options: { signal?: AbortSignal } = {}): Promise<PushState> {
				if (!pushSupported()) return 'unsupported';
				const current = await subscription();
				if (current) {
					// Stop receiving messages locally even if the server is unreachable.
					const locallyDisabled = await current.unsubscribe().catch(() => false);
					await call('DELETE', '/push', { endpoint: current.endpoint }, options.signal).catch(() => {});
					if (!locallyDisabled && (await subscription())) throw new Error('Could not unsubscribe this device');
				}
				return 'off';
			}
		}
	};
}

export type NotifyClient = ReturnType<typeof createNotifyClient>;
