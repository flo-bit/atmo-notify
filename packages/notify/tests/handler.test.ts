import { describe, expect, it } from 'vitest';
import { createNotifyHandler } from '../src/handler';
import { notifyDelivery } from '../src/contrail';
import { ALICE, BOB, setup } from './helpers';

const origin = 'https://app.example';

async function api() {
	const context = await setup();
	const handle = createNotifyHandler(context.notify, { vapidPublicKey: 'PUBLIC' });
	const call = async (method: string, path: string, body?: unknown, did: string | null = ALICE, headers: Record<string, string> = {}) => {
		const response = await handle(
			new Request(`${origin}/api/notify${path}`, {
				method,
				headers: body === undefined ? headers : { 'content-type': 'application/json', origin, ...headers },
				body: body === undefined ? undefined : JSON.stringify(body)
			}),
			did
		);
		return { status: response.status, data: (await response.json()) as any };
	};
	return { ...context, call };
}

const subscription = {
	endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
	keys: { p256dh: 'p', auth: 'a' }
};

describe('handler', () => {
	it('requires a session', async () => {
		const { call } = await api();
		expect((await call('GET', '/inbox', undefined, null)).status).toBe(401);
	});

	it('serves the postbox and marks read', async () => {
		const { call, notify } = await api();
		await notify.send({ recipient: ALICE, category: 'rsvp', title: 'one' });
		await notify.send({ recipient: BOB, category: 'rsvp', title: 'not yours' });
		const inbox = await call('GET', '/inbox');
		expect([...(await notify.enrolled([ALICE, BOB]))]).toEqual([ALICE]);
		expect(inbox.data.unread).toBe(1);
		expect(inbox.data.items.map((n: any) => n.title)).toEqual(['one']);
		expect((await call('POST', '/read', { ids: [inbox.data.items[0].id] })).data.unread).toBe(0);
		expect((await call('POST', '/read', { ids: 'x' })).status).toBe(400);
	});

	it('rejects cross-site and non-JSON writes', async () => {
		const { call } = await api();
		expect((await call('POST', '/read', {}, ALICE, { origin: 'https://evil.example' })).status).toBe(403);
		expect((await call('POST', '/read', {}, ALICE, { 'content-type': 'text/plain' })).status).toBe(403);
	});

	it('manages preferences', async () => {
		const { call } = await api();
		const initial = await call('GET', '/preferences');
		expect(initial.data.channels).toEqual(['push']);
		expect(initial.data.preferences).toHaveLength(3);
		const updated = await call('PUT', '/preferences', { category: 'rsvp', channels: ['push'] });
		expect(updated.data.preferences.find((p: any) => p.category === 'rsvp').channels).toEqual(['push']);
		const off = await call('PUT', '/preferences', { category: 'rsvp', channels: 'off' });
		expect(off.data.preferences.find((p: any) => p.category === 'rsvp').enabled).toBe(false);
		expect((await call('PUT', '/preferences', { category: 'nope', channels: [] })).status).toBe(400);
		expect((await call('PUT', '/preferences', { category: 'rsvp', channels: ['sms'] })).status).toBe(400);
	});

	it('registers and removes push subscriptions', async () => {
		const { call, notify } = await api();
		expect((await call('GET', '/push')).data.publicKey).toBe('PUBLIC');
		expect((await call('POST', '/push', { subscription, label: 'Laptop' })).status).toBe(200);
		expect(await notify.listTargets(ALICE)).toMatchObject([
			{ channel: 'push', ref: subscription.endpoint, label: 'Laptop', config: { p256dh: 'p', auth: 'a' } }
		]);
		const internal = { ...subscription, endpoint: 'https://internal.example/hook' };
		expect((await call('POST', '/push', { subscription: internal })).status).toBe(400);
		expect((await call('DELETE', '/push', { endpoint: subscription.endpoint })).status).toBe(200);
		expect(await notify.listTargets(ALICE)).toHaveLength(0);
	});
});

describe('notifyDelivery', () => {
	it('maps record changes to notifications and stays idempotent', async () => {
		const { notify, push } = await setup();
		await notify.addTarget(ALICE, { channel: 'push', ref: 'https://fcm.googleapis.com/x', config: {} });
		const deleted: string[] = [];
		const deliver = notifyDelivery(notify, {
			'x.rsvp': (event) => {
				if (event.value === null) {
					deleted.push(event.uri);
					return;
				}
				return [{ recipient: ALICE, category: 'invite', title: 'New RSVP', key: `rsvp:${event.uri}` }];
			}
		});
		const batch = {
			currentRecords: [
				{ uri: 'at://did:plc:bob/x.rsvp/1', did: BOB, collection: 'x.rsvp', rkey: '1', value: {} },
				{ uri: 'at://did:plc:bob/x.other/1', did: BOB, collection: 'x.other', rkey: '1', value: {} }
			],
			absentUris: ['at://did:plc:bob/x.rsvp/2']
		};
		await deliver(batch, undefined);
		await deliver(batch, undefined);
		expect((await notify.list(ALICE)).items).toHaveLength(1);
		expect(push.sent).toHaveLength(1);
		expect(deleted).toEqual(['at://did:plc:bob/x.rsvp/2', 'at://did:plc:bob/x.rsvp/2']);
	});
});
