import { env } from 'cloudflare:workers';
import { createNotifyHandler } from '@atmo-dev/notify/handler';
import { getNotify } from '#lib/server/notify.js';
import type { RequestHandler } from './$types';

export const fallback: RequestHandler = ({ request, locals }) =>
	createNotifyHandler(getNotify(), { vapidPublicKey: env.VAPID_PUBLIC_KEY })(request, locals.did);
