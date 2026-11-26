import { afterEach, expect, it, vi } from 'vitest';
import { createNotifyClient } from '../src/client';

afterEach(() => vi.unstubAllGlobals());

it('returns off rather than waiting forever when no service worker exists', async () => {
	vi.stubGlobal('window', { PushManager: {}, Notification: {} });
	vi.stubGlobal('Notification', { permission: 'granted' });
	vi.stubGlobal('navigator', { serviceWorker: {
		ready: new Promise(() => {}), getRegistration: vi.fn().mockResolvedValue(undefined)
	} });
	expect(await createNotifyClient().push.state()).toBe('off');
});

it.each([200, 503])('unsubscribes locally first even when server deletion returns %i', async (status) => {
	const calls: string[] = [];
	const subscription = { endpoint: 'https://fcm.googleapis.com/test', unsubscribe: async () => { calls.push('unsubscribe'); return true; } };
	vi.stubGlobal('window', { PushManager: {}, Notification: {} });
	vi.stubGlobal('navigator', { serviceWorker: {
		getRegistration: async () => ({ pushManager: { getSubscription: async () => subscription } })
	} });
	const request = vi.fn(async (_input: unknown, init?: RequestInit) => {
		calls.push(init?.method ?? 'GET');
		return new Response('{}', { status });
	}) as unknown as typeof fetch;
	expect(await createNotifyClient({ fetch: request }).push.disable()).toBe('off');
	expect(calls).toEqual(['unsubscribe', 'DELETE']);
});
