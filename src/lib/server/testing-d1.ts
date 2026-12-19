import { Database } from 'bun:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Just enough of D1 over bun:sqlite to run the real migrations and queries.
export function fakeD1(): D1Database {
	const sqlite = new Database(':memory:');
	sqlite.run('PRAGMA foreign_keys = ON');
	const dir = join(import.meta.dir, '../../../migrations');
	for (const name of readdirSync(dir).sort()) sqlite.exec(readFileSync(join(dir, name), 'utf8'));

	const toSql = (value: unknown) => (value instanceof ArrayBuffer ? new Uint8Array(value) : value);
	const statement = (sql: string, args: unknown[] = []) => ({
		bind: (...next: unknown[]) => statement(sql, next),
		first: async () => sqlite.query(sql).get(...(args.map(toSql) as [])) ?? null,
		all: async () => ({ results: sqlite.query(sql).all(...(args.map(toSql) as [])) }),
		run: async () => ({ meta: { changes: sqlite.query(sql).run(...(args.map(toSql) as [])).changes } }),
		raw: async () => [],
		sql,
		args
	});
	return {
		prepare: (sql: string) => statement(sql),
		batch: async (statements: ReturnType<typeof statement>[]) =>
			sqlite.transaction(() =>
				statements.map((s) => {
					const query = sqlite.query(s.sql);
					const args = s.args.map(toSql) as [];
					if (/^\s*select/i.test(s.sql)) return { results: query.all(...args), meta: { changes: 0 } };
					return { results: [], meta: { changes: query.run(...args).changes } };
				})
			)(),
		exec: async (sql: string) => sqlite.exec(sql)
	} as unknown as D1Database;
}
