// Turns a Contrail outbox consumer into notifications. Types are structural,
// so this module does not depend on @atmo-dev/contrail.
import type { Notify } from './notify';
import type { NotifyInput } from './types';

export interface RecordEvent<Value = unknown> {
	uri: string;
	did: string;
	collection: string;
	rkey: string;
	/** The current record, or `null` when it was deleted. */
	value: Value | null;
}

interface DeliveryBatchLike {
	currentRecords: Array<{
		uri: string;
		did: string;
		collection: string;
		rkey: string;
		value: unknown;
	}>;
	absentUris: string[];
}

export type RecordHandler<Category extends string, Context> = (
	event: RecordEvent,
	context: Context
) => Promise<NotifyInput<Category>[] | void> | NotifyInput<Category>[] | void;

function parseAtUri(uri: string): { did: string; collection: string; rkey: string } | null {
	const match = /^at:\/\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(uri);
	return match ? { did: match[1]!, collection: match[2]!, rkey: match[3]! } : null;
}

/**
 * Builds a Contrail delivery handler. `handlers` maps a collection NSID to a
 * function returning the notifications a changed record should produce.
 *
 * Contrail delivers at least once and coalesces repeated changes, so give every
 * notification a `key` derived from the record, and use `notify.track` to tell
 * whether the fields you care about actually changed.
 */
export function notifyDelivery<Category extends string, Context = unknown>(
	notify: Notify<Category>,
	handlers: Record<string, RecordHandler<Category, Context>>,
	options: { deliver?: boolean } = {}
) {
	return async (batch: DeliveryBatchLike, context: Context): Promise<void> => {
		const events: RecordEvent[] = batch.currentRecords.map((record) => ({
			uri: record.uri,
			did: record.did,
			collection: record.collection,
			rkey: record.rkey,
			value: record.value
		}));
		for (const uri of batch.absentUris) {
			const parsed = parseAtUri(uri);
			if (parsed) events.push({ uri, ...parsed, value: null });
		}

		const inputs: NotifyInput<Category>[] = [];
		for (const event of events) {
			const handler = handlers[event.collection];
			if (handler) inputs.push(...((await handler(event, context)) ?? []));
		}
		if (inputs.length > 0) await notify.sendMany(inputs);
		if (options.deliver !== false) await notify.deliver();
	};
}
