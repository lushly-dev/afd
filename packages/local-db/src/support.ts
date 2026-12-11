/**
 * The rules every adapter in this package shares, for an adapter written elsewhere that must
 * behave exactly as they do: list filtering, sorting and paging (`queryRows`), record ids, upsert
 * tables, batch paths, create-only `POST` checks (`isCreateOnly`, `recordExists`), and the `424`
 * a rolled-back batch reports.
 *
 * Import it from `@lushly-dev/local-db/support`. It is browser-safe and loads no adapter: the
 * IndexedDB and SQLite entries stay out of it. Pass the result of your adapter through
 * `runDataAdapterContract` (`@lushly-dev/local-db/testing`) to prove it matches.
 *
 * @module @lushly-dev/local-db/support
 */

export {
	asRow,
	assertValidName,
	isCreateOnly,
	isReadBatchOperation,
	isReadMiss,
	jsonCopy,
	normalizeBatchOperation,
	parseBatchPath,
	queryRows,
	type Row,
	recordExists,
	recordId,
	requireId,
	resolveUpsertTables,
	rolledBack,
	toLegacyBatchOperation,
	UPSERT_TABLES,
} from './adapter-support.js';
