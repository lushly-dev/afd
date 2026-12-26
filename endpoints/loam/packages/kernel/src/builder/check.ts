/**
 * @fileoverview `app-check`'s rules for an artifact (phase 7 specification, section 9; 3.7, 5.3; D204, D213, D221):
 * the manifest is a version 5 worker app holding only {@link ARTIFACT_MANIFEST_KEYS} and section 9's grants, its
 * entries the two bundles `app-check` builds; the draft's modules link into those bundles with the SDK's remote entry
 * prepended; a view's code reaches for no DOM global; no code evaluates a string or imports at run time; and every kit
 * name the code writes literally is on the allow-list (a warning); and no command, named without its domain, is a
 * shell command's (4.7: a view's `client.call` reaches the app's own only by its manifest's names). Then phase 1's `checkApp`, which the host injects
 * (D213), reads the files with the bundles at `dist/view.js` and `dist/handlers.js`.
 *
 * The code rules are a check of what the draft's code says, not its sandbox: the worker's policy has no
 * `'unsafe-eval'` and a worker has no DOM (3.2, 3.3), whatever a draft hides from a reading of its syntax.
 *
 * Loaded only by `app-check`, in its own chunk with Acorn and the remote entry's text, so neither `late` nor the
 * artifacts chunk carries them.
 */

import {
	REMOTE_ENTRY_EXPORTS,
	REMOTE_ENTRY_GLOBAL,
	REMOTE_ENTRY_SOURCE,
	REMOTE_ENTRY_VERSION,
} from '@lushly-dev/loam-sdk/remote-bundle';
import type { Node } from 'acorn';
import { SHELL_COMMAND_NAMES } from '../shell-command-names.js';
import {
	AFFORDANCE_FILE,
	type AffordancePromptV1,
	declaredCommands,
	readAffordanceFile,
} from './affordance.js';
import type { KitElementV1 } from './kit-list.js';
import {
	type AnyNode,
	type LinkedModuleV1,
	linkBundle,
	type RemoteEntryV1,
	SDK_REMOTE_SPECIFIER,
	walkScoped,
} from './link.js';
import {
	type AppCheckFindingV1,
	type AppCheckPortV1,
	type AppCheckReportV1,
	isWorkerAppManifest,
} from './records.js';

/** The manifest's path in a draft (5.3). */
export const ARTIFACT_MANIFEST = 'loam-app.toml';

/** Where `app-check` puts each bundle for `checkApp`'s built-file rules, and the draft entry it links (5.3). */
export const ARTIFACT_BUNDLES = Object.freeze({
	view: Object.freeze({ entry: 'src/view.js', path: 'dist/view.js' }),
	handlers: Object.freeze({ entry: 'src/handlers.js', path: 'dist/handlers.js' }),
});

/**
 * The only keys an artifact's manifest may hold (3.7), by table: the plugin's identity, title and domains; the core
 * schema's command keys of 3.7 (mutation derived from `effects`); grants with their reasons; the levels it runs at
 * (D266); `[view]` and `ui.resources`; and milestone C's (13.5; D229, D230): a kit document type, whose editor is a kit only, and
 * `ui.automations`' triggers and actions. Anything else, and any key a later manifest version adds, is
 * `APP_MANIFEST_KEY_REFUSED` until this list names it.
 */
export const ARTIFACT_MANIFEST_KEYS = Object.freeze({
	root: Object.freeze([
		'manifest_version',
		'protocol',
		'afd_contract',
		'plugin',
		'app',
		'view',
		'grants',
		'commands',
		'ui',
	]),
	plugin: Object.freeze(['id', 'title', 'version', 'description', 'kind', 'domains']),
	app: Object.freeze(['scope_levels']),
	view: Object.freeze(['runtime', 'handlers']),
	ui: Object.freeze(['resources', 'documents', 'automations']),
	resource: Object.freeze(['uri', 'path', 'title']),
	document: Object.freeze(['id', 'title', 'icon', 'editor', 'scope_levels', 'row_schema']),
	documentEditor: Object.freeze(['kit']),
	automations: Object.freeze(['triggers', 'actions']),
	trigger: Object.freeze(['event', 'title', 'description', 'schema']),
	grant: Object.freeze(['name', 'reason', 'required']),
	command: Object.freeze([
		'name',
		'title',
		'description',
		'effects',
		'input_schema',
		'destructive',
		'undoable',
		'expose',
	]),
	expose: Object.freeze(['palette', 'agent', 'mcp', 'cli', 'apps']),
});

/** The grants an artifact may hold (section 9): never `calls`, `http`, `secrets` or `collaboration`. */
export const ARTIFACT_GRANTS: readonly string[] = Object.freeze([
	'store',
	'clock',
	'random',
	'projects',
	'documents',
	'settings',
	'events',
]);

/** Phase 5's identifier rule for what reaches a model of an artifact's commands (3.7). */
export const ARTIFACT_IDENTIFIER = /^[A-Za-z0-9_.-]{1,64}$/;

/** At most this many `enum` values per property of an artifact's input schema (3.7, section 17). */
export const ARTIFACT_MAX_ENUM = 32;

/** How deep `app-check` reads an input schema; a deeper one is refused rather than read in part. */
export const ARTIFACT_MAX_SCHEMA_DEPTH = 32;

/** The DOM globals a worker view has none of (section 9). */
const DOM_GLOBALS = new Set(['document', 'window', 'customElements']);
/** Globals that run a string as code or load code at run time (section 9). */
const EVAL_GLOBALS = new Set(['eval', 'Function', 'importScripts']);
/** Names through which code reaches its global scope. */
const GLOBAL_OBJECTS = new Set(['globalThis', 'self']);
/** Timers that run a string argument as code. */
const STRING_TIMERS = new Set(['setTimeout', 'setInterval']);

/** The shell's own copy of the remote entry (5.3). */
export const SHELL_REMOTE_ENTRY: RemoteEntryV1 = Object.freeze({
	global: REMOTE_ENTRY_GLOBAL,
	source: REMOTE_ENTRY_SOURCE,
	exports: REMOTE_ENTRY_EXPORTS,
	version: REMOTE_ENTRY_VERSION,
});

export interface ArtifactCheckOptionsV1 {
	/** The worker-view kit `app-kit-list` lists (4.2). */
	kit: readonly KitElementV1[];
	/** The remote entry to prepend; the shell's own by default. */
	remote?: RemoteEntryV1;
}

export interface ArtifactCheckV1 {
	report: AppCheckReportV1;
	/** The linked bundles, when the check passed. */
	bundles: { view?: string; handlers?: string };
	/** The version of the remote entry the bundles begin with, when the check passed (5.3's digest reads it). */
	remote?: string;
	/** `tests/affordance.json`'s prompts, read against the manifest's commands, when the draft ships the file (13.3). */
	prompts?: AffordancePromptV1[];
}

type Raw = Record<string, unknown>;

const isTable = (value: unknown): value is Raw =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A TOML line's table header (`[a.b]` or `[[a.b]]`), without spaces or quotes, or `undefined`. */
const headerOf = (line: string): string | undefined =>
	/^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(#.*)?$/.exec(line)?.[1]?.replace(/[\s"']/g, '');

/**
 * The line a manifest key is written on, best effort: `grants[1].name` is the `name =` after the second `[[grants]]`
 * header, `plugin.homepage` the `homepage =` in `[plugin]`, and a key in an inline table the line that opens it.
 */
export function keyLine(source: string, key: string): number {
	const lines = source.split(/\r\n|\n|\r/);
	const segments = [...key.matchAll(/([^.[\]]+)(?:\[(\d+)\])?/g)].map((match) => ({
		name: match[1] as string,
		index: match[2] === undefined ? 0 : Number(match[2]),
	}));
	const assigns = (line: string, name: string) =>
		new RegExp(
			`^\\s*(?:"${escapeRegExp(name)}"|'${escapeRegExp(name)}'|${escapeRegExp(name)})\\s*=`
		).test(line);
	// Each table segment narrows the lines searched: `commands[1].expose` is the `[commands.expose]` after the
	// second `[[commands]]` and before the next.
	for (let depth = segments.length - 1; depth >= 1; depth--) {
		let from = 0;
		let to = lines.length;
		let at: number | undefined;
		for (let level = 0; level < depth; level++) {
			const table = segments
				.slice(0, level + 1)
				.map((segment) => segment.name)
				.join('.');
			const headers: number[] = [];
			for (let index = from; index < to; index++)
				if (headerOf(lines[index] as string) === table) headers.push(index);
			if (headers.length === 0 && level < depth - 1) continue;
			at = headers[(segments[level] as { index: number }).index];
			if (at === undefined) break;
			from = at + 1;
			let end = from;
			for (; end < to; end++) {
				const header = headerOf(lines[end] as string);
				if (header !== undefined && (header === table || !header.startsWith(`${table}.`))) break;
			}
			to = end;
		}
		if (at === undefined) continue;
		const leaf = (segments[depth] as { name: string }).name;
		for (
			let next = at + 1;
			next < lines.length && headerOf(lines[next] as string) === undefined;
			next++
		)
			if (assigns(lines[next] as string, leaf)) return next + 1;
		const sub = `${headerOf(lines[at] as string)}.${leaf}`;
		for (let next = from; next < to; next++)
			if (headerOf(lines[next] as string) === sub) return next + 1;
		return at + 1;
	}
	const first = segments[0]?.name ?? '';
	let root = true;
	for (let index = 0; index < lines.length; index++) {
		const header = headerOf(lines[index] as string);
		if (header !== undefined) {
			if (header === first || header.startsWith(`${first}.`)) return index + 1;
			root = false;
		} else if (root && assigns(lines[index] as string, first)) return index + 1;
	}
	return 1;
}

/** The manifest rules of section 9: runtime, grants, keys, identifiers and entries. */
function manifestFindings(raw: Raw, source: string): AppCheckFindingV1[] {
	const out: AppCheckFindingV1[] = [];
	const at = (key: string, code: string, message: string, suggestion: string) =>
		out.push({
			code,
			key,
			path: ARTIFACT_MANIFEST,
			line: keyLine(source, key),
			message,
			suggestion,
		});

	const worker = isWorkerAppManifest(raw);
	if (!worker)
		at(
			'view.runtime',
			'APP_RUNTIME_REFUSED',
			'An artifact must be a version 5 worker app: manifest_version = 5, plugin.kind = "view" and [view] runtime = "worker" (D221)',
			'Set `runtime = "worker"` in `[view]`, `kind = "view"` in `[plugin]` and `manifest_version = 5`'
		);

	listOf(raw.grants).forEach((grant, index) => {
		const name = isTable(grant) ? grant.name : undefined;
		if (typeof name === 'string' && !ARTIFACT_GRANTS.includes(name))
			at(
				`grants[${index}].name`,
				'APP_GRANT_REFUSED',
				`An artifact may not hold the \`${name}\` grant: only ${ARTIFACT_GRANTS.join(', ')} (section 9)`,
				`Remove the \`${name}\` grant; a draft has no network, secrets or calls to other apps`
			);
	});

	const keys = (table: unknown, allowed: readonly string[], prefix: string) => {
		if (!isTable(table)) return;
		for (const key of Object.keys(table))
			if (!allowed.includes(key))
				at(
					`${prefix}${key}`,
					'APP_MANIFEST_KEY_REFUSED',
					`An artifact's manifest may not hold \`${prefix}${key}\`: it is outside ARTIFACT_MANIFEST_KEYS, and its text would reach a copilot (3.7)`,
					'Remove it; describe commands in the README for people'
				);
	};
	const K = ARTIFACT_MANIFEST_KEYS;
	keys(raw, K.root, '');
	keys(raw.plugin, K.plugin, 'plugin.');
	keys(raw.app, K.app, 'app.');
	// Without the workspace, what an app kept outside projects would be out of its person's reach (D266).
	const levels = isTable(raw.app) ? raw.app.scope_levels : undefined;
	if (Array.isArray(levels) && levels.length > 0 && !levels.includes('workspace'))
		at(
			'app.scope_levels',
			'APP_LEVELS_REFUSED',
			'An app made in the builder runs outside projects too, so what it keeps there can always be opened (D266)',
			'Set `scope_levels = ["workspace", "project"]` in `[app]`'
		);
	keys(raw.view, K.view, 'view.');
	keys(raw.ui, K.ui, 'ui.');
	const resources = isTable(raw.ui) ? listOf(raw.ui.resources) : [];
	resources.forEach((resource, index) => {
		keys(resource, K.resource, `ui.resources[${index}].`);
	});
	// A document type is a kit type alone, its editor a kit (13.5): no element or resource of the author's to draw it.
	const documents = isTable(raw.ui) ? listOf(raw.ui.documents) : [];
	documents.forEach((type, index) => {
		keys(type, K.document, `ui.documents[${index}].`);
		if (isTable(type)) keys(type.editor, K.documentEditor, `ui.documents[${index}].editor.`);
	});
	const automations = isTable(raw.ui) ? raw.ui.automations : undefined;
	keys(automations, K.automations, 'ui.automations.');
	(isTable(automations) ? listOf(automations.triggers) : []).forEach((trigger, index) => {
		keys(trigger, K.trigger, `ui.automations.triggers[${index}].`);
	});
	listOf(raw.grants).forEach((grant, index) => {
		keys(grant, K.grant, `grants[${index}].`);
	});
	const domains = (isTable(raw.plugin) ? listOf(raw.plugin.domains) : []).filter(
		(domain): domain is string => typeof domain === 'string'
	);
	listOf(raw.commands).forEach((command, index) => {
		if (!isTable(command)) return;
		keys(command, K.command, `commands[${index}].`);
		// A name a view's `client.call` gives is the app's own exactly when its manifest declares it (4.7, 3.3, the
		// owner's decision of 2026-12-06), so an own command named, without its domain, as a shell command would take
		// that name from the shell.
		// The name is read whole and without each domain it begins with, since any declared domain may be the
		// instance's.
		const name = command.name;
		if (typeof name === 'string') {
			const own = [
				name,
				...domains
					.filter((domain) => name.startsWith(`${domain}-`))
					.map((domain) => name.slice(domain.length + 1)),
			].find((each) => (SHELL_COMMAND_NAMES as readonly string[]).includes(each));
			if (own !== undefined)
				at(
					`commands[${index}].name`,
					'APP_COMMAND_CONFLICT',
					`The command \`${name.slice(0, 80)}\` is the shell's \`${own}\` without its domain, so a view's \`client.call('${own}')\` could no longer reach the shell's (4.7)`,
					`Rename the command so that, without its domain, it is not a shell command's name such as \`${own}\``
				);
		}
		keys(command.expose, K.expose, `commands[${index}].expose.`);
		if (typeof command.name === 'string' && !ARTIFACT_IDENTIFIER.test(command.name))
			at(
				`commands[${index}].name`,
				'APP_MANIFEST_KEY_REFUSED',
				`The command name '${command.name.slice(0, 80)}' breaks the identifier rule ${ARTIFACT_IDENTIFIER.source} (3.7)`,
				'Name the command with letters, digits, dot, dash and underscore, at most 64 characters'
			);
	});

	// The entries are the bundles `app-check` builds (5.3): the handlers always, the view when there is one.
	if (worker) {
		const entry = (value: unknown) =>
			typeof value === 'string' ? value.replace(/^(\.\/)+/, '') : value;
		const handlers = isTable(raw.view) ? raw.view.handlers : undefined;
		if (entry(handlers) !== ARTIFACT_BUNDLES.handlers.path)
			at(
				'view.handlers',
				'APP_BUNDLE_FAILED',
				handlers === undefined
					? `The manifest names no handlers bundle: a worker app's \`[view] handlers\` is \`${ARTIFACT_BUNDLES.handlers.path}\`, which app-check builds from \`${ARTIFACT_BUNDLES.handlers.entry}\``
					: `The manifest's \`[view] handlers\` is not \`${ARTIFACT_BUNDLES.handlers.path}\`, the bundle app-check builds from \`${ARTIFACT_BUNDLES.handlers.entry}\``,
				`Set \`handlers = "${ARTIFACT_BUNDLES.handlers.path}"\` in \`[view]\``
			);
		resources.forEach((resource, index) => {
			const path = isTable(resource) ? resource.path : undefined;
			if (entry(path) !== ARTIFACT_BUNDLES.view.path)
				at(
					`ui.resources[${index}].path`,
					'APP_BUNDLE_FAILED',
					`A view's \`path\` is not \`${ARTIFACT_BUNDLES.view.path}\`, the bundle app-check builds from \`${ARTIFACT_BUNDLES.view.entry}\``,
					`Set \`path = "${ARTIFACT_BUNDLES.view.path}"\``
				);
		});
	}
	return out;
}

/**
 * Each input schema's findings (3.7), read from the manifest `checkApp` resolved, as the host reads it; and, like them,
 * each kit table's `row_schema` and each trigger's payload `schema` (13.5), whose names and values reach a person and,
 * through a read that taints, a model.
 */
function inputSchemaFindings(manifest: unknown, source: string): AppCheckFindingV1[] {
	const out: AppCheckFindingV1[] = [];
	if (!isTable(manifest)) return out;
	const read = (schema: unknown, key: string) =>
		schemaFindings(schema, key, (found, message) =>
			out.push({
				code: 'APP_MANIFEST_KEY_REFUSED',
				key: found,
				path: ARTIFACT_MANIFEST,
				line: keyLine(source, key),
				message,
				suggestion: `Use identifiers of ${ARTIFACT_IDENTIFIER.source} for property names and enum values, at most ${ARTIFACT_MAX_ENUM} enum values and at most ${ARTIFACT_MAX_SCHEMA_DEPTH} levels`,
			})
		);
	listOf(manifest.commands).forEach((command, index) => {
		if (isTable(command)) read(command.input_schema, `commands[${index}].input_schema`);
	});
	const ui = isTable(manifest.ui) ? manifest.ui : {};
	listOf(ui.documents).forEach((type, index) => {
		if (isTable(type)) read(type.row_schema, `ui.documents[${index}].row_schema`);
	});
	(isTable(ui.automations) ? listOf(ui.automations.triggers) : []).forEach((trigger, index) => {
		if (isTable(trigger)) read(trigger.schema, `ui.automations.triggers[${index}].schema`);
	});
	return out;
}

/** Each property name and `enum` or `const` value of a schema that breaks 3.7's rule, by its key. */
function schemaFindings(
	schema: unknown,
	key: string,
	report: (key: string, message: string) => void,
	depth = 0
): void {
	if (!isTable(schema)) return;
	if (depth > ARTIFACT_MAX_SCHEMA_DEPTH) {
		report(
			key,
			`The schema nests deeper than ${ARTIFACT_MAX_SCHEMA_DEPTH} levels, which app-check does not read (3.7)`
		);
		return;
	}
	if (isTable(schema.properties))
		for (const [name, child] of Object.entries(schema.properties)) {
			if (!ARTIFACT_IDENTIFIER.test(name))
				report(
					`${key}.properties`,
					`The property name '${name.slice(0, 80)}' breaks the identifier rule ${ARTIFACT_IDENTIFIER.source} (3.7)`
				);
			schemaFindings(child, `${key}.properties.${name}`, report, depth + 1);
		}
	const values = Array.isArray(schema.enum) ? schema.enum : [];
	if (values.length > ARTIFACT_MAX_ENUM)
		report(
			`${key}.enum`,
			`${values.length} enum values, over the ${ARTIFACT_MAX_ENUM} an artifact may list (3.7)`
		);
	for (const value of [...values, ...('const' in schema ? [schema.const] : [])])
		if (typeof value === 'string' && !ARTIFACT_IDENTIFIER.test(value))
			report(
				`${key}.${'const' in schema && value === schema.const ? 'const' : 'enum'}`,
				`The value '${value.slice(0, 80)}' breaks the identifier rule ${ARTIFACT_IDENTIFIER.source} (3.7)`
			);
	for (const child of ['items', 'additionalProperties', 'not', 'if', 'then', 'else', 'contains'])
		schemaFindings(schema[child], `${key}.${child}`, report, depth + 1);
	for (const list of ['allOf', 'anyOf', 'oneOf', 'prefixItems'])
		listOf(schema[list]).forEach((child, index) => {
			schemaFindings(child, `${key}.${list}[${index}]`, report, depth + 1);
		});
	for (const map of ['patternProperties', '$defs', 'definitions', 'dependentSchemas'])
		if (isTable(schema[map]))
			for (const [name, child] of Object.entries(schema[map]))
				schemaFindings(child, `${key}.${map}.${name}`, report, depth + 1);
}

/** Whether `node`, an identifier under `parent`, reads a binding rather than naming a property, key or label. */
function isReference(node: Node, parent: Node | undefined): boolean {
	if (!parent) return true;
	const p = parent as AnyNode;
	switch (parent.type) {
		case 'MemberExpression':
			return p.object === node || p.computed === true;
		case 'Property':
			return p.value === node || p.computed === true || p.shorthand === true;
		case 'MethodDefinition':
		case 'PropertyDefinition':
			return p.key !== node || p.computed === true;
		case 'LabeledStatement':
		case 'BreakStatement':
		case 'ContinueStatement':
		case 'MetaProperty':
		case 'ImportSpecifier':
		case 'ImportDefaultSpecifier':
		case 'ImportNamespaceSpecifier':
		case 'ExportSpecifier':
		case 'ExportAllDeclaration':
			return false;
		default:
			return true;
	}
}

/** A member expression's property name, when it is written out. */
function propertyName(node: Node): string | undefined {
	const n = node as Node & {
		computed?: boolean;
		property?: Node & { name?: string; value?: unknown };
	};
	if (!n.property) return undefined;
	if (!n.computed && n.property.type === 'Identifier') return n.property.name;
	if (n.computed && n.property.type === 'Literal' && typeof n.property.value === 'string')
		return n.property.value;
	return undefined;
}

const stringArgument = (node: Node, index: number): string | undefined => {
	const argument = (node as Node & { arguments?: Node[] }).arguments?.[index] as
		| (Node & { value?: unknown })
		| undefined;
	return argument?.type === 'Literal' && typeof argument.value === 'string'
		? argument.value
		: undefined;
};

/** The code rules of section 9 over one module: eval everywhere; the DOM and the kit in a view's code. */
function codeFindings(
	module: LinkedModuleV1,
	view: boolean,
	kit: readonly KitElementV1[]
): { refusals: AppCheckFindingV1[]; warnings: AppCheckFindingV1[] } {
	const refusals: AppCheckFindingV1[] = [];
	const warnings: AppCheckFindingV1[] = [];
	const seen = new Set<string>();
	const add = (
		into: AppCheckFindingV1[],
		node: Node,
		code: string,
		message: string,
		suggestion: string
	) => {
		const line = node.loc?.start.line ?? 1;
		const once = `${code}:${line}:${message}`;
		if (seen.has(once)) return;
		seen.add(once);
		into.push({
			code,
			path: module.path,
			line,
			message: `${module.path}:${line}: ${message}`,
			suggestion,
		});
	};
	const evalRefused = (node: Node, what: string) =>
		add(
			refusals,
			node,
			'APP_EVAL_REFUSED',
			`${what}: a worker app runs no code from a string and imports nothing at run time (section 9)`,
			'Write the code itself, and import modules statically from the draft'
		);
	const domRefused = (node: Node, name: string) =>
		add(
			refusals,
			node,
			'APP_DOM_REFUSED',
			`The view's code uses \`${name}\`, a DOM global a worker view has none of (section 9)`,
			`Draw the view with h() and connectWorkerView from ${SDK_REMOTE_SPECIFIER}; app-kit-list lists what it may draw`
		);

	const tags = new Map(kit.map((element) => [element.tag, element]));
	const attributes = new Set(kit.flatMap((element) => element.attributes));
	const events = new Set(kit.flatMap((element) => element.events));
	const methods = new Set(kit.flatMap((element) => element.methods));
	const unknown = (node: Node, what: string) =>
		add(
			warnings,
			node,
			'APP_KIT_UNKNOWN',
			`${what} is not on the worker view's allow-list; the renderer will refuse it`,
			'app-kit-list lists the tags, attributes, events and methods a worker view may use'
		);

	/** Whether `node` names the SDK's kit export `name`, by a local or as a member of a namespace that gives it. */
	/** A name an inner scope declares is not the module's import of it. */
	const isSdk = (node: AnyNode, name: string, inner: (local: string) => boolean): boolean =>
		(node.type === 'Identifier' &&
			module.sdk.get(node.name as string) === name &&
			!inner(node.name as string)) ||
		(node.type === 'MemberExpression' &&
			propertyName(node) === name &&
			(node.object as AnyNode).type === 'Identifier' &&
			module.sdkNamespaces.get((node.object as AnyNode).name as string)?.has(name) === true &&
			!inner((node.object as AnyNode).name as string));

	walkScoped(module.program, (node, parent, bound, inner) => {
		if (node.type === 'ImportExpression') evalRefused(node, 'import() loads code at run time');
		if (node.type === 'Identifier' && isReference(node, parent)) {
			const name = node.name as string;
			if (!bound(name)) {
				if (EVAL_GLOBALS.has(name))
					evalRefused(node, `\`${name}\` runs a string as code or loads code`);
				if (view && DOM_GLOBALS.has(name)) domRefused(node, name);
				// The global object read any way but by a property written out hides what it reads.
				if (
					GLOBAL_OBJECTS.has(name) &&
					!(
						parent?.type === 'MemberExpression' &&
						parent.object === node &&
						propertyName(parent) !== undefined
					) &&
					!(parent?.type === 'UnaryExpression' && parent.operator === 'typeof')
				)
					evalRefused(
						node,
						`\`${name}\` is passed on or read by a computed name, which hides what it reaches`
					);
			}
		}
		if (node.type === 'MemberExpression') {
			const object = node.object as AnyNode;
			const name = propertyName(node);
			if (
				object.type === 'Identifier' &&
				GLOBAL_OBJECTS.has(object.name as string) &&
				!bound(object.name as string) &&
				name !== undefined
			) {
				if (EVAL_GLOBALS.has(name))
					evalRefused(node, `\`${object.name}.${name}\` runs a string as code or loads code`);
				if (GLOBAL_OBJECTS.has(name))
					evalRefused(node, `\`${object.name}.${name}\` reaches the global object again`);
				if (view && DOM_GLOBALS.has(name)) domRefused(node, `${object.name}.${name}`);
			}
			if (
				name === 'constructor' &&
				object.type === 'MemberExpression' &&
				propertyName(object) === 'constructor'
			)
				evalRefused(node, '`.constructor.constructor` reaches `Function`');
		}
		if (node.type === 'NewExpression' || node.type === 'CallExpression') {
			const callee = node.callee as AnyNode;
			if (callee.type === 'MemberExpression' && propertyName(callee) === 'constructor')
				evalRefused(node, "Calling a value's `constructor` can reach `Function`");
			const timer =
				callee.type === 'Identifier'
					? !bound(callee.name as string) && STRING_TIMERS.has(callee.name as string)
					: callee.type === 'MemberExpression' &&
						(callee.object as AnyNode).type === 'Identifier' &&
						GLOBAL_OBJECTS.has((callee.object as AnyNode).name as string) &&
						STRING_TIMERS.has(propertyName(callee) ?? '');
			const first = (node.arguments as AnyNode[])[0];
			if (
				timer &&
				(first?.type === 'TemplateLiteral' ||
					(first?.type === 'Literal' && typeof first.value === 'string'))
			)
				evalRefused(node, 'A timer given a string runs it as code');
		}
		if (!view || node.type !== 'CallExpression') return;
		const callee = node.callee as AnyNode;
		const calledH = isSdk(callee, 'h', inner);
		if (calledH) {
			const tag = stringArgument(node, 0);
			if (tag === undefined) return;
			const element = tags.get(tag);
			if (!element) {
				unknown(node, `The tag '${tag}'`);
				return;
			}
			const props = (node.arguments as AnyNode[])[1];
			if (props?.type !== 'ObjectExpression') return;
			for (const property of props.properties as AnyNode[]) {
				if (property.type !== 'Property' || property.computed) continue;
				const key = property.key as AnyNode;
				const name =
					key.type === 'Identifier'
						? (key.name as string)
						: typeof key.value === 'string'
							? key.value
							: undefined;
				if (name !== undefined && !element.attributes.includes(name))
					unknown(property, `The attribute '${name}' on '${tag}'`);
			}
			return;
		}
		if (callee.type !== 'MemberExpression') return;
		const method = propertyName(callee);
		const first = stringArgument(node, 0);
		const count = (node.arguments as Node[]).length;
		if (first === undefined) return;
		// The SDK's client takes a command name, not an element's method.
		const client = isSdk(callee.object as AnyNode, 'client', inner);
		if ((method === 'setAttribute' || method === 'removeAttribute') && !attributes.has(first))
			unknown(node, `The attribute '${first}'`);
		else if (method === 'on' && count >= 2 && !events.has(first))
			unknown(node, `The event '${first}'`);
		else if (method === 'call' && count === 1 && !client && !methods.has(first))
			unknown(node, `The method '${first}'`);
	});
	return { refusals, warnings };
}

/** A port finding in the report's shape. */
const fromPort = (finding: {
	code: string;
	key: string;
	message: string;
	suggestion: string;
	reason?: string;
}): AppCheckFindingV1 => ({
	code: finding.code,
	key: finding.key,
	message: finding.message,
	suggestion: finding.suggestion,
	...(finding.reason ? { reason: finding.reason } : {}),
});

const utf8Length = (text: string) => new TextEncoder().encode(text).length;

/**
 * Section 9 over a draft's files: the artifact's rules, the two bundles, then the host's `checkApp` with the bundles
 * added. The report's refusals list the artifact's rules first.
 */
export function checkArtifact(
	files: Readonly<Record<string, string>>,
	port: AppCheckPortV1,
	options: ArtifactCheckOptionsV1
): ArtifactCheckV1 {
	const remote = options.remote ?? SHELL_REMOTE_ENTRY;
	const refusals: AppCheckFindingV1[] = [];
	const warnings: AppCheckFindingV1[] = [];
	const source = files[ARTIFACT_MANIFEST];
	let raw: Raw | undefined;
	if (source !== undefined) {
		try {
			raw = port.parseManifestToml(source);
		} catch {
			raw = undefined; // `checkApp` reports the TOML with its line.
		}
	}
	if (raw && source !== undefined) refusals.push(...manifestFindings(raw, source));

	const wanted = {
		view:
			Object.hasOwn(files, ARTIFACT_BUNDLES.view.entry) ||
			(isTable(raw?.ui) && listOf(raw.ui.resources).length > 0),
		// Every worker app has handlers (5.3, 11.1).
		handlers: true,
	};
	const bundles: { view?: string; handlers?: string } = {};
	// A module both bundles hold is read once, as a view's, the stricter: the view is linked first. The linker's
	// refusals of a module both bundles hold are reported once too.
	const codeRead = new Set<string>();
	const linkRefused = new Set<string>();
	for (const kind of ['view', 'handlers'] as const) {
		if (!wanted[kind]) continue;
		const linked = linkBundle(files, ARTIFACT_BUNDLES[kind].entry, remote);
		for (const finding of linked.refusals) {
			const message = `${finding.path}:${finding.line}: ${finding.message}`;
			const key = `${finding.code}
${message}`;
			if (linkRefused.has(key)) continue;
			linkRefused.add(key);
			refusals.push({ ...finding, message });
		}
		for (const module of linked.modules) {
			if (codeRead.has(module.path)) continue;
			codeRead.add(module.path);
			const found = codeFindings(module, kind === 'view', options.kit);
			refusals.push(...found.refusals);
			warnings.push(...found.warnings);
		}
		if (linked.code !== undefined) bundles[kind] = linked.code;
	}

	const withBundles: Record<string, string> = { ...files };
	if (bundles.view !== undefined) withBundles[ARTIFACT_BUNDLES.view.path] = bundles.view;
	if (bundles.handlers !== undefined)
		withBundles[ARTIFACT_BUNDLES.handlers.path] = bundles.handlers;
	const surface = port.surface;
	const checked = port.checkApp(
		withBundles,
		surface ? { surface: (commands) => surface.call(port, commands) } : {}
	);
	// The input schemas as `checkApp` resolved them, a schema kept in a file included.
	if (source !== undefined) refusals.push(...inputSchemaFindings(checked.manifest, source));
	refusals.push(...checked.refusals.map(fromPort));
	warnings.push(...checked.warnings.map(fromPort));
	// The prompts a draft ships (13.3), read against the commands `checkApp` resolved; graded by `app-check` on a pass.
	const promptFile = files[AFFORDANCE_FILE];
	let prompts: AffordancePromptV1[] | undefined;
	if (promptFile !== undefined) {
		const read = readAffordanceFile(promptFile, declaredCommands(checked.manifest));
		if ('refusals' in read) refusals.push(...read.refusals);
		else prompts = read.prompts;
	}

	const ok = refusals.length === 0;
	const report: AppCheckReportV1 = {
		ok,
		...(checked.kind ? { kind: checked.kind } : {}),
		...(checked.manifest !== undefined ? { manifest: checked.manifest } : {}),
		refusals,
		warnings,
		exposure: checked.exposure,
		...(checked.trust ? { trust: checked.trust } : {}),
		bundles: {
			...(bundles.view !== undefined ? { view: utf8Length(bundles.view) } : {}),
			...(bundles.handlers !== undefined ? { handlers: utf8Length(bundles.handlers) } : {}),
		},
	};
	return {
		report,
		bundles: ok ? bundles : {},
		...(ok && remote.version !== undefined ? { remote: remote.version } : {}),
		...(ok && prompts ? { prompts } : {}),
	};
}

export {
	AFFORDANCE_FILE,
	AFFORDANCE_LIMITS,
	AFFORDANCE_SYSTEM,
	type AffordancePickV1,
	type AffordanceToolV1,
	affordanceWarning,
	gradeAffordanceCore,
} from './affordance.js';

/** The warning that says a version runs at other levels than the one it replaces (D266): something to tell, not to fix. */
export const levelWarning = (
	message: string,
	files: Readonly<Record<string, string>>
): AppCheckFindingV1 => ({
	code: 'APP_LEVELS_CHANGED',
	key: 'app.scope_levels',
	path: 'loam-app.toml',
	line: keyLine(files['loam-app.toml'] ?? '', 'app.scope_levels'),
	message,
	suggestion: 'Nothing needs fixing. Tell the person who uses the app before it is published',
});
