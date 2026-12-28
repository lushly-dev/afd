/**
 * @fileoverview A kit document's content (phase 7 specification, 13.1; D216, D229): the table `document_content`, beside
 * the document's record in the store that holds it, and the shell commands `document-content-get` and
 * `document-content-set`, which alone reach it. A chunk of its own, `kit-content`, which `late` loads beside
 * `late-documents` and hands `document-create`, `-export`, `-import` and the trash's expiry the parts they need, so
 * neither `late` nor `late-documents` holds its rules. Like `documents.ts`, it imports types alone: what it runs with is
 * `late`'s kit (`DOCUMENT_KIT`).
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import type { JsonSchema, ZodCommandDefinition } from '@lushly-dev/afd-server/define';
import type { DocumentRecordV1, KitContentV1, KitRowSchemaV1 } from '@lushly-dev/loam-sdk';
import type { DataAdapter, TypedBatchOperation } from '@lushly-dev/local-db';
import type { KernelFieldContext } from '../context-fields.js';
import type { DocumentKit } from '../scope/command-kit.js';
import type { ScopeRuntime } from '../scope/runtime.js';
import type { DocumentCheck, RegisteredTypeV1 } from './document-types.js';

/** The table of a kit document's content (13.1), keyed by the document's id. */
export const KIT_CONTENT_TABLE = 'document_content';
/**
 * One row per written revision of a kit document, `(document, revision)`, inserted with `createOnly` in the batch
 * that writes it: two kernels on one store (two tabs on a hosted lane) that both pass the revision check conflict
 * here, and the later one's write is rolled back, however long it waited. The store has no compare-and-set, so the
 * claims are kept, about 100 bytes a save, until the content is deleted (14.15).
 */
export const KIT_CLAIM_TABLE = 'document_content_claim';

/** `document-types.ts`' `DOCUMENT_TABLE`, written here so this chunk imports no value from `late-documents`. */
const RECORD_TABLE = 'document';
/** How many claims a purge reads at a time. */
const PAGE = 500;

/** A kit document's content is at most this many bytes of encoded JSON (13.1), so a write and its undo each fit `inputBytes`. */
export const KIT_CONTENT_MAX_BYTES = 120 * 1024;

/** A table's content holds at most this many rows (13.1). */
export const KIT_MAX_ROWS = 2000;

/** A string cell's length in code points when its property names no `maxLength` (13.1). */
const KIT_MAX_LENGTH = 4096;

/**
 * One kit document's content (13.1): its revision, who wrote it last and the type's descriptor as it was then, so it can
 * be drawn after its app is gone. `writer` is `artifact:<id>` for an artifact's instance, another app's instance id, or
 * null for a person or an agent; `priorWriter` is the one it replaced, which an undo writes back.
 */
export interface KitContentRowV1 {
	id: string;
	workspace: string;
	document: string;
	revision: number;
	content: KitContentV1;
	writer: string | null;
	priorWriter?: string | null;
	/** The SHA-256 of the replaced content's JSON: an undo that restores exactly it keeps its undeclared fields (13.1). */
	priorDigest?: string;
	kit: 'text' | 'table';
	rowSchema?: KitRowSchemaV1;
}

/** Why content is refused: the code, the message, and the row and property it names. */
interface ContentProblem {
	code: 'DOCUMENT_CONTENT_INVALID' | 'DOCUMENT_CONTENT_TOO_LARGE';
	message: string;
	row?: number;
	property?: string;
}

const isPlain = (value: unknown): value is Record<string, unknown> => {
	const prototype =
		typeof value === 'object' && value !== null ? Object.getPrototypeOf(value) : undefined;
	return prototype === Object.prototype || prototype === null;
};

/** A cell's value against its property: of its type, `enum`, bounds and `maxLength` in code points. */
function cellFits(property: KitRowSchemaV1['properties'][string], value: unknown): boolean {
	const { type } = property;
	const fits =
		type === 'string'
			? typeof value === 'string' && [...value].length <= (property.maxLength ?? KIT_MAX_LENGTH)
			: type === 'boolean'
				? typeof value === 'boolean'
				: typeof value === 'number' &&
					Number.isFinite(value) &&
					(type === 'number' || Number.isInteger(value)) &&
					(property.minimum === undefined || value >= property.minimum) &&
					(property.maximum === undefined || value <= property.maximum);
	return fits && (property.enum === undefined || property.enum.includes(value as never));
}

/**
 * What 13.1 refuses in `content` for a type of `kit` with `schema`, or undefined: a string for `text`; `{ rows }` for
 * `table`, at most 2,000 rows, each valid against the row schema (a property not in `required` may be `null` or absent);
 * the whole at most 120 KiB as encoded JSON. A field the current schema does not declare is kept as it is, a scalar or
 * `null`, when a stored row holds those undeclared fields with those values, one submitted row for each stored one
 * (`kept`, by {@link keptOf}), since rows are
 * never migrated when a later install changes the schema; any other is refused, as the schema's
 * `additionalProperties: false` says (13.1, 14.15).
 */
export function kitContentProblem(
	kit: 'text' | 'table',
	schema: KitRowSchemaV1 | undefined,
	content: unknown,
	kept: ReadonlyMap<string, number> = new Map()
): ContentProblem | undefined {
	const invalid = (message: string, row?: number, property?: string): ContentProblem => ({
		code: 'DOCUMENT_CONTENT_INVALID',
		message,
		...(row === undefined ? {} : { row }),
		...(property === undefined ? {} : { property }),
	});
	if (kit === 'text') {
		if (typeof content !== 'string') return invalid("A text document's content is a string");
	} else {
		if (!isPlain(content) || Object.keys(content).join() !== 'rows' || !Array.isArray(content.rows))
			return invalid("A table document's content is { rows: [...] } and nothing else");
		const rows = content.rows as unknown[];
		if (rows.length > KIT_MAX_ROWS)
			return {
				code: 'DOCUMENT_CONTENT_TOO_LARGE',
				message: `A table holds at most ${KIT_MAX_ROWS} rows, not ${rows.length}`,
			};
		const { properties = {}, required = [] } = schema ?? ({} as Partial<KitRowSchemaV1>);
		const left = new Map(kept);
		for (const [index, row] of rows.entries()) {
			if (!isPlain(row)) return invalid(`Row ${index} is not an object`, index);
			for (const name of required)
				if (!Object.hasOwn(row, name) || row[name] === null || row[name] === undefined)
					return invalid(`Row ${index} needs \`${name}\``, index, name);
			for (const [name, value] of Object.entries(row)) {
				const property = Object.hasOwn(properties, name) ? properties[name] : undefined;
				if (
					property
						? value !== null && !cellFits(property, value)
						: value !== null && !['string', 'number', 'boolean'].includes(typeof value)
				)
					return invalid(
						`Row ${index}'s \`${name}\` is not a value ${property ? 'its column admits' : 'a cell holds'}`,
						index,
						name
					);
			}
			// The undeclared fields as one stored row held them: each stored row's once.
			const signature = signatureOf(row, properties);
			if (signature !== undefined) {
				const count = left.get(signature) ?? 0;
				const name = Object.keys(row).find((key) => !Object.hasOwn(properties, key)) as string;
				if (count === 0)
					return invalid(
						`Row ${index}'s \`${name}\` is not a column of this table, and no stored row holds it with these values`,
						index,
						name
					);
				left.set(signature, count - 1);
			}
		}
	}
	const bytes = new TextEncoder().encode(JSON.stringify(content)).length;
	return bytes > KIT_CONTENT_MAX_BYTES
		? {
				code: 'DOCUMENT_CONTENT_TOO_LARGE',
				message: `A kit document's content is at most ${KIT_CONTENT_MAX_BYTES} bytes of JSON, not ${bytes}`,
			}
		: undefined;
}

/** A row's undeclared fields with their values, in name order, or undefined for a row with none. */
function signatureOf(row: Record<string, unknown>, declared: object): string | undefined {
	const fields = Object.entries(row)
		.filter(([name]) => !Object.hasOwn(declared, name))
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return fields.length ? JSON.stringify(fields) : undefined;
}

/** Each row's undeclared fields with their values, one entry per row that has any. */
function undeclared(content: unknown, schema: KitRowSchemaV1 | undefined): string[] {
	const rows = (content as { rows?: unknown } | null)?.rows;
	if (!Array.isArray(rows)) return [];
	const declared = schema?.properties ?? {};
	return rows.flatMap((row) => {
		const signature = isPlain(row) ? signatureOf(row, declared) : undefined;
		return signature === undefined ? [] : [signature];
	});
}

/** The SHA-256 of `content`'s JSON, in hex. */
async function digestOf(content: unknown): Promise<string> {
	const hash = await globalThis.crypto.subtle.digest(
		'SHA-256',
		new TextEncoder().encode(JSON.stringify(content))
	);
	return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** {@link kitContentProblem}'s `kept`: how many stored rows hold each set of undeclared fields with their values. */
export function keptOf(schema: KitRowSchemaV1 | undefined, content: unknown): Map<string, number> {
	const kept = new Map<string, number>();
	for (const signature of undeclared(content, schema))
		kept.set(signature, (kept.get(signature) ?? 0) + 1);
	return kept;
}

/**
 * Who wrote the content a read gave, set on the call's context from the very row the result came from, so the copilot's
 * taint labels it by that writer and not by a later one (`copilot/taint.ts`, 13.1). A registered symbol, so the two
 * chunks share no module.
 */
export const KIT_GIVEN_BY: unique symbol = Symbol.for('loam.kit-given-by') as never;

function givenBy(context: CommandContext, row: KitContentRowV1): void {
	(context as unknown as Record<symbol, unknown>)[KIT_GIVEN_BY] = row.writer;
}

export interface KitContentDeps {
	scope: ScopeRuntime;
	store: DataAdapter;
	check: DocumentCheck;
	/** The artifact an installed instance runs, or undefined for any other (3.7): its writes keep `artifact:<id>`. */
	artifactOf?(instance: string): string | undefined;
}

/** What `late-documents` asks of this chunk: a kit document's first content, its export and its import. */
export interface KitContentHooks {
	/** The row `document-create` writes with a kit type's record: revision 0, the empty content and the descriptor. */
	created(
		record: DocumentRecordV1,
		type: RegisteredTypeV1,
		context: CommandContext
	): TypedBatchOperation;
	/** The stored content, for `document-export`'s envelope, or undefined for a document with none. */
	exported(record: DocumentRecordV1, context: CommandContext): Promise<KitContentV1 | undefined>;
	/** The row `document-import` writes with a kit type's record, or the refusal of its content. */
	imported(
		record: DocumentRecordV1,
		type: RegisteredTypeV1,
		content: unknown,
		context: CommandContext
	): TypedBatchOperation | CommandResult<never>;
	/** The removals of a document's content and its claims, in the batch that deletes its record. */
	purge(document: string): Promise<TypedBatchOperation[]>;
}

export interface KitContentParts extends KitContentHooks {
	commands: ZodCommandDefinition[];
}

export function createKitContent(deps: KitContentDeps, kit: DocumentKit): KitContentParts {
	const { store, check, scope } = deps;
	const { z, define, success, kernelFailure } = kit;
	const {
		boolean,
		int,
		maxLength,
		minimum,
		minLength,
		number,
		optional,
		strictObject,
		string,
		unknown,
	} = z;
	const claimId = (document: string, revision: number) => `${document}\u0000${revision}`;
	const claim = (record: DocumentRecordV1, revision: number): TypedBatchOperation => ({
		op: 'create',
		table: KIT_CLAIM_TABLE,
		data: {
			id: claimId(record.id, revision),
			workspace: record.workspace,
			document: record.id,
			revision,
		},
		createOnly: true,
	});
	const unclaim = (document: string, revision: number): TypedBatchOperation => ({
		op: 'remove',
		table: KIT_CLAIM_TABLE,
		id: claimId(document, revision),
	});
	const callOf = (context: CommandContext) => context as CommandContext & KernelFieldContext;
	const isRefusal = (found: unknown): found is CommandResult<never> =>
		typeof found === 'object' && found !== null && 'success' in found;
	/** The same bytes as a missing document's (4.2): an app learns nothing of another type's documents (13.1). */
	const notFound = (): CommandResult<never> =>
		kernelFailure(
			'DOCUMENT_NOT_FOUND',
			'No document with that id is available to you',
			'List the documents you can open with document-list'
		);
	/** Who writes, as 13.1 keeps it: an artifact's instance by its artifact, another app by its instance, else null. */
	const writerOf = (context: CommandContext): string | null => {
		const caller = callOf(context).caller;
		if (caller === undefined) return null;
		const artifact = deps.artifactOf?.(caller);
		return artifact === undefined ? caller : `artifact:${artifact}`;
	};
	const rowOf = (
		record: DocumentRecordV1,
		type: Pick<RegisteredTypeV1, 'kit' | 'rowSchema'>,
		revision: number,
		content: KitContentV1,
		writer: string | null,
		priorWriter?: string | null
	): KitContentRowV1 => ({
		id: record.id,
		workspace: record.workspace,
		document: record.id,
		revision,
		content,
		writer,
		...(priorWriter === undefined ? {} : { priorWriter }),
		kit: type.kit as 'text' | 'table',
		...(type.rowSchema ? { rowSchema: type.rowSchema } : {}),
	});
	const put = (row: KitContentRowV1): TypedBatchOperation => ({
		op: 'put',
		table: KIT_CONTENT_TABLE,
		id: row.id,
		data: row as unknown as Record<string, unknown>,
	});
	const read = (document: string, context: CommandContext) => {
		check.order(context, `kit:${document}`)?.read();
		return store.get<KitContentRowV1>(KIT_CONTENT_TABLE, document);
	};
	const refused = (problem: ContentProblem): CommandResult<never> =>
		kernelFailure(
			problem.code,
			problem.message,
			problem.code === 'DOCUMENT_CONTENT_TOO_LARGE'
				? 'Split the document, or keep fewer or shorter rows'
				: problem.row === undefined
					? "Pass the content its type's editor holds: a string for text, { rows } for a table"
					: `Fix row ${problem.row}${problem.property ? `'s \`${problem.property}\`` : ''} to its column, then save again`,
			problem.row === undefined
				? {}
				: {
						details: {
							row: problem.row,
							...(problem.property === undefined ? {} : { property: problem.property }),
						},
					}
		);

	const stale = (
		record: DocumentRecordV1,
		expected: number,
		revision: number
	): CommandResult<never> =>
		kernelFailure(
			'DOCUMENT_REVISION_CONFLICT',
			`\`${record.title}\` is at revision ${revision}, not ${expected}: someone saved it since you read it`,
			`Read it again with document-content-get { document: "${record.id}" }, then save from that revision`,
			{ details: { revision } }
		);

	/**
	 * 4.2's check, then 13.1's: the record, its registered type (undefined once its app is gone) and its content row, or
	 * the refusal. An app reaches only a document of a type its own manifest declares; any other is `DOCUMENT_NOT_FOUND`,
	 * whether it exists or not.
	 */
	async function found(
		document: string,
		name: string,
		context: CommandContext
	): Promise<
		| { record: DocumentRecordV1; type: RegisteredTypeV1 | undefined; row: KitContentRowV1 }
		| CommandResult<never>
	> {
		const caller = callOf(context).caller;
		/** `record`'s type. An app that is off has none here, so one found says that its app was on (#5933). */
		const typeOf = (record: DocumentRecordV1) => {
			const found = check.types(context).types.get(record.type);
			if (found) kit.passes(context, 'app', found.instance, true);
			return found;
		};
		const owns = (record: DocumentRecordV1 | null) => {
			const type = record ? typeOf(record) : undefined;
			return type !== undefined && type.instance === caller && type.editorKind === 'kit';
		};
		// An app's call: another type's document is not found before 4.2's check, whose trash and archive refusals
		// name the document's title.
		if (caller !== undefined && !owns(await store.get<DocumentRecordV1>(RECORD_TABLE, document)))
			return notFound();
		const record = await check.find(document, name, context);
		if (isRefusal(record)) return record;
		const type = typeOf(record);
		if (caller !== undefined && !owns(record)) return notFound();
		const row = await read(record.id, context);
		return row
			? { record, type, row }
			: kernelFailure(
					'DOCUMENT_NOT_KIT',
					// A connected app's words go only where they are marked as its own (D263), and no refusal is.
					`${record.source ? 'That document' : `\`${record.title}\``} is not a kit document: its type's own app keeps its content`,
					record.source
						? 'Read it with its own app'
						: `Read it through its type's commands, or export it with document-export { document: "${record.id}" }`
				);
	}

	const documentId = string().check(minLength(1), maxLength(128));
	const ID_JSON = { type: 'string', minLength: 1, maxLength: 128 } as JsonSchema;
	const getInput = strictObject({ document: documentId });
	const setInput = strictObject({
		document: documentId,
		expectedRevision: number().check(int(), minimum(0)),
		content: unknown(),
		// An undo's own (13.1): the writer the row had before is written back. An app's call keeps its own writer.
		undo: optional(boolean()),
	});

	const get = define<
		typeof getInput,
		{ document: string; kit: string; revision: number; content: KitContentV1 }
	>({
		name: 'document-content-get',
		title: "Read a kit document's content",
		description:
			"Read the content of a document whose type uses the shell's text or table editor, with its revision",
		category: 'document',
		executionTime: 'instant',
		mutation: false,
		input: getInput,
		jsonSchema: {
			type: 'object',
			properties: { document: ID_JSON },
			required: ['document'],
			additionalProperties: false,
		} as JsonSchema,
		async handler(input, context) {
			const held = await found(input.document, 'document-content-get', context);
			if (isRefusal(held)) return held;
			const { row } = held;
			givenBy(context, row);
			return success({
				document: row.document,
				kit: row.kit,
				revision: row.revision,
				content: row.content,
				// The stored descriptor, so a table whose app is gone still draws its columns (13.1).
				...(row.rowSchema ? { rowSchema: row.rowSchema } : {}),
			});
		},
	});

	const set = define<typeof setInput, { revision: number }>({
		name: 'document-content-set',
		title: "Save a kit document's content",
		description:
			"Replace the content of a document whose type uses the shell's text or table editor, at the revision you read",
		category: 'document',
		executionTime: 'instant',
		mutation: true,
		undoable: true,
		input: setInput,
		jsonSchema: {
			type: 'object',
			properties: {
				document: ID_JSON,
				expectedRevision: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
				// A string for text, `{ rows }` for a table: the handler checks it against the type (13.1).
				content: {},
				undo: { type: 'boolean' },
			},
			required: ['document', 'expectedRevision', 'content'],
			additionalProperties: false,
		} as unknown as JsonSchema,
		// After every earlier change to this record, so each write reads the revision the last one wrote (4.1).
		handler: (input, context) =>
			check.serial(input.document, async () => {
				const held = await found(input.document, 'document-content-set', context);
				if (isRefusal(held)) return held;
				const { record, type, row } = held;
				if (!type)
					return kernelFailure(
						'DOCUMENT_TYPE_UNAVAILABLE',
						`No app this workspace runs provides the document type '${record.type}', so \`${record.title}\` is read-only`,
						'Install the app that provides it again; its content is kept'
					);
				if (type.kit !== row.kit)
					return kernelFailure(
						'DOCUMENT_TYPE_MISMATCH',
						`\`${record.title}\` holds ${row.kit} content, and its type '${type.id}' is no longer a ${row.kit} type`,
						'Read it with document-content-get or export it; it opens read-only'
					);
				if (input.expectedRevision !== row.revision)
					return stale(record, input.expectedRevision, row.revision);
				// Past `inputBytes`, the journal keeps the call without its input (4.4), so a write that
				// large is refused whatever its content: a taken write journals whole, for replay (13.1).
				const bound = check.inputBytes();
				const bytes = new TextEncoder().encode(JSON.stringify(input)).length;
				if (bytes > bound) {
					kit.markOversized(scope, context);
					return refused({
						code: 'DOCUMENT_CONTENT_TOO_LARGE',
						message: `This write is ${bytes} bytes of JSON, over this workspace's ${bound}-byte input limit`,
					});
				}
				// What the stored rows hold (13.1); an undo that restores the replaced content exactly, whatever the schema is
				// now, keeps that content's own.
				const restores =
					input.undo === true &&
					row.priorDigest !== undefined &&
					(await digestOf(input.content)) === row.priorDigest;
				const problem = kitContentProblem(
					type.kit as 'text' | 'table',
					type.rowSchema,
					input.content,
					keptOf(type.rowSchema, restores ? input.content : row.content)
				);
				if (problem) return refused(problem);
				const own = writerOf(context);
				const writer = restores && own === null ? (row.priorWriter ?? null) : own;
				const next = {
					...rowOf(
						record,
						type,
						row.revision + 1,
						input.content as KitContentV1,
						writer,
						row.writer
					),
					priorDigest: await digestOf(row.content),
				};
				check.order(context, `kit:${record.id}`)?.wrote();
				// The record's stamp with its content, so `document-list`'s recents follow a save (3), in one batch,
				// with the revision's claim: another kernel's write of the same revision conflicts there.
				try {
					await check.put(
						{ ...record, ...kit.stampOf(record, {}, context) },
						[claim(record, next.revision), put(next)],
						context.traceId
					);
				} catch (cause) {
					const now = await store.get<KitContentRowV1>(KIT_CONTENT_TABLE, record.id);
					if (!now || now.revision === row.revision) throw cause;
					return stale(record, input.expectedRevision, now.revision);
				}
				scope.note(context.traceId, { document: record.id });
				const undoArgs = {
					document: record.id,
					expectedRevision: next.revision,
					content: row.content,
					undo: true,
				};
				// An undo is a write like any (4.4): one over `inputBytes`, or one the current schema refuses (the first write
				// after a reinstall added a required column), would be refused, so none is offered.
				const undoable =
					new TextEncoder().encode(JSON.stringify(undoArgs)).length <= bound &&
					kitContentProblem(
						type.kit as 'text' | 'table',
						type.rowSchema,
						row.content,
						keptOf(type.rowSchema, row.content)
					) === undefined;
				return !undoable
					? success({ revision: next.revision })
					: success({ revision: next.revision }, { undoCommand: 'document-content-set', undoArgs });
			}),
	});

	return {
		commands: [get, set] as unknown as ZodCommandDefinition[],
		created: (record, type, context) =>
			put(rowOf(record, type, 0, type.kit === 'table' ? { rows: [] } : '', writerOf(context))),
		async exported(record, context) {
			const row = await read(record.id, context);
			if (row) givenBy(context, row);
			return row?.content;
		},
		imported(record, type, content, context) {
			const problem = kitContentProblem(type.kit as 'text' | 'table', type.rowSchema, content);
			return problem
				? refused(problem)
				: put(rowOf(record, type, 0, content as KitContentV1, writerOf(context)));
		},
		async purge(document) {
			// The content and every claim it made.
			const claims: Array<{ revision: number }> = [];
			for (let offset = 0; ; offset += PAGE) {
				const page = await store.list<{ revision: number }>(KIT_CLAIM_TABLE, {
					document,
					limit: PAGE,
					offset,
				});
				claims.push(...page.data);
				if (page.data.length < PAGE) break;
			}
			return [
				{ op: 'remove', table: KIT_CONTENT_TABLE, id: document },
				...claims.map((each) => unclaim(document, each.revision)),
			];
		},
	};
}
