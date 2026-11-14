import type { Handle } from '@sveltejs/kit/hooks';

export const handle: Handle = ({ event, resolve }) => {
	// A real app takes the DID from its signed-in session.
	event.locals.did = 'did:plc:demo';
	return resolve(event);
};
