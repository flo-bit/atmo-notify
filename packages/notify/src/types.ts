/** Minimal SQL surface. A Cloudflare `D1Database` satisfies it as is. */
export interface SqlStatement {
	bind(...values: unknown[]): SqlStatement;
	run(): Promise<unknown>;
	all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
	first<T = Record<string, unknown>>(): Promise<T | null>;
}

export interface SqlDatabase {
	prepare(sql: string): SqlStatement;
	batch(statements: SqlStatement[]): Promise<unknown[]>;
}

export interface Actor {
	did: string;
	handle?: string;
	displayName?: string;
	avatar?: string;
}

export interface NotifyInput<Category extends string = string> {
	/** DID of the person to notify. */
	recipient: string;
	category: Category;
	title: string;
	body?: string;
	/** Where the notification leads: an absolute http(s) URL or a same-site path. */
	uri?: string;
	/** The record this is about, usually an at:// URI. */
	subject?: string;
	/** Who caused it. */
	actors?: Actor[];
	/**
	 * Deterministic identity, unique per recipient. Sending an existing key again
	 * does nothing, so derive it from the source record to make retries safe.
	 */
	key?: string;
	/** Hold the notification back until this time. */
	sendAt?: Date | number;
	/** Stop external delivery at this time. The inbox item remains available. */
	expiresAt?: Date | number;
}

export interface Notification<Category extends string = string> {
	id: string;
	recipient: string;
	category: Category;
	key: string;
	title: string;
	body: string | null;
	uri: string | null;
	subject: string | null;
	actors: Actor[];
	createdAt: number;
	sendAt: number;
	readAt: number | null;
	/** External delivery deadline in milliseconds since the epoch, when set. */
	expiresAt?: number;
}

export interface Target {
	id: string;
	did: string;
	channel: string;
	ref: string;
	label: string | null;
	config: Record<string, unknown>;
	createdAt: number;
}

/**
 * A way to reach a target. Resolve `'sent'` on success and `'gone'` when the
 * target is permanently dead (it is then removed). Use `'skipped'` when delivery
 * is no longer appropriate. Throw to retry later.
 */
export interface Channel {
	send(target: Target, notification: Notification): Promise<'sent' | 'gone' | 'skipped'>;
}

export interface CategoryConfig {
	title: string;
	description?: string;
	/** Channels used unless the user chose otherwise. Default: none (postbox only). */
	channels?: string[];
}

export interface NotifyConfig<Category extends string = string> {
	db: SqlDatabase;
	categories: Record<Category, CategoryConfig>;
	channels?: Record<string, Channel>;
	/**
	 * Who can be notified. `'enrolled'` records notifications only for people
	 * passed to `enroll`, which the HTTP handler does for every signed-in user.
	 * Use it when recipients come from the wider network, so the postbox does
	 * not fill up for people who never use the app. Default `'everyone'`.
	 */
	audience?: 'everyone' | 'enrolled';
	/** Delivery attempts before giving up on a target. Default 5. */
	maxAttempts?: number;
	/** Skip delivery when a notification is this late, in ms. Default 24 hours. */
	maxDelay?: number;
	/** Clock seam for tests. */
	now?: () => number;
}

export interface Preference<Category extends string = string> {
	category: Category;
	title: string;
	description: string | null;
	/** False when the user turned the category off: nothing is recorded or delivered. */
	enabled: boolean;
	channels: string[];
	/** True when the user has not overridden the category default. */
	isDefault: boolean;
}

export interface InboxPage<Category extends string = string> {
	items: Notification<Category>[];
	cursor: string | null;
}

export interface DeliverResult {
	sent: number;
	retried: number;
	failed: number;
	gone: number;
	skipped: number;
}
