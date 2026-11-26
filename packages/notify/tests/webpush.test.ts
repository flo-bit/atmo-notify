import { describe, expect, it } from 'vitest';
import { base64UrlDecode, base64UrlEncode, isPushEndpoint, webPush } from '../src/webpush';
import type { Notification, Target } from '../src/types';

const utf8 = new TextEncoder();
type Bytes = Uint8Array<ArrayBuffer>;

async function hkdf(salt: Bytes, ikm: Bytes, info: Bytes, length: number) {
	const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
	return new Uint8Array(
		await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8)
	);
}

/** Independent RFC 8291 decryption, as a browser's push client would do it. */
async function decrypt(body: Bytes, privateKey: CryptoKey, publicKey: Bytes, auth: Bytes) {
	const salt = body.slice(0, 16);
	const keyLength = body[20]!;
	const serverKey = body.slice(21, 21 + keyLength);
	const ciphertext = body.slice(21 + keyLength);
	const peer = await crypto.subtle.importKey('raw', serverKey, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
	const secret = new Uint8Array(
		await crypto.subtle.deriveBits({ name: 'ECDH', public: peer }, privateKey, 256)
	);
	const info = new Uint8Array([...utf8.encode('WebPush: info\0'), ...publicKey, ...serverKey]);
	const ikm = await hkdf(auth, secret, info, 32);
	const cek = await hkdf(salt, ikm, utf8.encode('Content-Encoding: aes128gcm\0') as Bytes, 16);
	const nonce = await hkdf(salt, ikm, utf8.encode('Content-Encoding: nonce\0') as Bytes, 12);
	const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt']);
	const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, key, ciphertext));
	expect(plain.at(-1)).toBe(2);
	return new TextDecoder().decode(plain.slice(0, -1));
}

const notification: Notification = {
	id: 'n1',
	recipient: 'did:plc:alice',
	category: 'invite',
	key: 'k',
	title: 'Bob invited you 🎉',
	body: 'Friday',
	uri: '/e/1',
	subject: 'at://did:plc:bob/x/1',
	actors: [],
	createdAt: 0,
	sendAt: 0,
	readAt: null
};

async function fixture() {
	const vapid = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
	const browser = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
	const browserPublic = new Uint8Array(await crypto.subtle.exportKey('raw', browser.publicKey));
	const auth = crypto.getRandomValues(new Uint8Array(16));
	const target: Target = {
		id: 't1',
		did: 'did:plc:alice',
		channel: 'push',
		ref: 'https://fcm.googleapis.com/fcm/send/abc',
		label: null,
		config: { p256dh: base64UrlEncode(browserPublic), auth: base64UrlEncode(auth) },
		createdAt: 0
	};
	const calls: Array<{ url: string; init: RequestInit }> = [];
	const respond = { status: 201 };
	const channel = webPush({
		publicKey: base64UrlEncode(new Uint8Array(await crypto.subtle.exportKey('raw', vapid.publicKey))),
		privateJwk: JSON.stringify(await crypto.subtle.exportKey('jwk', vapid.privateKey)),
		subject: 'mailto:test@example.com',
		fetch: (async (url: string, init: RequestInit) => {
			calls.push({ url, init });
			return new Response(null, { status: respond.status });
		}) as typeof fetch
	});
	return { vapid, browser, browserPublic, auth, target, calls, respond, channel };
}

describe('webPush', () => {
	it('sends a payload the subscriber can decrypt, signed with VAPID', async () => {
		const f = await fixture();
		expect(await f.channel.send(f.target, notification)).toBe('sent');
		const { url, init } = f.calls[0]!;
		expect(url).toBe(f.target.ref);
		const headers = init.headers as Record<string, string>;
		expect(headers['Content-Encoding']).toBe('aes128gcm');

		const plaintext = await decrypt(init.body as Bytes, f.browser.privateKey, f.browserPublic, f.auth);
		expect(JSON.parse(plaintext)).toEqual({
			id: 'n1',
			category: 'invite',
			title: 'Bob invited you 🎉',
			body: 'Friday',
			uri: '/e/1'
		});

		const [, token] = /^vapid t=([^,]+), k=/.exec(headers.Authorization!)!;
		const [header, claims, signature] = token!.split('.') as [string, string, string];
		const valid = await crypto.subtle.verify(
			{ name: 'ECDSA', hash: 'SHA-256' },
			f.vapid.publicKey,
			base64UrlDecode(signature),
			utf8.encode(`${header}.${claims}`)
		);
		expect(valid).toBe(true);
		expect(JSON.parse(new TextDecoder().decode(base64UrlDecode(claims)))).toMatchObject({
			aud: 'https://fcm.googleapis.com',
			sub: 'mailto:test@example.com'
		});
	});

	it('caps provider TTL at the deadline and does not send expired payloads', async () => {
		const f = await fixture();
		const now = Date.now();
		expect(await f.channel.send(f.target, { ...notification, expiresAt: now + 5000 })).toBe('sent');
		const ttl = Number(new Headers(f.calls[0]?.init.headers).get('TTL'));
		expect(ttl).toBeGreaterThanOrEqual(0);
		expect(ttl).toBeLessThanOrEqual(5);
		expect(await f.channel.send(f.target, { ...notification, expiresAt: now })).toBe('skipped');
		expect(f.calls).toHaveLength(1);
	});

	it('reports expired subscriptions as gone and other failures as retryable', async () => {
		const f = await fixture();
		f.respond.status = 410;
		expect(await f.channel.send(f.target, notification)).toBe('gone');
		f.respond.status = 503;
		await expect(f.channel.send(f.target, notification)).rejects.toThrow('503');
		expect(await f.channel.send({ ...f.target, config: {} }, notification)).toBe('gone');
		expect(await f.channel.send({ ...f.target, ref: 'http://x' }, notification)).toBe('gone');
	});
});

describe('isPushEndpoint', () => {
	it('accepts only browser push services over https', () => {
		expect(isPushEndpoint('https://fcm.googleapis.com/fcm/send/x')).toBe(true);
		expect(isPushEndpoint('https://updates.push.services.mozilla.com/wpush/v2/x')).toBe(true);
		expect(isPushEndpoint('https://web.push.apple.com/x')).toBe(true);
		expect(isPushEndpoint('https://wns2-par02p.notify.windows.com/w/?token=x')).toBe(true);
		expect(isPushEndpoint('http://fcm.googleapis.com/x')).toBe(false);
		expect(isPushEndpoint('https://evilfcm.googleapis.com.example/x')).toBe(false);
		expect(isPushEndpoint('https://169.254.169.254/')).toBe(false);
		expect(isPushEndpoint('nope')).toBe(false);
	});
});
