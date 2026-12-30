import type { DocumentRecordV1 } from '@lushly-dev/loam-sdk';

/** New fills the first gap among active documents of this type in the target project. */
export function newTitle(base: string, records: readonly DocumentRecordV1[]): string {
	const taken = new Set(records.filter((row) => row.status === 'active').map((row) => row.title));
	let title = base;
	for (let n = 2; taken.has(title); n++) {
		const suffix = ` ${n}`;
		title = base.slice(0, 200 - suffix.length).toWellFormed() + suffix;
	}
	return title;
}
