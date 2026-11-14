// Service worker side of web push. Types are structural so this file needs
// neither the DOM nor the WebWorker lib.
import type { PushPayload } from './webpush';

interface WindowClientLike {
	url: string;
	focus(): Promise<unknown>;
	navigate?(url: string): Promise<unknown>;
}

interface ExtendableEventLike {
	waitUntil(promise: Promise<unknown>): void;
}

interface ServiceWorkerScopeLike {
	location: { origin: string };
	registration: {
		showNotification(title: string, options?: Record<string, unknown>): Promise<void>;
	};
	clients: {
		matchAll(options: { type: 'window'; includeUncontrolled: boolean }): Promise<WindowClientLike[]>;
		openWindow(url: string): Promise<unknown>;
	};
	addEventListener(type: string, listener: (event: never) => void): void;
}

export interface PushHandlerOptions {
	/** Notification icon URL. */
	icon?: string;
	/** Monochrome badge URL (Android). */
	badge?: string;
	/** Opened when a notification has no link. Default `/`. */
	fallbackUrl?: string;
	/** Where the notify handler is mounted, to mark clicked items read. Default `/api/notify`. */
	base?: string;
}

/**
 * Shows incoming pushes and opens their link on click.
 *
 *   import { handlePush } from '@atmo-dev/notify/sw';
 *   handlePush(self);
 */
export function handlePush(scope: unknown, options: PushHandlerOptions = {}): void {
	const sw = scope as ServiceWorkerScopeLike;
	const base = (options.base ?? '/api/notify').replace(/\/$/, '');

	sw.addEventListener(
		'push',
		(event: ExtendableEventLike & { data: { json(): unknown } | null }) => {
			let payload: Partial<PushPayload> = {};
			try {
				payload = (event.data?.json() as Partial<PushPayload>) ?? {};
			} catch {
				// A push without a readable payload still has to show something.
			}
			event.waitUntil(
				sw.registration.showNotification(payload.title ?? 'New notification', {
					body: payload.body ?? undefined,
					icon: options.icon,
					badge: options.badge,
					tag: payload.id,
					data: { id: payload.id, uri: payload.uri }
				})
			);
		}
	);

	sw.addEventListener(
		'notificationclick',
		(
			event: ExtendableEventLike & {
				notification: { close(): void; data?: { id?: string; uri?: string | null } };
			}
		) => {
			event.notification.close();
			const { id, uri } = event.notification.data ?? {};
			let target: string;
			try {
				target = new URL(uri || options.fallbackUrl || '/', sw.location.origin).href;
			} catch {
				target = sw.location.origin;
			}
			event.waitUntil(
				(async () => {
					if (id) {
						await fetch(`${base}/read`, {
							method: 'POST',
							credentials: 'same-origin',
							headers: { 'content-type': 'application/json' },
							body: JSON.stringify({ ids: [id] })
						}).catch(() => undefined);
					}
					const windows = await sw.clients.matchAll({ type: 'window', includeUncontrolled: true });
					const existing = windows.find((client) => client.url.startsWith(sw.location.origin));
					if (existing) {
						await existing.focus();
						if (existing.url !== target) await existing.navigate?.(target);
						return;
					}
					await sw.clients.openWindow(target);
				})()
			);
		}
	);
}
