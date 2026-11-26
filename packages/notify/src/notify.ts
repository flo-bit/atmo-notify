import { schema } from './schema';
import type {
	Actor,
	CategoryConfig,
	Channel,
	DeliverResult,
	InboxPage,
	Notification,
	NotifyConfig,
	NotifyInput,
	Preference,
	SqlDatabase,
	SqlStatement,
	Target
} from './types';

const BATCH_SIZE = 50;
/** Stored in place of a channel list when a user turns a category off. */
const OFF = 'off';

export interface SendResult {
	/** `null` when the recipient turned the category off. */
	id: string | null;
	/** False when the key already existed or the category is turned off. */
	created: boolean;
}
const LEASE_MS = 60_000;
const TITLE_MAX = 200;
const BODY_MAX = 1000;
const URI_MAX = 2048;
const BACKOFF_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 60 * 60_000];

interface NotificationRow {
	id: string;
	recipient: string;
	category: string;
	key: string;
	title: string;
	body: string | null;
	uri: string | null;
	subject: string | null;
	actors: string | null;
	created_at: number;
	send_at: number;
	read_at: number | null;
	expires_at: number | null;
}

interface TargetRow {
	id: string;
	did: string;
	channel: string;
	ref: string;
	label: string | null;
	config: string;
	created_at: number;
}

const NOTIFICATION_COLUMNS =
	'id, recipient, category, key, title, body, uri, subject, actors, created_at, send_at, read_at, expires_at';

function parseJson<T>(value: string | null, fallback: T): T {
	if (!value) return fallback;
	try {
		return JSON.parse(value) as T;
	} catch {
		return fallback;
	}
}

function toNotification(row: NotificationRow): Notification {
	return {
		id: row.id,
		recipient: row.recipient,
		category: row.category,
		key: row.key,
		title: row.title,
		body: row.body,
		uri: row.uri,
		subject: row.subject,
		actors: parseJson<Actor[]>(row.actors, []),
		createdAt: row.created_at,
		sendAt: row.send_at,
		readAt: row.read_at,
		...(row.expires_at == null ? {} : { expiresAt: row.expires_at })
	};
}

function toTarget(row: TargetRow): Target {
	return {
		id: row.id,
		did: row.did,
		channel: row.channel,
		ref: row.ref,
		label: row.label,
		config: parseJson<Record<string, unknown>>(row.config, {}),
		createdAt: row.created_at
	};
}

/** Accepts absolute http(s) URLs and same-site paths; anything else is rejected. */
export function isSafeUri(uri: string): boolean {
	if (uri.length > URI_MAX) return false;
	if (uri.startsWith('/')) return !uri.startsWith('//') && !uri.includes('\\');
	try {
		const { protocol } = new URL(uri);
		return protocol === 'https:' || protocol === 'http:';
	} catch {
		return false;
	}
}

function errorCode(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	return message.slice(0, 200);
}

async function batched(db: SqlDatabase, statements: SqlStatement[]): Promise<unknown[]> {
	const results: unknown[] = [];
	for (let i = 0; i < statements.length; i += BATCH_SIZE) {
		results.push(...(await db.batch(statements.slice(i, i + BATCH_SIZE))));
	}
	return results;
}

export class Notify<Category extends string = string> {
	readonly categories: Record<Category, CategoryConfig>;
	readonly channels: Record<string, Channel>;
	private readonly db: SqlDatabase;
	private readonly audience: 'everyone' | 'enrolled';
	private readonly maxAttempts: number;
	private readonly maxDelay: number;
	private readonly now: () => number;

	constructor(config: NotifyConfig<Category>) {
		this.db = config.db;
		this.categories = config.categories;
		this.channels = config.channels ?? {};
		this.audience = config.audience ?? 'everyone';
		this.maxAttempts = config.maxAttempts ?? 5;
		this.maxDelay = config.maxDelay ?? 24 * 60 * 60_000;
		this.now = config.now ?? Date.now;
		if (OFF in this.channels) throw new Error('A channel cannot be named "off"');
		for (const [name, category] of Object.entries<CategoryConfig>(this.categories)) {
			for (const channel of category.channels ?? []) {
				if (!(channel in this.channels)) {
					throw new Error(`Category "${name}" uses unknown channel "${channel}"`);
				}
			}
		}
	}

	/** Creates or upgrades the tables. Alternatively apply the SQL migrations. */
	async setup(): Promise<void> {
		await this.db.batch(schema.map((sql) => this.db.prepare(sql)));
		const hasDeadline = () => this.db.prepare("SELECT 1 FROM pragma_table_info('notify_notifications') WHERE name = 'expires_at'").first();
		if (!(await hasDeadline())) {
			try {
				await this.db.prepare('ALTER TABLE notify_notifications ADD COLUMN expires_at INTEGER').run();
			} catch (error) {
				// A second Worker may have upgraded it since the schema check.
				if (!(await hasDeadline())) throw error;
			}
		}
	}

	// ── Sending ────────────────────────────────────────────────────────────

	/** Records a notification. Returns `created: false` when its key already exists. */
	async send(input: NotifyInput<Category>): Promise<SendResult> {
		const [result] = await this.sendMany([input]);
		return result!;
	}

	/**
	 * Records many notifications, e.g. one change fanned out to every attendee.
	 * Recipients who turned the category off, or who are not enrolled when the
	 * audience is `'enrolled'`, are skipped (`id: null`).
	 */
	async sendMany(all: NotifyInput<Category>[]): Promise<SendResult[]> {
		for (const input of all) this.validate(input);
		const [off, enrolled] = await Promise.all([
			this.turnedOff(all),
			this.audience === 'enrolled' ? this.enrolled(all.map((input) => input.recipient)) : null
		]);
		const skipped = (input: NotifyInput<Category>) =>
			off.has(`${input.recipient}\0${input.category}`) ||
			(enrolled !== null && !enrolled.has(input.recipient));
		const inputs = all.filter((input) => !skipped(input));
		const recorded = await this.record(inputs);
		return all.map((input) => (skipped(input) ? { id: null, created: false } : recorded.shift()!));
	}

	private async turnedOff(inputs: NotifyInput<Category>[]): Promise<Set<string>> {
		const recipients = [...new Set(inputs.map((input) => input.recipient))];
		const off = new Set<string>();
		for (let i = 0; i < recipients.length; i += BATCH_SIZE) {
			const chunk = recipients.slice(i, i + BATCH_SIZE);
			const { results } = await this.db
				.prepare(
					`SELECT did, category FROM notify_preferences
					 WHERE channels = '${OFF}' AND did IN (${chunk.map(() => '?').join(', ')})`
				)
				.bind(...chunk)
				.all<{ did: string; category: string }>();
			for (const row of results) off.add(`${row.did}\0${row.category}`);
		}
		return off;
	}

	/** Marks someone as a user of the app, so they can be notified. */
	async enroll(did: string): Promise<void> {
		await this.db
			.prepare('INSERT INTO notify_users (did, created_at) VALUES (?, ?) ON CONFLICT DO NOTHING')
			.bind(did, this.now())
			.run();
	}

	/** The subset of `dids` that is enrolled. */
	async enrolled(dids: string[]): Promise<Set<string>> {
		const unique = [...new Set(dids)];
		const found = new Set<string>();
		for (let i = 0; i < unique.length; i += BATCH_SIZE) {
			const chunk = unique.slice(i, i + BATCH_SIZE);
			const { results } = await this.db
				.prepare(
					`SELECT did FROM notify_users WHERE did IN (${chunk.map(() => '?').join(', ')})`
				)
				.bind(...chunk)
				.all<{ did: string }>();
			for (const row of results) found.add(row.did);
		}
		return found;
	}

	private async record(inputs: NotifyInput<Category>[]): Promise<SendResult[]> {
		const now = this.now();
		const statements = inputs.map((input) => {
			const id = crypto.randomUUID();
			const sendAt = input.sendAt === undefined ? now : Math.max(now, Number(input.sendAt));
			return this.db
				.prepare(
					`INSERT INTO notify_notifications
					   (id, recipient, category, key, title, body, uri, subject, actors, created_at, send_at, expires_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
					 ON CONFLICT (recipient, key) DO NOTHING
					 RETURNING id`
				)
				.bind(
					id,
					input.recipient,
					input.category,
					input.key ?? id,
					input.title,
					input.body ?? null,
					input.uri ?? null,
					input.subject ?? null,
					input.actors?.length ? JSON.stringify(input.actors) : null,
					now,
					sendAt,
					input.expiresAt === undefined ? null : Number(input.expiresAt)
				);
		});
		const results = (await batched(this.db, statements)) as Array<{
			results?: Array<{ id: string }>;
		}>;
		const duplicates = await batched(this.db, inputs.flatMap((input, i) => results[i]?.results?.length ? [] : [
			this.db.prepare('SELECT id FROM notify_notifications WHERE recipient = ? AND key = ?')
				.bind(input.recipient, input.key ?? '')
		])) as typeof results;
		let duplicate = 0;
		return inputs.map((_, i) => {
			const created = results[i]?.results?.[0];
			return created ? { id: created.id, created: true } : {
				id: duplicates[duplicate++]?.results?.[0]?.id ?? null,
				created: false
			};
		});
	}

	/** Removes a notification by key, e.g. when an invite is withdrawn. */
	async cancel(recipient: string, key: string): Promise<boolean> {
		const row = await this.db
			.prepare('SELECT id FROM notify_notifications WHERE recipient = ? AND key = ?')
			.bind(recipient, key)
			.first<{ id: string }>();
		if (!row) return false;
		await this.db.batch([
			this.db.prepare('DELETE FROM notify_deliveries WHERE notification_id = ?').bind(row.id),
			this.db.prepare('DELETE FROM notify_notifications WHERE id = ?').bind(row.id)
		]);
		return true;
	}

	private validate(input: NotifyInput<Category>): void {
		if (!input.recipient.startsWith('did:')) throw new TypeError('recipient must be a DID');
		if (!Object.hasOwn(this.categories, input.category)) {
			throw new TypeError(`Unknown category "${input.category}"`);
		}
		if (!input.title || input.title.length > TITLE_MAX) {
			throw new TypeError(`title must be 1-${TITLE_MAX} characters`);
		}
		if (input.body !== undefined && input.body.length > BODY_MAX) {
			throw new TypeError(`body must be at most ${BODY_MAX} characters`);
		}
		if (input.uri !== undefined && !isSafeUri(input.uri)) {
			throw new TypeError('uri must be an http(s) URL or a same-site path');
		}
		if (input.expiresAt !== undefined && !Number.isFinite(Number(input.expiresAt))) {
			throw new TypeError('expiresAt must be a valid time');
		}
		if (input.key !== undefined && (!input.key || input.key.length > 512)) {
			throw new TypeError('key must be 1-512 characters');
		}
	}

	// ── Postbox ────────────────────────────────────────────────────────────

	async list(
		did: string,
		options: { limit?: number; cursor?: string | null; unreadOnly?: boolean } = {}
	): Promise<InboxPage<Category>> {
		const limit = Math.min(Math.max(options.limit ?? 30, 1), 100);
		const conditions = ['recipient = ?', 'send_at <= ?'];
		const values: unknown[] = [did, this.now()];
		if (options.unreadOnly) conditions.push('read_at IS NULL');
		if (options.cursor) {
			const separator = options.cursor.indexOf(':');
			const sendAt = Number(options.cursor.slice(0, separator));
			const id = options.cursor.slice(separator + 1);
			if (separator < 1 || !Number.isFinite(sendAt)) throw new TypeError('Invalid cursor');
			conditions.push('(send_at < ? OR (send_at = ? AND id < ?))');
			values.push(sendAt, sendAt, id);
		}
		const { results } = await this.db
			.prepare(
				`SELECT ${NOTIFICATION_COLUMNS} FROM notify_notifications
				 WHERE ${conditions.join(' AND ')}
				 ORDER BY send_at DESC, id DESC LIMIT ?`
			)
			.bind(...values, limit + 1)
			.all<NotificationRow>();
		const items = results.slice(0, limit).map(toNotification) as Notification<Category>[];
		const last = items.at(-1);
		return {
			items,
			cursor: results.length > limit && last ? `${last.sendAt}:${last.id}` : null
		};
	}

	async unreadCount(did: string): Promise<number> {
		const row = await this.db
			.prepare(
				`SELECT COUNT(*) AS count FROM notify_notifications
				 WHERE recipient = ? AND send_at <= ? AND read_at IS NULL`
			)
			.bind(did, this.now())
			.first<{ count: number }>();
		return row?.count ?? 0;
	}

	/** Marks the given notifications read, or every visible one when `ids` is omitted. */
	async markRead(did: string, ids?: string[]): Promise<void> {
		const now = this.now();
		if (!ids) {
			await this.db
				.prepare(
					`UPDATE notify_notifications SET read_at = ?
					 WHERE recipient = ? AND send_at <= ? AND read_at IS NULL`
				)
				.bind(now, did, now)
				.run();
			return;
		}
		await batched(
			this.db,
			ids.map((id) =>
				this.db
					.prepare(
						`UPDATE notify_notifications SET read_at = ?
						 WHERE recipient = ? AND id = ? AND read_at IS NULL`
					)
					.bind(now, did, id)
			)
		);
	}

	// ── Targets ────────────────────────────────────────────────────────────

	/** Adds a delivery target. An existing (channel, ref) moves to this account. */
	async addTarget(
		did: string,
		target: { channel: string; ref: string; label?: string; config?: Record<string, unknown> }
	): Promise<Target> {
		if (!(target.channel in this.channels)) {
			throw new TypeError(`Unknown channel "${target.channel}"`);
		}
		const row = await this.db
			.prepare(
				`INSERT INTO notify_targets (id, did, channel, ref, label, config, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT (channel, ref) DO UPDATE SET
				   did = excluded.did, config = excluded.config,
				   label = COALESCE(excluded.label, notify_targets.label)
				 RETURNING id, did, channel, ref, label, config, created_at`
			)
			.bind(
				crypto.randomUUID(),
				did,
				target.channel,
				target.ref,
				target.label ?? null,
				JSON.stringify(target.config ?? {}),
				this.now()
			)
			.first<TargetRow>();
		return toTarget(row!);
	}

	async listTargets(did: string): Promise<Target[]> {
		const { results } = await this.db
			.prepare(
				`SELECT id, did, channel, ref, label, config, created_at
				 FROM notify_targets WHERE did = ? ORDER BY created_at`
			)
			.bind(did)
			.all<TargetRow>();
		return results.map(toTarget);
	}

	async removeTarget(did: string, match: { id: string } | { channel: string; ref: string }) {
		const row =
			'id' in match
				? await this.db
						.prepare('SELECT id FROM notify_targets WHERE did = ? AND id = ?')
						.bind(did, match.id)
						.first<{ id: string }>()
				: await this.db
						.prepare('SELECT id FROM notify_targets WHERE did = ? AND channel = ? AND ref = ?')
						.bind(did, match.channel, match.ref)
						.first<{ id: string }>();
		if (!row) return false;
		await this.dropTarget(row.id);
		return true;
	}

	private async dropTarget(id: string): Promise<void> {
		await this.db.batch([
			this.db
				.prepare(
					`UPDATE notify_deliveries SET status = 'gone', claim = NULL, updated_at = ?
					 WHERE target_id = ? AND status = 'pending'`
				)
				.bind(this.now(), id),
			this.db.prepare('DELETE FROM notify_targets WHERE id = ?').bind(id)
		]);
	}

	// ── Preferences ────────────────────────────────────────────────────────

	async getPreferences(did: string): Promise<Preference<Category>[]> {
		const { results } = await this.db
			.prepare('SELECT category, channels FROM notify_preferences WHERE did = ?')
			.bind(did)
			.all<{ category: string; channels: string }>();
		const overrides = new Map(results.map((row) => [row.category, row.channels]));
		return (Object.entries(this.categories) as Array<[Category, CategoryConfig]>).map(
			([category, config]) => {
				const override = overrides.get(category);
				return {
					category,
					title: config.title,
					description: config.description ?? null,
					enabled: override !== OFF,
					channels:
						override === undefined
							? (config.channels ?? [])
							: override.split('+').filter((channel) => channel in this.channels),
					isDefault: override === undefined
				};
			}
		);
	}

	/**
	 * Sets what a user gets for a category: a list of channels (empty = postbox
	 * only), `'off'` for nothing at all, or `null` to restore the default.
	 */
	async setPreference(
		did: string,
		category: Category,
		channels: string[] | 'off' | null
	): Promise<void> {
		if (!Object.hasOwn(this.categories, category)) {
			throw new TypeError(`Unknown category "${category}"`);
		}
		if (channels === null) {
			await this.db
				.prepare('DELETE FROM notify_preferences WHERE did = ? AND category = ?')
				.bind(did, category)
				.run();
			return;
		}
		if (channels !== OFF) {
			for (const channel of channels) {
				if (!(channel in this.channels)) throw new TypeError(`Unknown channel "${channel}"`);
			}
		}
		await this.db
			.prepare(
				`INSERT INTO notify_preferences (did, category, channels) VALUES (?, ?, ?)
				 ON CONFLICT (did, category) DO UPDATE SET channels = excluded.channels`
			)
			.bind(did, category, channels === OFF ? OFF : [...new Set(channels)].join('+'))
			.run();
	}

	// ── Change detection ───────────────────────────────────────────────────

	/**
	 * Stores `value` under `key` and returns what was there before (`null` the
	 * first time). Use it to tell whether the fields you notify about changed.
	 * `refreshAfter` (ms) occasionally refreshes the timestamp even when the
	 * value matches, so applications can prune state that is no longer checked.
	 */
	async track(
		key: string,
		value: string,
		options: { ifNew?: boolean; refreshAfter?: number } = {}
	): Promise<string | null> {
		const row = await this.db.prepare('SELECT value, updated_at FROM notify_state WHERE key = ?')
			.bind(key).first<{ value: string; updated_at: number }>();
		const previous = row?.value ?? null;
		const now = this.now();
		// `ifNew` records a first sighting without overwriting a known value.
		if (!(options.ifNew && row) && (previous !== value ||
			(row && options.refreshAfter !== undefined && now - row.updated_at >= options.refreshAfter))) {
			await this.db
				.prepare(
					`INSERT INTO notify_state (key, value, updated_at) VALUES (?, ?, ?)
					 ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
				)
				.bind(key, value, now)
				.run();
		}
		return previous;
	}

	/** The value stored under `key` by `track`, or `null`. */
	async peek(key: string): Promise<string | null> {
		const row = await this.db
			.prepare('SELECT value FROM notify_state WHERE key = ?')
			.bind(key)
			.first<{ value: string }>();
		return row?.value ?? null;
	}

	async untrack(key: string): Promise<void> {
		await this.db.prepare('DELETE FROM notify_state WHERE key = ?').bind(key).run();
	}

	// ── Delivery ───────────────────────────────────────────────────────────

	/**
	 * Delivers what is due: fans new notifications out to the recipient's targets,
	 * then attempts up to `limit` external deliveries. Inbox-only items never use that budget.
	 * Safe to run concurrently and repeatedly;
	 * call it from a cron handler and after sending.
	 */
	async deliver(options: { limit?: number } = {}): Promise<DeliverResult> {
		const limit = Math.min(Math.max(options.limit ?? 40, 1), 500);
		await this.dispatch();
		return this.attempt(limit);
	}

	private async dispatch(): Promise<void> {
		const now = this.now();
		const defaults = Object.fromEntries(Object.entries<CategoryConfig>(this.categories)
			.map(([key, category]) => [key, (category.channels ?? []).join('+')]));
		// Set-based fan-out costs no per-recipient round trips. Attempt limits apply
		// to actual targets, not the inbox rows that have no external channel.
		await this.db.batch([
			this.db.prepare(`INSERT INTO notify_deliveries (notification_id, target_id, next_attempt_at, updated_at)
				SELECT n.id, t.id, ?, ? FROM notify_notifications n
				JOIN notify_targets t ON t.did = n.recipient
				JOIN json_each(?) c ON c.key = n.category
				LEFT JOIN notify_preferences p ON p.did = n.recipient AND p.category = n.category
				WHERE n.dispatched_at IS NULL AND n.send_at BETWEEN ? AND ? AND n.read_at IS NULL
				AND (n.expires_at IS NULL OR n.expires_at > ?)
				AND t.channel IN (SELECT value FROM json_each(?))
				AND instr('+' || COALESCE(p.channels, c.value) || '+', '+' || t.channel || '+') > 0
				ON CONFLICT DO NOTHING`).bind(now, now, JSON.stringify(defaults), now - this.maxDelay, now, now, JSON.stringify(Object.keys(this.channels))),
			this.db.prepare('UPDATE notify_notifications SET dispatched_at = ? WHERE dispatched_at IS NULL AND send_at <= ?').bind(now, now)
		]);
	}

	private async attempt(limit: number): Promise<DeliverResult> {
		const result: DeliverResult = { sent: 0, retried: 0, failed: 0, gone: 0, skipped: 0 };
		const now = this.now();
		// Expired work must not consume the attempt budget or be retried later.
		await this.db.prepare(`UPDATE notify_deliveries SET status = 'skipped', updated_at = ?, claim = NULL, claimed_until = NULL
			WHERE status = 'pending' AND (claimed_until IS NULL OR claimed_until <= ?)
			AND EXISTS (SELECT 1 FROM notify_notifications n WHERE n.id = notify_deliveries.notification_id
				AND (n.expires_at <= ? OR n.send_at < ? OR n.read_at IS NOT NULL))`)
			.bind(now, now, now, now - this.maxDelay).run();
		const claim = crypto.randomUUID();
		const due = `status = 'pending' AND next_attempt_at <= ? AND (claimed_until IS NULL OR claimed_until <= ?)`;
		await this.db
			.prepare(
				`UPDATE notify_deliveries SET claim = ?, claimed_until = ?
				 WHERE ${due} AND rowid IN (
				   SELECT d.rowid FROM notify_deliveries d JOIN notify_notifications n ON n.id = d.notification_id
				   WHERE ${due}
				   ORDER BY n.expires_at IS NULL, n.expires_at, d.next_attempt_at, d.rowid LIMIT ?
				 )`
			)
			.bind(claim, now + LEASE_MS, now, now, now, now, limit)
			.run();

		const { results: claimed } = await this.db
			.prepare(
				`SELECT d.notification_id, d.target_id, d.attempts,
				        n.id, n.recipient, n.category, n.key, n.title, n.body, n.uri, n.subject,
				        n.actors, n.created_at, n.send_at, n.read_at, n.expires_at,
				        t.id AS t_id, t.did AS t_did, t.channel AS t_channel, t.ref AS t_ref,
				        t.label AS t_label, t.config AS t_config, t.created_at AS t_created_at
				 FROM notify_deliveries d
				 LEFT JOIN notify_notifications n ON n.id = d.notification_id
				 LEFT JOIN notify_targets t ON t.id = d.target_id
				 WHERE d.claim = ? AND d.status = 'pending'`
			)
			.bind(claim)
			.all<
				NotificationRow & {
					notification_id: string;
					target_id: string;
					attempts: number;
					t_id: string | null;
					t_did: string;
					t_channel: string;
					t_ref: string;
					t_label: string | null;
					t_config: string;
					t_created_at: number;
				}
			>();

		const finish = (row: { notification_id: string; target_id: string }, status: string) =>
			this.db
				.prepare(
					`UPDATE notify_deliveries SET status = ?, claim = NULL, claimed_until = NULL, updated_at = ?
					 WHERE notification_id = ? AND target_id = ? AND claim = ?`
				)
				.bind(status, this.now(), row.notification_id, row.target_id, claim)
				.run();

		const preferences = new Map<string, Promise<Preference<Category>[]>>();
		const currentPreferences = (did: string) => {
			if (!preferences.has(did)) preferences.set(did, this.getPreferences(did));
			return preferences.get(did)!;
		};
		await Promise.all(
			claimed.map(async (row) => {
				const channel = row.t_id ? this.channels[row.t_channel] : undefined;
				if (!row.id || !row.t_id || !channel || row.t_did !== row.recipient) {
					await finish(row, 'gone');
					result.gone++;
					return;
				}
				const preference = (await currentPreferences(row.recipient)).find((p) => p.category === row.category);
				if (row.read_at !== null || now - row.send_at > this.maxDelay ||
					(row.expires_at !== null && row.expires_at <= this.now()) ||
					!preference?.enabled || !preference.channels.includes(row.t_channel)) {
					await finish(row, 'skipped');
					result.skipped++;
					return;
				}
				const target = toTarget({
					id: row.t_id,
					did: row.t_did,
					channel: row.t_channel,
					ref: row.t_ref,
					label: row.t_label,
					config: row.t_config,
					created_at: row.t_created_at
				});
				try {
					const outcome = await channel.send(target, toNotification(row));
					if (outcome === 'gone') {
						await this.dropTarget(target.id);
						result.gone++;
					} else {
						await finish(row, outcome);
						result[outcome]++;
					}
				} catch (error) {
					const attempts = row.attempts + 1;
					const failed = attempts >= this.maxAttempts;
					const delay = BACKOFF_MS[Math.min(attempts, BACKOFF_MS.length) - 1]!;
					await this.db
						.prepare(
							`UPDATE notify_deliveries
							 SET status = ?, attempts = ?, next_attempt_at = ?, error = ?,
							     claim = NULL, claimed_until = NULL, updated_at = ?
							 WHERE notification_id = ? AND target_id = ? AND claim = ?`
						)
						.bind(
							failed ? 'failed' : 'pending',
							attempts,
							this.now() + delay,
							errorCode(error),
							this.now(),
							row.notification_id,
							row.target_id,
							claim
						)
						.run();
					if (failed) result.failed++;
					else result.retried++;
				}
			})
		);
		return result;
	}

	/** Deletes notifications older than `before`, with their finished deliveries. */
	async prune(before: Date | number): Promise<void> {
		const cutoff = Number(before);
		await this.db.batch([
			this.db
				.prepare(
					`DELETE FROM notify_deliveries WHERE notification_id IN (
					   SELECT id FROM notify_notifications WHERE send_at < ?
					 )`
				)
				.bind(cutoff),
			this.db.prepare('DELETE FROM notify_notifications WHERE send_at < ?').bind(cutoff),
			this.db
				.prepare(`DELETE FROM notify_deliveries WHERE status != 'pending' AND updated_at < ?`)
				.bind(cutoff)
		]);
	}
}

export function createNotify<Category extends string>(
	config: NotifyConfig<Category>
): Notify<Category> {
	return new Notify(config);
}
