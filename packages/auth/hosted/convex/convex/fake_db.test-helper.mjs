/**
 * An in-memory stand-in for the parts of a Convex mutation context the fixture's callbacks use:
 * `insert`, `get`, `patch`, and `query(table).withIndex(name, eq...).collect()`.
 */
export function fakeContext(initial = {}) {
	const tables = new Map(Object.entries(initial).map(([name, rows]) => [name, [...rows]]));
	let next = 0;
	const rows = (table) => {
		if (!tables.has(table)) tables.set(table, []);
		return tables.get(table);
	};
	const db = {
		async insert(table, value) {
			const _id = `${table}-${++next}`;
			rows(table).push({ _id, ...value });
			return _id;
		},
		async get(table, id) {
			return rows(table).find((row) => row._id === id) ?? null;
		},
		async patch(table, id, value) {
			const row = rows(table).find((candidate) => candidate._id === id);
			if (!row) throw new Error(`no ${table} row ${id}`);
			Object.assign(row, value);
		},
		query(table) {
			return {
				withIndex(_name, range) {
					const conditions = [];
					const builder = {
						eq(field, value) {
							conditions.push([field, value]);
							return builder;
						},
					};
					range(builder);
					return {
						async collect() {
							return rows(table).filter((row) =>
								conditions.every(([field, value]) => row[field] === value)
							);
						},
					};
				},
			};
		},
	};
	return { ctx: { db }, rows };
}
