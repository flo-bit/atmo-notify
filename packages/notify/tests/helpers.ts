import { createNotify, type Channel, type Notification, type Target } from '../src/index';
import { sqliteDatabase } from '../src/sqlite';

export const ALICE = 'did:plc:alice';
export const BOB = 'did:plc:bob';

export function fakeChannel() {
	const sent: Array<{ target: Target; notification: Notification }> = [];
	const state = { outcome: 'sent' as 'sent' | 'gone' | 'throw' };
	const channel: Channel = {
		async send(target, notification) {
			if (state.outcome === 'throw') throw new Error('push service down');
			if (state.outcome === 'sent') sent.push({ target, notification });
			return state.outcome;
		}
	};
	return { channel, sent, state };
}

export async function setup(
	options: { maxAttempts?: number; audience?: 'everyone' | 'enrolled' } = {}
) {
	const clock = { now: 1_700_000_000_000 };
	const push = fakeChannel();
	const db = sqliteDatabase();
	const notify = createNotify({
		db,
		now: () => clock.now,
		maxAttempts: options.maxAttempts,
		audience: options.audience,
		channels: { push: push.channel },
		categories: {
			reminder: { title: 'Reminders', channels: ['push'] },
			invite: { title: 'Invites', description: 'Someone invited you', channels: ['push'] },
			rsvp: { title: 'New RSVPs' }
		}
	});
	await notify.setup();
	return { notify, db, clock, push };
}
