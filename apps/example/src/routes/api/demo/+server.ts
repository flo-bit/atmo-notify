import { waitUntil } from 'cloudflare:workers';
import { error, json } from '@sveltejs/kit';
import { getNotify } from '#lib/server/notify.js';
import type { RequestHandler } from './$types';

const samples = {
	reminder: { title: 'Starts in an hour', body: 'Atmosphere meetup, Vienna' },
	change: { title: 'Atmosphere meetup moved', body: 'Now Friday at 19:00' },
	invite: { title: 'Mira invited you', body: 'Atmosphere meetup, Vienna' },
	rsvp: { title: 'Jonas is going', body: 'Atmosphere meetup, Vienna' }
} as const;

/** Sends the demo account a sample notification. */
export const POST: RequestHandler = async ({ request, locals }) => {
	if (!locals.did) error(401);
	const { category } = (await request.json()) as { category: keyof typeof samples };
	if (!Object.hasOwn(samples, category)) error(400);

	const notify = getNotify();
	await notify.send({ recipient: locals.did, category, uri: '/', ...samples[category] });
	// Deliver right away; a cron run of `notify.deliver()` covers retries and
	// scheduled notifications.
	waitUntil(notify.deliver());
	return json({});
};
