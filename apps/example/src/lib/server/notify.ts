import { env } from 'cloudflare:workers';
import { createNotify, webPush } from '@atmo-dev/notify';

function create() {
	return createNotify({
		db: env.DB,
		categories: {
			reminder: { title: 'Event reminders', channels: ['push'] },
			change: { title: 'Event changes', channels: ['push'] },
			invite: { title: 'Invites', channels: ['push'] },
			rsvp: { title: 'New RSVPs', description: 'For events you host' }
		},
		channels: {
			push: webPush({
				publicKey: env.VAPID_PUBLIC_KEY,
				privateJwk: env.VAPID_PRIVATE_JWK,
				subject: env.VAPID_SUBJECT
			})
		}
	});
}

let notify: ReturnType<typeof create> | undefined;

/** The app's notification setup. Created on first use: bindings are unavailable at build time. */
export const getNotify = () => (notify ??= create());
