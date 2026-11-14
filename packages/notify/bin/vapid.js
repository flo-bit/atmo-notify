#!/usr/bin/env node
// Prints a VAPID keypair for web push.
import { webcrypto as crypto } from 'node:crypto';

const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
	'sign',
	'verify'
]);
const privateJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
const publicRaw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));

console.log('VAPID_PUBLIC_KEY=' + Buffer.from(publicRaw).toString('base64url'));
console.log("VAPID_PRIVATE_JWK='" + JSON.stringify(privateJwk) + "'");
console.log('VAPID_SUBJECT=mailto:you@example.com');
