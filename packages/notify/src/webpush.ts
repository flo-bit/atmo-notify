// Web Push: RFC 8291 message encryption (aes128gcm) and RFC 8292 VAPID.
// WebCrypto only, so it runs on Cloudflare Workers and Node alike.
import type { Channel, Notification } from './types';

type Bytes = Uint8Array<ArrayBuffer>;

export function base64UrlEncode(bytes: Uint8Array): string {
	let binary = '';
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64UrlDecode(value: string): Bytes {
	const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
	const binary = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
	const out = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
	return out;
}

const encoder = new TextEncoder();
const utf8 = (value: string): Bytes => encoder.encode(value) as Bytes;

function concat(...parts: Uint8Array[]): Bytes {
	const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.length;
	}
	return out;
}

async function hkdf(salt: Bytes, ikm: Bytes, info: Bytes, length: number): Promise<Bytes> {
	const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
	const bits = await crypto.subtle.deriveBits(
		{ name: 'HKDF', hash: 'SHA-256', salt, info },
		key,
		length * 8
	);
	return new Uint8Array(bits);
}

/** Encrypts `plaintext` for a subscription; returns the full aes128gcm body. */
export async function encryptPayload(
	subscriptionPublicKey: Bytes,
	authSecret: Bytes,
	plaintext: Bytes
): Promise<Bytes> {
	const pair = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
		'deriveBits'
	])) as CryptoKeyPair;
	const serverPublicKey = new Uint8Array(
		(await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer
	);
	const peer = await crypto.subtle.importKey(
		'raw',
		subscriptionPublicKey,
		{ name: 'ECDH', namedCurve: 'P-256' },
		false,
		[]
	);
	const secret = new Uint8Array(
		await crypto.subtle.deriveBits(
			// workerd and browsers use `public`; some type packages name it differently.
			{ name: 'ECDH', public: peer } as unknown as AlgorithmIdentifier,
			pair.privateKey,
			256
		)
	);

	const ikm = await hkdf(
		authSecret,
		secret,
		concat(utf8('WebPush: info\0'), subscriptionPublicKey, serverPublicKey),
		32
	);
	const salt = crypto.getRandomValues(new Uint8Array(16));
	const contentKey = await hkdf(salt, ikm, utf8('Content-Encoding: aes128gcm\0'), 16);
	const nonce = await hkdf(salt, ikm, utf8('Content-Encoding: nonce\0'), 12);

	const key = await crypto.subtle.importKey('raw', contentKey, 'AES-GCM', false, ['encrypt']);
	const ciphertext = new Uint8Array(
		await crypto.subtle.encrypt(
			{ name: 'AES-GCM', iv: nonce, tagLength: 128 },
			key,
			// One record: the plaintext followed by the last-record delimiter.
			concat(plaintext, Uint8Array.of(0x02))
		)
	);

	const recordSize = new Uint8Array(4);
	new DataView(recordSize.buffer).setUint32(0, 4096, false);
	return concat(salt, recordSize, Uint8Array.of(serverPublicKey.length), serverPublicKey, ciphertext);
}

export interface VapidKeys {
	/** Base64url uncompressed P-256 point; also the browser's applicationServerKey. */
	publicKey: string;
	/** Private key as a JWK object or its JSON string. Keep it secret. */
	privateJwk: JsonWebKey | string;
	/** Contact for push services: a `mailto:` or `https:` URL. */
	subject: string;
}

export async function vapidAuthorization(
	endpoint: string,
	keys: VapidKeys,
	now = Date.now()
): Promise<string> {
	const jwk = typeof keys.privateJwk === 'string' ? JSON.parse(keys.privateJwk) : keys.privateJwk;
	const key = await crypto.subtle.importKey(
		'jwk',
		jwk as JsonWebKey,
		{ name: 'ECDSA', namedCurve: 'P-256' },
		false,
		['sign']
	);
	const header = base64UrlEncode(utf8(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
	const claims = base64UrlEncode(
		utf8(
			JSON.stringify({
				aud: new URL(endpoint).origin,
				exp: Math.floor(now / 1000) + 12 * 60 * 60,
				sub: keys.subject
			})
		)
	);
	const signature = new Uint8Array(
		await crypto.subtle.sign(
			{ name: 'ECDSA', hash: 'SHA-256' },
			key,
			utf8(`${header}.${claims}`)
		)
	);
	return `vapid t=${header}.${claims}.${base64UrlEncode(signature)}, k=${keys.publicKey}`;
}

/** Hosts of the browser push services. Subscriptions elsewhere are rejected. */
export const PUSH_SERVICE_HOSTS: readonly string[] = [
	'fcm.googleapis.com',
	'push.services.mozilla.com',
	'push.apple.com',
	'notify.windows.com'
];

export function isPushEndpoint(endpoint: string, hosts: readonly string[] = PUSH_SERVICE_HOSTS) {
	try {
		const url = new URL(endpoint);
		return (
			url.protocol === 'https:' &&
			hosts.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`))
		);
	} catch {
		return false;
	}
}

/** What the service worker receives in its `push` event. */
export interface PushPayload {
	id: string;
	category: string;
	title: string;
	body: string | null;
	uri: string | null;
}

export function pushPayload(notification: Notification): PushPayload {
	return {
		id: notification.id,
		category: notification.category,
		title: notification.title,
		body: notification.body,
		uri: notification.uri
	};
}

export interface WebPushOptions extends VapidKeys {
	/** Seconds the push service keeps an undelivered message. Default one day. */
	ttl?: number;
	fetch?: typeof fetch;
}

/**
 * Web push channel. Its targets have the subscription endpoint as `ref` and
 * `{ p256dh, auth }` as `config`.
 */
export function webPush(options: WebPushOptions): Channel {
	const send = options.fetch ?? fetch;
	return {
		async send(target, notification) {
			const { p256dh, auth } = target.config as { p256dh?: string; auth?: string };
			if (!p256dh || !auth || !target.ref.startsWith('https://') || !URL.canParse(target.ref)) {
				return 'gone';
			}
			const body = await encryptPayload(
				base64UrlDecode(p256dh),
				base64UrlDecode(auth),
				utf8(JSON.stringify(pushPayload(notification)))
			);
			const authorization = await vapidAuthorization(target.ref, options);
			const remaining = notification.expiresAt === undefined ? Infinity : notification.expiresAt - Date.now();
			if (remaining <= 0) return 'skipped';
			const response = await send(target.ref, {
				method: 'POST',
				headers: {
					Authorization: authorization,
					'Content-Encoding': 'aes128gcm',
					'Content-Type': 'application/octet-stream',
					TTL: String(Math.min(options.ttl ?? 86_400, Math.floor(remaining / 1000)))
				},
				body
			});
			// The subscription expired or was revoked.
			if (response.status === 404 || response.status === 410) return 'gone';
			if (!response.ok) throw new Error(`Push service returned ${response.status}`);
			return 'sent';
		}
	};
}
