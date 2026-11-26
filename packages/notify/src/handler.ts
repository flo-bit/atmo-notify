import type { Notify } from './notify';
import { isPushEndpoint, PUSH_SERVICE_HOSTS } from './webpush';

export interface NotifyHandlerOptions {
	/** Path the handler is mounted at. Default `/api/notify`. */
	base?: string;
	/** VAPID public key handed to browsers. Omit to disable the push routes. */
	vapidPublicKey?: string;
	/** Push service hosts accepted for subscriptions. */
	pushHosts?: readonly string[];
}

const json = (data: unknown, status = 200) =>
	new Response(JSON.stringify(data), {
		status,
		headers: { 'content-type': 'application/json', 'cache-control': 'private, no-store' }
	});

const error = (status: number, message: string) => json({ error: message }, status);

/**
 * HTTP API for the signed-in user's postbox, preferences and push subscriptions.
 * Pass the DID from your own session; `null` answers 401.
 *
 *   GET    /inbox?cursor=&limit=   → { items, cursor, unread }
 *   POST   /read { ids? }          → { unread }
 *   GET    /preferences            → { preferences, channels }
 *   PUT    /preferences { category, channels: string[] | 'off' | null }
 *   GET    /push                   → { publicKey }
 *   POST   /push { subscription, label? }
 *   DELETE /push { endpoint }
 */
export function createNotifyHandler(notify: Notify<string>, options: NotifyHandlerOptions = {}) {
	const base = (options.base ?? '/api/notify').replace(/\/$/, '');
	const hosts = options.pushHosts ?? PUSH_SERVICE_HOSTS;

	return async function handle(request: Request, did: string | null): Promise<Response> {
		const url = new URL(request.url);
		if (!url.pathname.startsWith(`${base}/`)) return error(404, 'Not found');
		const route = `${request.method} ${url.pathname.slice(base.length)}`;
		if (!did) return error(401, 'Sign in required');

		let body: Record<string, unknown> = {};
		if (request.method !== 'GET') {
			// A JSON content type forces a preflight for cross-site requests.
			const origin = request.headers.get('origin');
			if (
				!request.headers.get('content-type')?.startsWith('application/json') ||
				(origin !== null && origin !== url.origin)
			) {
				return error(403, 'Forbidden');
			}
			try {
				const parsed: unknown = await request.json();
				if (typeof parsed !== 'object' || parsed === null) throw new Error();
				body = parsed as Record<string, unknown>;
			} catch {
				return error(400, 'Invalid JSON');
			}
		}

		try {
			switch (route) {
				case 'GET /inbox': {
					const limit = Number(url.searchParams.get('limit')) || undefined;
					await notify.enroll(did);
					const [page, unread] = await Promise.all([
						notify.list(did, { cursor: url.searchParams.get('cursor'), limit }),
						notify.unreadCount(did)
					]);
					return json({ ...page, unread });
				}
				case 'GET /unread':
					return json({ unread: await notify.unreadCount(did) });
				case 'POST /read': {
					const ids = body.ids;
					if (ids !== undefined && !(Array.isArray(ids) && ids.every((id) => typeof id === 'string'))) {
						return error(400, 'ids must be strings');
					}
					await notify.markRead(did, ids as string[] | undefined);
					return json({ unread: await notify.unreadCount(did) });
				}
				case 'GET /preferences':
					return json({
						preferences: await notify.getPreferences(did),
						channels: Object.keys(notify.channels)
					});
				case 'PUT /preferences': {
					const { category, channels } = body;
					if (
						typeof category !== 'string' ||
						!(
							channels === null ||
							channels === 'off' ||
							(Array.isArray(channels) && channels.every((c) => typeof c === 'string'))
						)
					) {
						return error(400, 'category and channels are required');
					}
					await notify.setPreference(did, category, channels as string[] | 'off' | null);
					return json({ preferences: await notify.getPreferences(did) });
				}
				case 'GET /push':
					if (!options.vapidPublicKey) return error(404, 'Not found');
					return json({ publicKey: options.vapidPublicKey });
				case 'POST /push': {
					if (!options.vapidPublicKey) return error(404, 'Not found');
					const subscription = body.subscription as
						| { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } }
						| undefined;
					const endpoint = subscription?.endpoint;
					const p256dh = subscription?.keys?.p256dh;
					const auth = subscription?.keys?.auth;
					if (
						typeof endpoint !== 'string' ||
						typeof p256dh !== 'string' ||
						typeof auth !== 'string' ||
						endpoint.length > 2048 ||
						!isPushEndpoint(endpoint, hosts)
					) {
						return error(400, 'Invalid push subscription');
					}
					const label = typeof body.label === 'string' ? body.label.slice(0, 100) : undefined;
					const target = await notify.addTarget(did, {
						channel: 'push',
						ref: endpoint,
						label,
						config: { p256dh, auth }
					});
					return json({ id: target.id });
				}
				case 'DELETE /push': {
					if (typeof body.endpoint !== 'string') return error(400, 'endpoint is required');
					await notify.removeTarget(did, { channel: 'push', ref: body.endpoint });
					return json({});
				}
				default:
					return error(404, 'Not found');
			}
		} catch (cause) {
			if (cause instanceof TypeError) return error(400, cause.message);
			throw cause;
		}
	};
}
