/**
 * @fileoverview `ui.documents` (documents specification, 2.1; D23, D46, D79): each type's rules beyond the
 * schema, served from phase 2's step 9. Each has a case in `profile-cases.json`, or in
 * `connected-documents.test.ts` for a connected app's type. A template's `content`
 * against its type's `content_schema` is `app check`'s and `app pack`'s, which read the files (2.1).
 *
 * A kit type (phase 7 specification, 13.1, D229), `editor = { kit = "text" | "table" }` in manifest version 5, keeps
 * the id and `scope_levels` rules; the shell holds every key of a native or view type's content for it, so each is
 * `MANIFEST_KIT_KEY_REFUSED`, and a table's `row_schema` is held to {@link flatSchemaProblem}, as a trigger's payload
 * schema is (13.2).
 *
 * A connected app's type (D263), of kind `mounted`, names the app's own commands that list, make, rename, remove and
 * restore what it holds, and the kinds it makes (D271). The app keeps the content, so it declares none of the keys of a
 * type whose content Loam holds.
 */

import { inputSchemaProblem } from './core-rules.js';
import { deriveMutation, mountEntryMeans, mountToolKey } from './naming.js';
import { notPlainRead, notPlainWrite } from './plain-read.js';
import type { ManifestRefusalCode, ManifestV6 } from './types.js';

type MountTool = NonNullable<NonNullable<ManifestV6['mount']>['tools']>[number];

type Refuse = (
	code: ManifestRefusalCode,
	pointer: string,
	message: string,
	suggestion: string
) => void;

/** Phase 5's identifier rule (its 4.5), for a flat schema's property names and string `enum` values (13.1). */
export const FLAT_SCHEMA_IDENTIFIER = /^[A-Za-z0-9_.-]{1,64}$/;

/** 13.1's bounds of a flat schema: its properties, a property's `enum` values, `maxLength` and `title`. */
export const FLAT_SCHEMA_LIMITS = Object.freeze({
	properties: 32,
	enum: 32,
	maxLength: 4096,
	title: 80,
});

/** The keys a kit type may not hold: the shell holds each for it (13.1). */
export const KIT_REFUSED_KEYS = Object.freeze([
	'content_schema',
	'content_version',
	'instance_commands',
	'autosave_ms',
	'export_command',
	'import_command',
	'embed',
	'inspector',
	'binding',
	'templates',
	'expose',
] as const);

const FLAT_TYPES = new Set(['string', 'number', 'integer', 'boolean']);
const FLAT_ROOT_KEYS = new Set(['type', 'properties', 'required', 'additionalProperties']);
const FLAT_PROPERTY_KEYS = new Set(['type', 'title', 'enum', 'minimum', 'maximum', 'maxLength']);

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const fitsType = (type: string, value: unknown): boolean =>
	type === 'string'
		? typeof value === 'string'
		: type === 'boolean'
			? typeof value === 'boolean'
			: typeof value === 'number' &&
				Number.isFinite(value) &&
				(type === 'number' || Number.isInteger(value));

/**
 * What breaks 13.1's flat schema, as `[pointer below the schema, problem]`, or undefined: `{ type = "object",
 * properties, required?, additionalProperties = false }` with 1 to 32 properties named by phase 5's identifier rule,
 * each `{ type, title?, enum?, minimum?, maximum?, maxLength? }` of `string`, `number`, `integer` or `boolean`, an
 * `enum` of 1 to 32 values of that type (strings by the identifier rule), `minimum` and `maximum` for a number,
 * `maxLength` (at most 4,096) for a string, `title` 1 to 80 characters. Nothing nests.
 */
export function flatSchemaProblem(schema: unknown): [string, string] | undefined {
	if (!isRecord(schema)) return ['', 'it is not a table'];
	for (const key of Object.keys(schema))
		if (!FLAT_ROOT_KEYS.has(key)) return [`/${key}`, `\`${key}\` is not a key of a flat schema`];
	if (schema.type !== 'object') return ['/type', '`type` is `"object"`'];
	if (schema.additionalProperties !== false)
		return ['/additionalProperties', '`additionalProperties` is `false`'];
	const properties = schema.properties;
	if (!isRecord(properties)) return ['/properties', '`properties` is a table'];
	const names = Object.keys(properties);
	if (names.length < 1 || names.length > FLAT_SCHEMA_LIMITS.properties)
		return ['/properties', `it holds 1 to ${FLAT_SCHEMA_LIMITS.properties} properties`];
	for (const name of names) {
		const at = `/properties/${name.replaceAll('~', '~0').replaceAll('/', '~1')}`;
		if (!FLAT_SCHEMA_IDENTIFIER.test(name))
			return [at, `the property name breaks the identifier rule ${FLAT_SCHEMA_IDENTIFIER.source}`];
		const property = properties[name];
		if (!isRecord(property)) return [at, 'a property is a table'];
		for (const key of Object.keys(property))
			if (!FLAT_PROPERTY_KEYS.has(key))
				return [`${at}/${key}`, `\`${key}\` is not a key of a flat property: nothing nests`];
		const type = property.type;
		if (typeof type !== 'string' || !FLAT_TYPES.has(type))
			return [`${at}/type`, '`type` is `string`, `number`, `integer` or `boolean`'];
		const title = property.title;
		// Characters as JSON Schema counts them, code points, not UTF-16 units.
		const titleLength = typeof title === 'string' ? [...title].length : 0;
		if (
			title !== undefined &&
			(typeof title !== 'string' || titleLength < 1 || titleLength > FLAT_SCHEMA_LIMITS.title)
		)
			return [`${at}/title`, `\`title\` is 1 to ${FLAT_SCHEMA_LIMITS.title} characters`];
		if (property.enum !== undefined) {
			const values = property.enum;
			if (
				!Array.isArray(values) ||
				values.length < 1 ||
				values.length > FLAT_SCHEMA_LIMITS.enum ||
				new Set(values).size !== values.length
			)
				return [`${at}/enum`, `\`enum\` holds 1 to ${FLAT_SCHEMA_LIMITS.enum} distinct values`];
			for (const value of values) {
				if (!fitsType(type, value)) return [`${at}/enum`, `each \`enum\` value is a ${type}`];
				if (typeof value === 'string' && !FLAT_SCHEMA_IDENTIFIER.test(value))
					return [
						`${at}/enum`,
						`an \`enum\` value breaks the identifier rule ${FLAT_SCHEMA_IDENTIFIER.source}`,
					];
			}
		}
		const numeric = type === 'number' || type === 'integer';
		for (const bound of ['minimum', 'maximum'] as const)
			if (property[bound] !== undefined && (!numeric || !fitsType('number', property[bound])))
				return [`${at}/${bound}`, `\`${bound}\` is a number, of a number's property`];
		if (
			numeric &&
			typeof property.minimum === 'number' &&
			typeof property.maximum === 'number' &&
			property.minimum > property.maximum
		)
			return [`${at}/minimum`, '`minimum` is at most `maximum`'];
		const maxLength = property.maxLength;
		if (
			maxLength !== undefined &&
			(type !== 'string' ||
				typeof maxLength !== 'number' ||
				!Number.isInteger(maxLength) ||
				maxLength < 0 ||
				maxLength > FLAT_SCHEMA_LIMITS.maxLength)
		)
			return [
				`${at}/maxLength`,
				`\`maxLength\` is a string's, an integer of 0 to ${FLAT_SCHEMA_LIMITS.maxLength}`,
			];
	}
	const required = schema.required;
	if (required !== undefined) {
		if (
			!Array.isArray(required) ||
			new Set(required).size !== required.length ||
			required.some((name) => typeof name !== 'string' || !Object.hasOwn(properties, name))
		)
			return ['/required', '`required` names distinct properties of `properties`'];
	}
	return undefined;
}

/** A type's id: the plugin's id, or `<plugin id>-<name>` (2.1). */
const TYPE_ID = /^[a-z][a-z0-9]{0,31}(-[a-z][a-z0-9]{0,31})?$/;

type DocumentType = NonNullable<NonNullable<ManifestV6['ui']>['documents']>[number];

/** A native or view type, which the schema holds to every key a kit type leaves out (13.1). */
export type NativeDocumentType = DocumentType &
	Required<
		Pick<
			DocumentType,
			| 'icon'
			| 'editor'
			| 'content_schema'
			| 'content_version'
			| 'instance_commands'
			| 'binding'
			| 'templates'
		>
	>;

/** A kit type (13.1, D229): `editor = { kit }`. */
export type KitDocumentType = DocumentType & { editor: { kit: 'text' | 'table' } };

/** A connected app's type (D263): what it holds in a project is what its `list` command answers. */
export type ConnectedDocumentType = DocumentType & Required<Pick<DocumentType, 'list'>>;

/** The commands a connected app's type names (D263). */
export const CONNECTED_COMMANDS = Object.freeze([
	'list',
	'open',
	'create',
	'rename',
	'remove',
	'restore',
] as const);

/** Of those, the ones Loam runs by itself, so each only reads: to list what the app holds, and to show one (D270). */
const READ_BY_LOAM = Object.freeze({ list: 'lists documents', open: 'shows a document' } as const);

/** The others change a document, for whoever asked Loam to (D271). */
const WRITTEN_FOR = Object.freeze({
	create: 'make',
	rename: 'rename',
	remove: 'remove',
	restore: 'restore',
} as const);

/** Why neither kind is a person's alone (#6402), to follow "it". */
const FOR_PEOPLE = 'is for a person to run themselves';

/** The keys a connected app's type may hold (D263). */
const CONNECTED_KEYS: ReadonlySet<string> = new Set([
	'id',
	'title',
	'icon',
	'kinds',
	...CONNECTED_COMMANDS,
]);

/** A connected type's rules (D263): only its own keys, in projects, naming tools the manifest lists. */
function connectedRules(
	manifest: ManifestV6,
	type: DocumentType,
	at: string,
	refuse: Refuse
): void {
	for (const key of Object.keys(type)) {
		if (CONNECTED_KEYS.has(key)) continue;
		refuse(
			'MANIFEST_SURFACE_KIND',
			`${at}/${key}`,
			`A connected app's document type has no \`${key}\`: the app keeps the document and its editor.`,
			`Remove \`${key}\`.`
		);
	}
	if (type.list === undefined) {
		refuse(
			'MANIFEST_SURFACE_KIND',
			`${at}/list`,
			"A connected app's document type names the command that lists what the app holds, and this one names none.",
			'Add `[ui.documents.list]` with `command`, and with `items`, the key of its data that holds the array.'
		);
	}
	const { only, tools } = manifest.mount ?? {};
	// Where the manifest names no tool, connecting finds out what the server has.
	const named = only ?? (tools?.length ? tools.map(({ tool }) => tool) : undefined);
	/** What any entry that comes to the same command says against it, however it spells the tool (#6172). */
	const against = (asked: string, why: (entry: MountTool) => string | undefined) =>
		(tools ?? [])
			.filter((entry) =>
				entry.people_only
					? mountEntryMeans(manifest, entry, asked)
					: mountToolKey(manifest, entry.tool) === mountToolKey(manifest, asked)
			)
			.map(why)
			.find((each) => each !== undefined);
	for (const part of ['list', 'open'] as const) {
		const asked = type[part]?.command;
		if (asked === undefined) continue;
		const why = against(asked, ({ effects, sends, people_only }) =>
			people_only
				? FOR_PEOPLE
				: notPlainRead({ mutation: effects !== undefined && deriveMutation(effects), sends })
		);
		if (why === undefined) continue;
		refuse(
			'DOCUMENT_COMMAND_INVALID',
			`${at}/${part}/command`,
			`\`${asked}\` ${why}, and Loam ${READ_BY_LOAM[part]} by itself, so it runs only a command that reads.`,
			'Name a command that only reads, with `effects = ["inspect"]`, no `sends` and no `people_only`.'
		);
	}
	for (const part of ['create', 'rename', 'remove', 'restore'] as const) {
		const asked = type[part]?.command;
		if (asked === undefined) continue;
		const why = against(asked, ({ tool, effects, sends, people_only }) => {
			if (people_only) return FOR_PEOPLE;
			const external = effects?.includes('external');
			return notPlainWrite(
				{
					mutation: effects && deriveMutation(effects),
					// As the kernel reads it: `external` sends, unless the tool's own entry says that it does not (#6172).
					sends: tool === asked ? (sends ?? external) : sends || external,
				},
				part === 'remove'
			);
		});
		if (why === undefined) continue;
		refuse(
			'DOCUMENT_COMMAND_INVALID',
			`${at}/${part}/command`,
			`\`${asked}\` ${why}, so Loam does not run it to ${WRITTEN_FOR[part]} documents.`,
			why === 'only reads'
				? 'Name the command that does it, or correct its `effects`.'
				: why === FOR_PEOPLE
					? 'Name a command that is not `people_only`: an agent works with documents too.'
					: 'Name a command that changes the document and nothing else. Set `sends = false` where `external` only does its own work.'
		);
	}
	if (type.restore && !type.remove) {
		refuse(
			'MANIFEST_SURFACE_KIND',
			`${at}/restore`,
			'`restore` brings back what `remove` took away, and this type names no `remove`.',
			'Add `[ui.documents.remove]`, or remove `restore`.'
		);
	}
	kindRules(type, at, refuse);
	for (const [part, fields] of [
		['create', [type.create?.title ?? 'title', type.create?.kind, type.create?.request]],
		['rename', [type.rename?.id ?? 'id', type.rename?.title ?? 'title']],
	] as const) {
		const inputs = fields.filter((field) => field !== undefined);
		if (!type[part] || new Set(inputs).size === inputs.length) continue;
		refuse(
			'DOCUMENT_COMMAND_INVALID',
			`${at}/${part}`,
			`\`${part}\` names one input for two things.`,
			'Give each its own input of the command.'
		);
	}
	for (const part of CONNECTED_COMMANDS) {
		const command = type[part]?.command;
		if (command === undefined || named?.includes(command) !== false) continue;
		refuse(
			'DOCUMENT_COMMAND_INVALID',
			`${at}/${part}/command`,
			`\`${command}\` is not a tool this manifest lists under \`mount\`.`,
			"Name the server's own tool, and list it in `mount.only`, or in `[[mount.tools]]` where there is no `only`."
		);
	}
}

/** A type's kinds (D271): each once, sent to `create` and read from `list`, neither of which means anything without them. */
function kindRules({ kinds, create, list }: DocumentType, at: string, refuse: Refuse): void {
	const seen = new Set<string>();
	(kinds ?? []).forEach(({ id }, index) => {
		if (seen.has(id))
			refuse(
				'MANIFEST_DUPLICATE',
				`${at}/kinds/${index}/id`,
				`The kind \`${id}\` is repeated.`,
				'Give each kind its own id.'
			);
		seen.add(id);
	});
	for (const [part, held, what] of [
		['create', create, 'the input that takes the kind'],
		['list', list, 'the key of an entry that says its kind'],
	] as const) {
		if (!held || (held.kind === undefined) === (kinds === undefined)) continue;
		refuse(
			'MANIFEST_SURFACE_KIND',
			held.kind === undefined ? `${at}/${part}` : `${at}/${part}/kind`,
			held.kind === undefined
				? `A type with \`kinds\` names ${what}, and its \`${part}\` names none.`
				: `\`${part}.kind\` is ${what}, and this type has no \`kinds\`.`,
			held.kind === undefined ? `Add \`kind\` to \`${part}\`.` : 'Add `kinds`, or remove `kind`.'
		);
	}
}

/** Whether a declared type is a kit type, whose content and editor are the shell's (13.1). */
export function isKitDocumentType(type: DocumentType): type is KitDocumentType {
	return type.editor?.kit !== undefined;
}

/** A kit type's rules (13.1): no key of a native type's content, and a table's flat `row_schema`. */
function kitRules(type: DocumentType, at: string, refuse: Refuse): void {
	const held = type as Record<string, unknown>;
	for (const key of KIT_REFUSED_KEYS) {
		if (held[key] === undefined) continue;
		refuse(
			'MANIFEST_KIT_KEY_REFUSED',
			`${at}/${key}`,
			`A kit type has no \`${key}\`: the shell holds it for the type.`,
			`Remove \`${key}\`.`
		);
	}
	if (type.editor?.kit === 'text') {
		if (type.row_schema !== undefined) {
			refuse(
				'MANIFEST_KIT_KEY_REFUSED',
				`${at}/row_schema`,
				'A `text` kit type has no `row_schema`: only a table has rows.',
				'Remove `row_schema`, or set `editor = { kit = "table" }`.'
			);
		}
		return;
	}
	if (type.row_schema === undefined) {
		refuse(
			'MANIFEST_KIT_SCHEMA_REFUSED',
			`${at}/row_schema`,
			'A `table` kit type declares `row_schema`, the schema of a row.',
			'Declare `row_schema` as a flat object of typed properties (13.1).'
		);
		return;
	}
	const [below, problem] = flatSchemaProblem(type.row_schema) ?? [];
	if (problem !== undefined) {
		refuse(
			'MANIFEST_KIT_SCHEMA_REFUSED',
			`${at}/row_schema${below}`,
			`This \`row_schema\` is refused: ${problem}.`,
			'Keep the schema flat: an object of 1 to 32 typed properties, with no nesting.'
		);
	}
}

/** Whether a command's packed input schema requires each property, as a string where `string` says so. */
function takes(command: { input_schema?: unknown } | undefined, names: string[]): boolean {
	const schema = command?.input_schema as
		| { properties?: Record<string, { type?: unknown }>; required?: unknown[] }
		| undefined;
	return names.every(
		(name, index) =>
			schema?.required?.includes(name) === true &&
			(index > 0 || schema.properties?.[name]?.type === 'string')
	);
}

/** `ui.documents`' rules, for a manifest that passed the schema. `element` checks a custom element name. */
export function documentRules(
	manifest: ManifestV6,
	refuse: Refuse,
	element: (name: string | undefined, pointer: string) => void
): void {
	const types = manifest.ui?.documents;
	if (!types) return;
	const { id: plugin, kind } = manifest.plugin;
	// Before version 5 a mounted app declares none; `versionKeyFindings` names the version for the keys that need it.
	if (kind === 'mounted' && manifest.manifest_version < 5) {
		refuse(
			'MANIFEST_SURFACE_KIND',
			'/ui/documents',
			'A connected app may declare a document type only from `manifest_version = 5`, with the command that lists what it holds.',
			'Set `manifest_version = 5` and add `[ui.documents.list]`, or remove `ui.documents`.'
		);
		return;
	}
	// A kit type's content is the shell's (13.1, D216), so only a native or view type needs the app's store.
	if (
		kind !== 'mounted' &&
		types.some((type) => type.editor?.kit === undefined) &&
		!(manifest.grants ?? []).some((grant) => grant.name === 'store')
	) {
		refuse(
			'GRANT_REQUIRED',
			'/ui/documents',
			"A document type's content lives in the `store` grant, which this app does not declare.",
			'Declare `[[grants]] name = "store"`.'
		);
	}
	const commands = new Map((manifest.commands ?? []).map((command) => [command.name, command]));
	const levels = manifest.app?.scope_levels ?? ['workspace'];
	const resources = new Set((manifest.ui?.resources ?? []).map((resource) => resource.uri));
	const ids = new Set<string>();
	if (kind === 'mounted' && !levels.includes('project')) {
		refuse(
			'DOCUMENT_SCOPE_INVALID',
			'/app/scope_levels',
			"A connected app's documents are always in a project, and this app takes none.",
			'Add `"project"` to `app.scope_levels`.'
		);
	}
	types.forEach((type, index) => {
		const at = `/ui/documents/${index}`;
		if (!TYPE_ID.test(type.id) || type.id.split('-')[0] !== plugin || ids.has(type.id)) {
			refuse(
				'DOCUMENT_TYPE_ID_INVALID',
				`${at}/id`,
				`\`${type.id}\` is not a type id of this app, or is repeated.`,
				`Use \`${plugin}\` or \`${plugin}-<name>\`, in lowercase letters and digits, once each.`
			);
		}
		ids.add(type.id);
		if (kind === 'mounted') {
			connectedRules(manifest, type, at, refuse);
			return;
		}
		for (const part of [...CONNECTED_COMMANDS, 'kinds'] as const) {
			if (type[part] === undefined) continue;
			refuse(
				'MANIFEST_SURFACE_KIND',
				`${at}/${part}`,
				`\`${part}\` is a connected app's: Loam keeps the documents of a ${kind} app itself.`,
				`Remove \`${part}\`.`
			);
		}
		// The schema takes one with `list` for a connected app's, so it may lack any key below.
		if (type.list !== undefined) return;
		if (type.scope_levels?.some((level) => !levels.includes(level))) {
			refuse(
				'DOCUMENT_SCOPE_INVALID',
				`${at}/scope_levels`,
				"A type's levels are a subset of `app.scope_levels`.",
				`Use only ${levels.join(' and ')}, or widen \`app.scope_levels\`.`
			);
		}
		if (type.editor?.kit !== undefined) {
			kitRules(type, at, refuse);
			return;
		}
		// A native or view type: the keys the schema leaves to the `else` of a kit type (13.1).
		const native = type as NativeDocumentType;
		const [problem, remedy] = inputSchemaProblem(type.content_schema) ?? [];
		if (problem) {
			refuse(
				'MANIFEST_INPUT_SCHEMA_INVALID',
				`${at}/content_schema`,
				`This \`content_schema\` is refused: ${problem}.`,
				remedy ?? 'Declare a `type: object` schema Zod can read.'
			);
		}
		const command = (name: string | undefined, pointer: string, ok: boolean, rule: string) => {
			if (name !== undefined && (!commands.has(name) || !ok)) {
				refuse(
					'DOCUMENT_COMMAND_INVALID',
					pointer,
					`\`${name}\` is not a command of this app that ${rule}.`,
					`Declare \`${name}\` so that it ${rule}.`
				);
			}
		};
		const instance = 'takes a required string `document`';
		native.instance_commands.forEach((name, at2) => {
			command(
				name,
				`${at}/instance_commands/${at2}`,
				takes(commands.get(name), ['document']),
				instance
			);
		});
		// Each is one of the type's instance commands, so its content passes 4.2's check and 4.4's bound.
		const listed = (name: string | undefined) => native.instance_commands.includes(name as string);
		const exported = commands.get(native.export_command as string);
		command(
			native.export_command,
			`${at}/export_command`,
			listed(native.export_command) && exported?.effects.join() === 'inspect',
			`is one of \`instance_commands\`, with \`effects = ["inspect"]\``
		);
		command(
			native.import_command,
			`${at}/import_command`,
			listed(native.import_command) &&
				takes(commands.get(native.import_command as string), ['document', 'content']),
			'is one of `instance_commands`, and takes `document` and `content`'
		);
		if (native.row_schema !== undefined) {
			refuse(
				'MANIFEST_KIT_KEY_REFUSED',
				`${at}/row_schema`,
				"`row_schema` is a kit table's, and this type has its own editor.",
				'Remove `row_schema`, or set `editor = { kit = "table" }`.'
			);
		}
		for (const part of ['editor', 'embed'] as const) {
			const surface = native[part];
			if (!surface) continue;
			const pointer = `${at}/${part}`;
			if (
				kind === 'native'
					? surface.element === undefined || surface.resource !== undefined
					: surface.resource === undefined || surface.element !== undefined
			) {
				refuse(
					'MANIFEST_SURFACE_KIND',
					pointer,
					`A ${kind} type's \`${part}\` is ${kind === 'native' ? 'an `element`' : 'a `resource`'} alone.`,
					kind === 'native'
						? 'Name the element, and remove `resource`.'
						: 'Name one of `ui.resources`, and remove `element`.'
				);
			} else if (surface.resource !== undefined && !resources.has(surface.resource)) {
				refuse(
					'MANIFEST_RESOURCE_UNKNOWN',
					`${pointer}/resource`,
					`\`${surface.resource}\` is not in \`ui.resources\`.`,
					'Declare it in `ui.resources`.'
				);
			}
			element(surface.element, `${pointer}/element`);
		}
		if (native.inspector) {
			if (kind !== 'native') {
				refuse(
					'MANIFEST_SURFACE_KIND',
					`${at}/inspector`,
					'A view type has no inspector: it would need a second sandboxed frame.',
					'Remove `inspector`.'
				);
			}
			element(native.inspector.element, `${at}/inspector/element`);
		}
		if (native.binding.model === 'crdt') {
			refuse(
				'BINDING_MODEL_UNAVAILABLE',
				`${at}/binding/model`,
				'`model = "crdt"` waits for the collaboration specification, which chooses a library.',
				'Use `model = "command"` until then.'
			);
		}
		const templates = new Set<string>();
		if (native.templates.length < 1 || native.templates.length > 20) {
			refuse(
				'DOCUMENT_TEMPLATE_INVALID',
				`${at}/templates`,
				'A type has 1 to 20 templates.',
				'Declare at least one template, and at most 20.'
			);
		}
		native.templates.forEach((template, at2) => {
			if (templates.has(template.id)) {
				refuse(
					'DOCUMENT_TEMPLATE_INVALID',
					`${at}/templates/${at2}/id`,
					`The template \`${template.id}\` is repeated.`,
					'Give each template its own id.'
				);
			}
			templates.add(template.id);
		});
	});
}
