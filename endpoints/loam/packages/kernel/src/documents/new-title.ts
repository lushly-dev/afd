import type { DocumentRecordV1 } from '@lushly-dev/loam-sdk';

/** New fills the first gap among active and pending documents of this type in the target project. */
export function newTitle(
	base: string,
	records: readonly DocumentRecordV1[],
	reserved: readonly string[] = []
): string {
	const taken = new Set(records.filter((row) => row.status === 'active').map((row) => row.title));
	for (const title of reserved) taken.add(title);
	let title = base;
	for (let n = 2; taken.has(title); n++) {
		const suffix = ` ${n}`;
		title = base.slice(0, 200 - suffix.length).toWellFormed() + suffix;
	}
	return title;
}
