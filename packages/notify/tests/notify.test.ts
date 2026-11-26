import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { schema } from '../src/index';
import { ALICE, BOB, setup } from './helpers';

const target = { channel: 'push', ref: 'https://fcm.googleapis.com/fcm/send/a', config: {} };

describe('send', () => {
	it('records a notification in the postbox', async () => {
		const { notify } = await setup();
		const { id, created } = await notify.send({
			recipient: ALICE,
			category: 'invite',
			title: 'Bob invited you',
			uri: '/e/1',
			subject: 'at://did:plc:bob/x.invite/1',
			actors: [{ did: BOB, handle: 'bob.test' }]
		});
		expect(created).toBe(true);
		const page = await notify.list(ALICE);
		expect(page.items).toHaveLength(1);
		expect(page.items[0]).toMatchObject({
			id,
			title: 'Bob invited you',
			uri: '/e/1',
			readAt: null,
			actors: [{ did: BOB, handle: 'bob.test' }]
		});
		expect((await notify.list(BOB)).items).toHaveLength(0);
	});

	it('ignores a repeated key for the same recipient only', async () => {
		const { notify } = await setup();
		const first = await notify.send({ recipient: ALICE, category: 'rsvp', title: 'A', key: 'k' });
		const again = await notify.send({ recipient: ALICE, category: 'rsvp', title: 'B', key: 'k' });
		const other = await notify.send({ recipient: BOB, category: 'rsvp', title: 'A', key: 'k' });
		expect(again).toEqual({ id: first.id, created: false });
		expect(other.created).toBe(true);
		expect((await notify.list(ALICE)).items.map((n) => n.title)).toEqual(['A']);
	});

	it('rejects bad input', async () => {
		const { notify } = await setup();
		const base = { recipient: ALICE, category: 'rsvp' as const, title: 'x' };
		await expect(notify.send({ ...base, uri: 'javascript:alert(1)' })).rejects.toThrow(TypeError);
		await expect(notify.send({ ...base, uri: '//evil.example' })).rejects.toThrow(TypeError);
		await expect(notify.send({ ...base, recipient: 'alice' })).rejects.toThrow(TypeError);
		await expect(notify.send({ ...base, category: 'nope' as never })).rejects.toThrow(TypeError);
		await expect(notify.send({ ...base, title: '' })).rejects.toThrow(TypeError);
	});

	it('holds scheduled notifications back until due', async () => {
		const { notify, clock, push } = await setup();
		await notify.addTarget(ALICE, target);
		await notify.send({
			recipient: ALICE,
			category: 'reminder',
			title: 'Starts in an hour',
			key: 'reminder:1',
			sendAt: clock.now + 60_000
		});
		expect((await notify.list(ALICE)).items).toHaveLength(0);
		expect(await notify.unreadCount(ALICE)).toBe(0);
		await notify.deliver();
		expect(push.sent).toHaveLength(0);

		clock.now += 60_000;
		expect(await notify.unreadCount(ALICE)).toBe(1);
		expect(await notify.deliver()).toMatchObject({ sent: 1 });
		expect(push.sent).toHaveLength(1);
	});

	it('cancels by key', async () => {
		const { notify, clock, push } = await setup();
		await notify.addTarget(ALICE, target);
		await notify.send({ recipient: ALICE, category: 'reminder', title: 'x', key: 'k', sendAt: clock.now + 10 });
		expect(await notify.cancel(ALICE, 'k')).toBe(true);
		expect(await notify.cancel(ALICE, 'k')).toBe(false);
		clock.now += 10;
		await notify.deliver();
		expect(push.sent).toHaveLength(0);
	});
});

describe('postbox', () => {
	it('pages newest first and tracks read state', async () => {
		const { notify, clock } = await setup();
		for (let i = 0; i < 5; i++) {
			clock.now += 1;
			await notify.send({ recipient: ALICE, category: 'rsvp', title: `n${i}` });
		}
		const first = await notify.list(ALICE, { limit: 2 });
		expect(first.items.map((n) => n.title)).toEqual(['n4', 'n3']);
		const second = await notify.list(ALICE, { limit: 2, cursor: first.cursor });
		expect(second.items.map((n) => n.title)).toEqual(['n2', 'n1']);
		const third = await notify.list(ALICE, { limit: 2, cursor: second.cursor });
		expect(third.items.map((n) => n.title)).toEqual(['n0']);
		expect(third.cursor).toBeNull();

		await notify.markRead(ALICE, [first.items[0]!.id]);
		expect(await notify.unreadCount(ALICE)).toBe(4);
		// Another account cannot mark it.
		await notify.markRead(BOB, [first.items[1]!.id]);
		expect(await notify.unreadCount(ALICE)).toBe(4);
		expect((await notify.list(ALICE, { unreadOnly: true })).items).toHaveLength(4);
		await notify.markRead(ALICE);
		expect(await notify.unreadCount(ALICE)).toBe(0);
	});
});

describe('delivery', () => {
	it('uses the attempt budget for targets, not inbox-only or expired notifications', async () => {
		const { notify, clock, push } = await setup();
		await notify.addTarget(ALICE, target);
		await notify.send({ recipient: ALICE, category: 'rsvp', title: 'Inbox only' });
		await notify.send({ recipient: ALICE, category: 'reminder', title: 'Expired', expiresAt: clock.now + 1 });
		clock.now += 1;
		await notify.send({ recipient: ALICE, category: 'reminder', title: 'Still due', expiresAt: clock.now + 1000 });
		expect(await notify.deliver({ limit: 1 })).toMatchObject({ sent: 1 });
		expect(push.sent.map((s) => s.notification.title)).toEqual(['Still due']);
		expect((await notify.list(ALICE)).items).toHaveLength(3);
	});

	it('attempts time-sensitive delivery before an older non-expiring push', async () => {
		const { notify, clock, push } = await setup();
		await notify.addTarget(ALICE, target);
		await notify.send({ recipient: ALICE, category: 'invite', title: 'Regular' });
		clock.now++;
		await notify.send({ recipient: ALICE, category: 'reminder', title: 'Urgent', expiresAt: clock.now + 5000 });
		await notify.deliver({ limit: 1 });
		expect(push.sent.map((s) => s.notification.title)).toEqual(['Urgent']);
		await notify.deliver({ limit: 1 });
		expect(push.sent.map((s) => s.notification.title)).toEqual(['Urgent', 'Regular']);
	});

	it('does not retry a reminder at or after its deadline', async () => {
		const { notify, clock, push } = await setup();
		await notify.addTarget(ALICE, target);
		await notify.send({ recipient: ALICE, category: 'reminder', title: 'Upcoming', expiresAt: clock.now + 60_000 });
		push.state.outcome = 'throw';
		expect(await notify.deliver()).toMatchObject({ retried: 1 });
		clock.now += 60_000;
		push.state.outcome = 'sent';
		expect(await notify.deliver({ limit: 1 })).toMatchObject({ sent: 0 });
		expect(push.sent).toHaveLength(0);
	});
	it('never sends a previous account’s pending delivery to a reassigned device', async () => {
		const { notify, push, clock } = await setup();
		await notify.addTarget(ALICE, target);
		await notify.send({ recipient: ALICE, category: 'invite', title: 'Private for Alice' });
		push.state.outcome = 'throw';
		await notify.deliver();
		await notify.addTarget(BOB, target);
		clock.now += 60_000;
		push.state.outcome = 'sent';
		await notify.deliver();
		expect(push.sent).toEqual([]);
	});

	it('honors channel changes even for retries already in the outbox', async () => {
		const { notify, push, clock } = await setup();
		await notify.addTarget(ALICE, target);
		await notify.send({ recipient: ALICE, category: 'invite', title: 'A' });
		push.state.outcome = 'throw';
		await notify.deliver();
		await notify.setPreference(ALICE, 'invite', []);
		clock.now += 60_000;
		push.state.outcome = 'sent';
		await notify.deliver();
		expect(push.sent).toEqual([]);
	});

	it('delivers to every target once', async () => {
		const { notify, push } = await setup();
		await notify.addTarget(ALICE, target);
		await notify.addTarget(ALICE, { ...target, ref: 'https://fcm.googleapis.com/fcm/send/b' });
		await notify.addTarget(BOB, { ...target, ref: 'https://fcm.googleapis.com/fcm/send/c' });
		await notify.send({ recipient: ALICE, category: 'invite', title: 'Hi' });
		const [a, b] = await Promise.all([notify.deliver(), notify.deliver()]);
		expect(a.sent + b.sent).toBe(2);
		expect(await notify.deliver()).toMatchObject({ sent: 0 });
		expect(push.sent.map((s) => s.target.did)).toEqual([ALICE, ALICE]);
	});

	it('follows category defaults and user preferences', async () => {
		const { notify, push } = await setup();
		await notify.addTarget(ALICE, target);
		await notify.send({ recipient: ALICE, category: 'rsvp', title: 'postbox only' });
		await notify.deliver();
		expect(push.sent).toHaveLength(0);

		await notify.setPreference(ALICE, 'rsvp', ['push']);
		await notify.setPreference(ALICE, 'invite', []);
		await notify.send({ recipient: ALICE, category: 'rsvp', title: 'now pushed' });
		await notify.send({ recipient: ALICE, category: 'invite', title: 'muted' });
		await notify.deliver();
		expect(push.sent.map((s) => s.notification.title)).toEqual(['now pushed']);
		expect((await notify.list(ALICE)).items).toHaveLength(3);

		await notify.setPreference(ALICE, 'invite', null);
		const preferences = await notify.getPreferences(ALICE);
		expect(preferences.find((p) => p.category === 'invite')).toMatchObject({
			channels: ['push'],
			isDefault: true,
			description: 'Someone invited you'
		});
		expect(preferences.find((p) => p.category === 'rsvp')).toMatchObject({
			channels: ['push'],
			isDefault: false
		});
		await expect(notify.setPreference(ALICE, 'rsvp', ['sms'])).rejects.toThrow(TypeError);
	});

	it('records nothing for a category the user turned off', async () => {
		const { notify, push } = await setup();
		await notify.addTarget(ALICE, target);
		await notify.setPreference(ALICE, 'invite', 'off');
		const results = await notify.sendMany([
			{ recipient: ALICE, category: 'invite', title: 'off' },
			{ recipient: BOB, category: 'invite', title: 'on' },
			{ recipient: ALICE, category: 'reminder', title: 'other category' }
		]);
		expect(results.map((r) => r.created)).toEqual([false, true, true]);
		expect(results[0]!.id).toBeNull();
		await notify.deliver();
		expect((await notify.list(ALICE)).items.map((n) => n.title)).toEqual(['other category']);
		expect((await notify.list(BOB)).items).toHaveLength(1);
		expect(push.sent.map((s) => s.notification.title)).toEqual(['other category']);
		expect((await notify.getPreferences(ALICE)).find((p) => p.category === 'invite')).toMatchObject({
			enabled: false,
			channels: [],
			isDefault: false
		});

		await notify.setPreference(ALICE, 'invite', null);
		expect((await notify.send({ recipient: ALICE, category: 'invite', title: 'back' })).created).toBe(true);
	});

	it('notifies only enrolled people when the audience is enrolled', async () => {
		const { notify } = await setup({ audience: 'enrolled' });
		await notify.enroll(ALICE);
		await notify.enroll(ALICE);
		const results = await notify.sendMany([
			{ recipient: ALICE, category: 'rsvp', title: 'a' },
			{ recipient: BOB, category: 'rsvp', title: 'b' }
		]);
		expect(results.map((r) => r.created)).toEqual([true, false]);
		expect((await notify.list(BOB)).items).toHaveLength(0);
		expect([...(await notify.enrolled([ALICE, BOB]))]).toEqual([ALICE]);
	});

	it('retries with backoff, then gives up', async () => {
		const { notify, push, clock } = await setup({ maxAttempts: 2 });
		await notify.addTarget(ALICE, target);
		await notify.send({ recipient: ALICE, category: 'invite', title: 'Hi' });
		push.state.outcome = 'throw';
		expect(await notify.deliver()).toMatchObject({ retried: 1 });
		expect(await notify.deliver()).toMatchObject({ retried: 0, failed: 0 });
		clock.now += 60_000;
		expect(await notify.deliver()).toMatchObject({ failed: 1 });
		push.state.outcome = 'sent';
		clock.now += 24 * 60 * 60_000;
		expect(await notify.deliver()).toMatchObject({ sent: 0 });
	});

	it('recovers after a failure', async () => {
		const { notify, push, clock } = await setup();
		await notify.addTarget(ALICE, target);
		await notify.send({ recipient: ALICE, category: 'invite', title: 'Hi' });
		push.state.outcome = 'throw';
		await notify.deliver();
		push.state.outcome = 'sent';
		clock.now += 60_000;
		expect(await notify.deliver()).toMatchObject({ sent: 1 });
	});

	it('removes dead targets', async () => {
		const { notify, push } = await setup();
		await notify.addTarget(ALICE, target);
		await notify.send({ recipient: ALICE, category: 'invite', title: 'Hi' });
		push.state.outcome = 'gone';
		expect(await notify.deliver()).toMatchObject({ gone: 1 });
		expect(await notify.listTargets(ALICE)).toHaveLength(0);
	});

	it('skips notifications already read or too late', async () => {
		const { notify, push, clock } = await setup();
		await notify.addTarget(ALICE, target);
		await notify.send({ recipient: ALICE, category: 'invite', title: 'read' });
		await notify.markRead(ALICE);
		expect(await notify.deliver()).toMatchObject({ sent: 0 });

		await notify.send({ recipient: ALICE, category: 'invite', title: 'late' });
		clock.now += 25 * 60 * 60_000;
		expect(await notify.deliver()).toMatchObject({ sent: 0 });
		expect(push.sent).toHaveLength(0);
	});

	it('moves a subscription to whoever registers it last', async () => {
		const { notify, push } = await setup();
		await notify.addTarget(ALICE, { ...target, label: 'Laptop' });
		const moved = await notify.addTarget(BOB, target);
		expect(moved).toMatchObject({ did: BOB, label: 'Laptop' });
		expect(await notify.listTargets(ALICE)).toHaveLength(0);
		await notify.send({ recipient: ALICE, category: 'invite', title: 'Hi' });
		await notify.deliver();
		expect(push.sent).toHaveLength(0);
		expect(await notify.removeTarget(ALICE, { id: moved.id })).toBe(false);
		expect(await notify.removeTarget(BOB, { channel: 'push', ref: target.ref })).toBe(true);
	});
});

describe('track', () => {
	it('returns the previous value', async () => {
		const { notify } = await setup();
		expect(await notify.track('event:1', 'a')).toBeNull();
		expect(await notify.track('event:1', 'a')).toBe('a');
		expect(await notify.track('event:1', 'b')).toBe('a');
		expect(await notify.track('event:1', 'b')).toBe('b');
		expect(await notify.track('event:1', 'z', { ifNew: true })).toBe('b');
		expect(await notify.peek('event:1')).toBe('b');
		expect(await notify.peek('missing')).toBeNull();
		expect(await notify.track('event:2', 'first', { ifNew: true })).toBeNull();
		expect(await notify.peek('event:2')).toBe('first');
		await notify.untrack('event:1');
		expect(await notify.track('event:1', 'c')).toBeNull();
	});
});

describe('prune', () => {
	it('drops old notifications', async () => {
		const { notify, clock } = await setup();
		await notify.send({ recipient: ALICE, category: 'rsvp', title: 'old' });
		clock.now += 1000;
		await notify.send({ recipient: ALICE, category: 'rsvp', title: 'new' });
		await notify.prune(clock.now);
		expect((await notify.list(ALICE)).items.map((n) => n.title)).toEqual(['new']);
	});
});

describe('schema', () => {
	it('matches the shipped migration', () => {
		const normalize = (sql: string) =>
			sql
				.replace(/--.*$/gm, '')
				.split(';')
				.map((statement) => statement.replace(/\s+/g, ' ').trim())
				.filter(Boolean);
		const migration = readFileSync(new URL('../migrations/0001_notify.sql', import.meta.url), 'utf8');
		expect(normalize(migration)).toEqual(normalize(schema.join(';')));
	});
});
