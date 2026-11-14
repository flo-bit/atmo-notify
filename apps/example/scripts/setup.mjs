// Writes local VAPID keys to .dev.vars (untracked) if they are missing.
import { webcrypto as crypto } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';

if (existsSync('.dev.vars')) {
	console.log('.dev.vars already exists');
} else {
	const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
		'sign',
		'verify'
	]);
	const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
	const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
	writeFileSync(
		'.dev.vars',
		`VAPID_PUBLIC_KEY=${Buffer.from(raw).toString('base64url')}\nVAPID_PRIVATE_JWK='${JSON.stringify(jwk)}'\n`
	);
	console.log('Wrote .dev.vars');
}
