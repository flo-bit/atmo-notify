// node:sqlite adapter for Node apps and tests.
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { SqlDatabase, SqlStatement } from './types';

export function sqliteDatabase(path = ':memory:'): SqlDatabase & { close(): void } {
	const db = new DatabaseSync(path);

	const statement = (sql: string, values: unknown[]): SqlStatement & { exec(): unknown[] } => {
		const exec = () => {
			const prepared = db.prepare(sql);
			return prepared.all(...(values as SQLInputValue[])) as unknown[];
		};
		return {
			exec,
			bind: (...next) => statement(sql, next),
			run: async () => ({ results: exec() }),
			all: async <T>() => ({ results: exec() as T[] }),
			first: async <T>() => (exec()[0] as T | undefined) ?? null
		};
	};

	return {
		prepare: (sql) => statement(sql, []),
		async batch(statements) {
			db.exec('BEGIN');
			try {
				const results = statements.map((s) => ({
					results: (s as ReturnType<typeof statement>).exec()
				}));
				db.exec('COMMIT');
				return results;
			} catch (error) {
				db.exec('ROLLBACK');
				throw error;
			}
		},
		close: () => db.close()
	};
}
