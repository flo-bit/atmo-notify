import { expect, it, vi } from 'vitest';
import { handlePush } from '../src/sw';

it.each([false, true])('preserves drafts and only focuses an exact destination match (%s)', async (matchingTab) => {
	const origin = 'https://example.test';
	const target = `${origin}/event/walk`;
	const draft = { url: `${origin}/create`, focus: vi.fn(), navigate: vi.fn() };
	const event = { url: target, focus: vi.fn() };
	const openWindow = vi.fn();
	const handlers = new Map<string, (event: unknown) => void>();
	handlePush({
		location: { origin },
		clients: { matchAll: async () => [draft, ...(matchingTab ? [event] : [])], openWindow },
		addEventListener: (name: string, callback: (event: unknown) => void) => handlers.set(name, callback)
	});
	let completion: Promise<unknown> | undefined;
	handlers.get('notificationclick')!({
		notification: { close: vi.fn(), data: { uri: '/event/walk' } },
		waitUntil: (work: Promise<unknown>) => { completion = work; }
	});
	expect(completion).toBeInstanceOf(Promise);
	await completion;
	expect(draft.focus).not.toHaveBeenCalled();
	expect(draft.navigate).not.toHaveBeenCalled();
	if (matchingTab) expect(event.focus).toHaveBeenCalledOnce();
	else expect(openWindow).toHaveBeenCalledWith(target);
});
