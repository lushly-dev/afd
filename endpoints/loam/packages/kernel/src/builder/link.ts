/**
 * @fileoverview The shell's linker (phase 7 specification, 5.3; D194, D204): links a draft's ES modules, from one entry
 * (`src/view.js` or `src/handlers.js`), into one classic script a worker runs from a `blob:`, with the SDK's remote
 * entry prepended from the shell's own copy. Acorn parses; no third-party bundler. Loaded only by `app-check`'s chunk.
 *
 * **What it links.** Relative imports of `.js` files the draft holds, and `@lushly-dev/loam-sdk/remote`; any other
 * specifier is `APP_IMPORT_REFUSED`. Each module becomes a function run once, after the modules it imports, in one
 * scope, and its exports an object of their values when it finished. That is ES semantics only for bindings that
 * never change after a module runs, so an exported binding must be a `const`, or a function or class never assigned
 * (`export let`, `export var` and `export { x }` of a `let` or `var` are refused). An import cycle, a top-level `await`,
 * `import.meta`, a name beginning `__loam$` (the linker's) and an HTML-like comment (`<!--`), which a module reads as
 * operators and a classic script as a comment, are refused too, and so is an import of a name two
 * `export *` give from different bindings: each is `APP_BUNDLE_FAILED`, naming the file and line.
 */

import {
	type ExportDefaultDeclaration,
	type ExportNamedDeclaration,
	type Identifier,
	type ImportDeclaration,
	type Literal,
	type Node,
	type Pattern,
	type Program,
	parse,
	type Token,
	tokenizer,
} from 'acorn';

/** The one package specifier a draft may import (5.3). */
export const SDK_REMOTE_SPECIFIER = '@lushly-dev/loam-sdk/remote';

/** A refusal the linker makes, at a file and line (section 9, 16). */
export interface LinkFindingV1 {
	code: 'APP_IMPORT_REFUSED' | 'APP_BUNDLE_FAILED';
	path: string;
	line: number;
	message: string;
	suggestion: string;
}

/** One module the linker parsed, for the code rules of section 9 to read. */
export interface LinkedModuleV1 {
	path: string;
	program: Program;
	/**
	 * The module's names for the SDK's kit exports (`SDK_KIT_NAMES`), each local by the export it is, imported directly
	 * or through the draft's own re-exports.
	 */
	sdk: ReadonlyMap<string, string>;
	/** The module's namespaces that give SDK kit exports, each with the exports it gives. */
	sdkNamespaces: ReadonlyMap<string, ReadonlySet<string>>;
}

/** The SDK's exports the code rules follow: `h`, whose tags they read, and `client`, whose `call` names a command. */
export const SDK_KIT_NAMES: readonly string[] = Object.freeze(['h', 'client']);

/** The SDK's remote entry as one classic script: it defines `global`, whose properties are `exports`. */
export interface RemoteEntryV1 {
	global: string;
	source: string;
	exports: readonly string[];
	/** Its version (`REMOTE_ENTRY_VERSION`: the SDK's version and the text's digest), which a version's digest covers (5.3). */
	version?: string;
}

export interface LinkResultV1 {
	/** The bundle, when nothing was refused. */
	code?: string;
	/** Every module parsed from the entry, in the order they run, the entry last. */
	modules: LinkedModuleV1[];
	refusals: LinkFindingV1[];
}

const PARSE = { ecmaVersion: 'latest', sourceType: 'module', locations: true } as const;

/** The prefix of the linker's own names, which a draft may not use. */
const LINKER_PREFIX = '__loam$';

const lineOf = (node: Node): number => node.loc?.start.line ?? 1;

const nameOf = (node: Identifier | Literal): string =>
	node.type === 'Identifier' ? node.name : String(node.value);

/** Every child node of `node`, in source order. */
export function childrenOf(node: Node): Node[] {
	const out: Node[] = [];
	const record = node as unknown as Record<string, unknown>;
	for (const key in record) {
		if (key === 'loc' || key === 'range' || key === 'type' || key === 'start' || key === 'end')
			continue;
		const value = record[key];
		if (Array.isArray(value)) {
			for (const item of value)
				if (item && typeof (item as Node).type === 'string') out.push(item as Node);
		} else if (value && typeof value === 'object' && typeof (value as Node).type === 'string') {
			out.push(value as Node);
		}
	}
	return out;
}

/** Visits every node under `root`, with its parent. */
export function walk(root: Node, visit: (node: Node, parent: Node | undefined) => void): void {
	const stack: Array<[Node, Node | undefined]> = [[root, undefined]];
	while (stack.length > 0) {
		const [node, parent] = stack.pop() as [Node, Node | undefined];
		visit(node, parent);
		const children = childrenOf(node);
		for (let index = children.length - 1; index >= 0; index--)
			stack.push([children[index] as Node, node]);
	}
}

/** The names a binding pattern declares. */
export function patternNames(pattern: Pattern, out: string[] = []): string[] {
	switch (pattern.type) {
		case 'Identifier':
			out.push(pattern.name);
			break;
		case 'ObjectPattern':
			for (const property of pattern.properties)
				patternNames(property.type === 'RestElement' ? property.argument : property.value, out);
			break;
		case 'ArrayPattern':
			for (const element of pattern.elements) if (element) patternNames(element, out);
			break;
		case 'RestElement':
			patternNames(pattern.argument, out);
			break;
		case 'AssignmentPattern':
			patternNames(pattern.left, out);
			break;
		default:
			break;
	}
	return out;
}

export type AnyNode = Node & Record<string, unknown>;

const isFunctionNode = (node: Node) =>
	node.type === 'FunctionDeclaration' ||
	node.type === 'FunctionExpression' ||
	node.type === 'ArrowFunctionExpression';

/** The block-scoped names `statements` declare directly, the module's imports among them. */
function lexicalNames(statements: readonly Node[], out: Set<string>): void {
	for (const statement of statements) {
		const s = statement as AnyNode;
		if (s.type === 'ImportDeclaration')
			for (const specifier of s.specifiers as AnyNode[])
				out.add((specifier.local as { name: string }).name);
		const declared =
			s.type === 'ExportNamedDeclaration' || s.type === 'ExportDefaultDeclaration'
				? (s.declaration as AnyNode | null)
				: s;
		if (!declared) continue;
		if (declared.type === 'VariableDeclaration' && declared.kind !== 'var')
			for (const each of declared.declarations as AnyNode[])
				for (const name of patternNames(each.id as never)) out.add(name);
		else if (
			(declared.type === 'FunctionDeclaration' || declared.type === 'ClassDeclaration') &&
			declared.id
		)
			out.add((declared.id as { name: string }).name);
	}
}

/** The `var` names declared under `root`, not crossing into a nested function. */
function varNames(root: Node, out: Set<string>): void {
	const stack = childrenOf(root);
	while (stack.length > 0) {
		const node = stack.pop() as AnyNode;
		if (isFunctionNode(node)) continue;
		if (node.type === 'VariableDeclaration' && node.kind === 'var')
			for (const each of node.declarations as AnyNode[])
				for (const name of patternNames(each.id as never)) out.add(name);
		stack.push(...childrenOf(node));
	}
}

/** The names a scope node declares, or `undefined` when the node opens no scope. */
function scopeNames(node: AnyNode): Set<string> | undefined {
	switch (node.type) {
		case 'Program': {
			const names = new Set<string>();
			lexicalNames(node.body as Node[], names);
			varNames(node, names);
			return names;
		}
		case 'FunctionDeclaration':
		case 'FunctionExpression':
		case 'ArrowFunctionExpression': {
			const names = new Set<string>();
			if (node.type === 'FunctionExpression' && node.id)
				names.add((node.id as { name: string }).name);
			for (const param of node.params as never[])
				for (const name of patternNames(param)) names.add(name);
			varNames(node, names);
			return names;
		}
		case 'BlockStatement':
		case 'StaticBlock': {
			const names = new Set<string>();
			lexicalNames(node.body as Node[], names);
			return names;
		}
		case 'SwitchStatement': {
			const names = new Set<string>();
			for (const each of node.cases as AnyNode[]) lexicalNames(each.consequent as Node[], names);
			return names;
		}
		case 'ForStatement':
		case 'ForInStatement':
		case 'ForOfStatement': {
			const head = (node.type === 'ForStatement' ? node.init : node.left) as AnyNode | null;
			if (head?.type !== 'VariableDeclaration' || head.kind === 'var') return undefined;
			const names = new Set<string>();
			for (const each of head.declarations as AnyNode[])
				for (const name of patternNames(each.id as never)) names.add(name);
			return names;
		}
		case 'CatchClause':
			return node.param ? new Set(patternNames(node.param as never)) : undefined;
		case 'ClassExpression':
			return node.id ? new Set([(node.id as { name: string }).name]) : undefined;
		default:
			return undefined;
	}
}

/**
 * Visits every node under `program` with its parent, whether a name is bound in the node's scope, whether it is bound
 * in a scope below the module's, and whether the node is inside a function.
 */
export function walkScoped(
	program: Program,
	visit: (
		node: AnyNode,
		parent: AnyNode | undefined,
		bound: (name: string) => boolean,
		inner: (name: string) => boolean,
		inFunction: boolean
	) => void
): void {
	const scopes: Set<string>[] = [];
	const bound = (name: string) => scopes.some((scope) => scope.has(name));
	const inner = (name: string) => scopes.some((scope, index) => index > 0 && scope.has(name));
	const go = (node: AnyNode, parent: AnyNode | undefined, inFunction: boolean) => {
		const names = scopeNames(node);
		if (names) scopes.push(names);
		visit(node, parent, bound, inner, inFunction);
		const within = inFunction || isFunctionNode(node);
		for (const child of childrenOf(node)) go(child as AnyNode, node, within);
		if (names) scopes.pop();
	};
	go(program as unknown as AnyNode, undefined, false);
}

/** `dirname(from)` joined with `specifier`, or `undefined` when it leaves the draft. */
function resolveRelative(from: string, specifier: string): string | undefined {
	const parts = from.split('/').slice(0, -1);
	for (const segment of specifier.split('/')) {
		if (segment === '' || segment === '.') continue;
		if (segment === '..') {
			if (parts.length === 0) return undefined;
			parts.pop();
		} else parts.push(segment);
	}
	return parts.join('/');
}

type Target = { kind: 'sdk' } | { kind: 'module'; path: string };

/** What an exported name reads: the binding it comes from (to tell two `export *` apart) and the expression. */
interface ExportEntry {
	origin: string;
	read: string;
}
type ExportTable = Map<string, ExportEntry | 'ambiguous'>;

interface Parsed {
	path: string;
	source: string;
	program: Program;
	/** Each import or re-export's specifier, by the node that names it. */
	targets: Map<Node, Target>;
	/** The module's names for the SDK's kit exports and the namespaces that give them. */
	sdk: Map<string, string>;
	sdkNamespaces: Map<string, Set<string>>;
}

/** The first position of a JavaScript line terminator in `text` at or after `from`, or -1. */
const lineEnd = (text: string, from: number): number => {
	const match = /[\n\r\u2028\u2029]/.exec(text.slice(from));
	return match ? from + match.index : -1;
};

/**
 * Links `entry` and the modules it imports from `files` into one classic script, the remote entry first (5.3).
 * Every module reached is parsed, so the code rules read them even when linking is refused.
 */
export function linkBundle(
	files: Readonly<Record<string, string>>,
	entry: string,
	remote: RemoteEntryV1
): LinkResultV1 {
	const refusals: LinkFindingV1[] = [];
	const refuse = (
		code: LinkFindingV1['code'],
		path: string,
		line: number,
		message: string,
		suggestion: string
	) => refusals.push({ code, path, line, message, suggestion });
	const order: Parsed[] = [];
	const state = new Map<string, 'open' | 'done'>();

	const parseModule = (path: string): Parsed | undefined => {
		const source = files[path] as string;
		let program: Program;
		const tokens: Token[] = [];
		// Tokens only when the text could hold an HTML-like comment: most modules hold neither.
		const scriptComments = source.includes('<!--');
		try {
			program = parse(source, scriptComments ? { ...PARSE, onToken: tokens } : PARSE);
		} catch (error) {
			const loc = (error as { loc?: { line?: number } }).loc;
			refuse(
				'APP_BUNDLE_FAILED',
				path,
				loc?.line ?? 1,
				`\`${path}\` does not parse as a JavaScript module: ${(error as Error).message}`,
				'Fix the syntax at the line named; drafts are ES modules with JSDoc types, not TypeScript'
			);
			return undefined;
		}
		// The bundle runs as a classic script, where `<!--` begins a comment (Annex B) that a module reads as three
		// operators: the code rules and the worker would read different code. A `-->` that begins a line, the other
		// HTML-like comment, does not parse in a module, so a module that parses holds none.
		for (let index = 0; index + 2 < tokens.length; index++) {
			type Valued = Token & { value?: unknown };
			const a = tokens[index] as Valued;
			const b = tokens[index + 1] as Valued;
			const c = tokens[index + 2] as Valued;
			if (
				a.value === '<' &&
				b.value === '!' &&
				b.start === a.end &&
				c.value === '--' &&
				c.start === b.end
			)
				refuse(
					'APP_BUNDLE_FAILED',
					path,
					a.loc?.start.line ?? 1,
					`\`${path}\` writes \`<!--\`, which a worker's classic script reads as the start of a comment`,
					'Put a space between the operators (`a < !--b`)'
				);
		}
		const targets = new Map<Node, Target>();
		const sdk = new Map<string, string>();
		const sdkNamespaces = new Map<string, Set<string>>();
		const target = (node: Node, specifier: string) => {
			if (specifier === SDK_REMOTE_SPECIFIER) {
				targets.set(node, { kind: 'sdk' });
				return;
			}
			if (!specifier.startsWith('./') && !specifier.startsWith('../')) {
				refuse(
					'APP_IMPORT_REFUSED',
					path,
					lineOf(node),
					`\`${path}\` imports '${specifier}': a draft imports only its own files and ${SDK_REMOTE_SPECIFIER}`,
					`Import a relative path inside the draft (./x.js) or ${SDK_REMOTE_SPECIFIER}; copy any other code into the draft`
				);
				return;
			}
			const resolved = resolveRelative(path, specifier);
			if (resolved === undefined || !resolved.endsWith('.js')) {
				refuse(
					'APP_IMPORT_REFUSED',
					path,
					lineOf(node),
					`\`${path}\` imports '${specifier}', which is not a .js file inside the draft`,
					'Import a .js module inside the draft by its relative path, with its extension'
				);
				return;
			}
			if (!Object.hasOwn(files, resolved)) {
				refuse(
					'APP_BUNDLE_FAILED',
					path,
					lineOf(node),
					`\`${path}\` imports '${specifier}', and the draft holds no \`${resolved}\``,
					'Write the module with app-draft-write, or correct the path; give it with its extension'
				);
				return;
			}
			targets.set(node, { kind: 'module', path: resolved });
		};
		// Each top-level binding's kind, for the export rules.
		const kinds = new Map<string, string>();
		for (const statement of program.body) {
			const declared =
				statement.type === 'ExportNamedDeclaration' || statement.type === 'ExportDefaultDeclaration'
					? statement.declaration
					: statement;
			if (declared?.type === 'VariableDeclaration')
				for (const each of declared.declarations)
					for (const name of patternNames(each.id)) kinds.set(name, declared.kind);
			else if (
				(declared?.type === 'FunctionDeclaration' || declared?.type === 'ClassDeclaration') &&
				declared.id
			)
				kinds.set(declared.id.name, 'binding');
			if (statement.type === 'ImportDeclaration')
				for (const specifier of statement.specifiers) kinds.set(specifier.local.name, 'import');
		}
		for (const statement of program.body) {
			if (statement.type === 'ImportDeclaration') {
				target(statement, String(statement.source.value));
				if (statement.source.value === SDK_REMOTE_SPECIFIER)
					for (const specifier of statement.specifiers) {
						if (specifier.type === 'ImportNamespaceSpecifier')
							sdkNamespaces.set(specifier.local.name, new Set(SDK_KIT_NAMES));
						else if (
							specifier.type === 'ImportSpecifier' &&
							SDK_KIT_NAMES.includes(nameOf(specifier.imported))
						)
							sdk.set(specifier.local.name, nameOf(specifier.imported));
					}
			} else if (
				(statement.type === 'ExportNamedDeclaration' && statement.source) ||
				statement.type === 'ExportAllDeclaration'
			)
				target(statement, String((statement.source as Literal).value));
			if (
				statement.type === 'ExportNamedDeclaration' &&
				statement.declaration?.type === 'VariableDeclaration' &&
				statement.declaration.kind !== 'const'
			)
				refuse(
					'APP_BUNDLE_FAILED',
					path,
					lineOf(statement),
					`\`${path}\` exports a \`${statement.declaration.kind}\`: the shell's linker copies an export's value once its module has run`,
					'Export a const, a function or a class, and export a function that returns the value if it changes'
				);
			if (statement.type === 'ExportNamedDeclaration' && !statement.source)
				for (const specifier of statement.specifiers) {
					const kind = kinds.get(nameOf(specifier.local));
					if (kind === 'let' || kind === 'var')
						refuse(
							'APP_BUNDLE_FAILED',
							path,
							lineOf(specifier),
							`\`${path}\` exports \`${nameOf(specifier.local)}\`, a \`${kind}\`: the shell's linker copies an export's value once its module has run`,
							'Export a const, a function or a class, and export a function that returns the value if it changes'
						);
				}
		}
		// A top-level `await` (or `await using`) needs a module; `import.meta` means nothing in a classic script;
		// `__loam$` is the linker's. A module-level name assigned where no inner scope declares it is kept, so an
		// exported function or class that is reassigned is refused.
		const assigned = new Set<string>();
		walkScoped(program, (n, _parent, _bound, inner, inFunction) => {
			const assign = (target: AnyNode | null | undefined) => {
				if (!target || target.type === 'MemberExpression' || target.type === 'VariableDeclaration')
					return;
				for (const name of patternNames(target as unknown as Pattern))
					if (!inner(name)) assigned.add(name);
			};
			if (
				!inFunction &&
				(n.type === 'AwaitExpression' ||
					(n.type === 'ForOfStatement' && n.await === true) ||
					(n.type === 'VariableDeclaration' && n.kind === 'await using'))
			)
				refuse(
					'APP_BUNDLE_FAILED',
					path,
					lineOf(n),
					`\`${path}\` awaits at its top level, which a worker's classic script cannot`,
					'Move the await into a function, for instance the one connectWorkerView or a handler calls'
				);
			if (n.type === 'MetaProperty' && (n.meta as Identifier).name === 'import')
				refuse(
					'APP_BUNDLE_FAILED',
					path,
					lineOf(n),
					`\`${path}\` reads import.meta, which a linked bundle has no value for`,
					'Remove import.meta; a worker app reads its context through the SDK'
				);
			if (n.type === 'Identifier' && (n.name as string).startsWith(LINKER_PREFIX))
				refuse(
					'APP_BUNDLE_FAILED',
					path,
					lineOf(n),
					`\`${path}\` names \`${n.name}\`; names beginning \`${LINKER_PREFIX}\` are the shell's linker's`,
					'Rename it'
				);
			if (n.type === 'AssignmentExpression') assign(n.left as AnyNode);
			else if (n.type === 'UpdateExpression') assign(n.argument as AnyNode);
			else if (n.type === 'ForInStatement' || n.type === 'ForOfStatement')
				assign(n.left as AnyNode);
		});
		const reassigned = (name: string, at: Node) => {
			if (kinds.get(name) !== 'binding' || !assigned.has(name)) return;
			refuse(
				'APP_BUNDLE_FAILED',
				path,
				lineOf(at),
				`\`${path}\` exports \`${name}\` and assigns it: the shell's linker copies an export's value once its module has run`,
				'Export a const, and export a function that returns the value if it changes'
			);
		};
		for (const statement of program.body) {
			if (statement.type === 'ExportNamedDeclaration' && !statement.source) {
				const declared = statement.declaration;
				if (
					(declared?.type === 'FunctionDeclaration' || declared?.type === 'ClassDeclaration') &&
					declared.id
				)
					reassigned(declared.id.name, statement);
				for (const specifier of statement.specifiers)
					reassigned(nameOf(specifier.local), specifier);
			} else if (statement.type === 'ExportDefaultDeclaration') {
				const declared = statement.declaration;
				if (
					(declared.type === 'FunctionDeclaration' || declared.type === 'ClassDeclaration') &&
					declared.id
				)
					reassigned(declared.id.name, statement);
			}
		}
		return { path, source, program, targets, sdk, sdkNamespaces };
	};

	const visit = (path: string, from?: { path: string; line: number }) => {
		const seen = state.get(path);
		if (seen === 'done') return;
		if (seen === 'open') {
			refuse(
				'APP_BUNDLE_FAILED',
				from?.path ?? path,
				from?.line ?? 1,
				`\`${from?.path ?? path}\` imports \`${path}\`, which imports it back: the shell's linker refuses an import cycle`,
				'Move what the two modules share into a third that both import'
			);
			return;
		}
		state.set(path, 'open');
		const module = parseModule(path);
		if (module) {
			for (const [node, target] of module.targets)
				if (target.kind === 'module') visit(target.path, { path, line: lineOf(node) });
			order.push(module);
		}
		state.set(path, 'done');
	};

	if (!Object.hasOwn(files, entry)) {
		refuse(
			'APP_BUNDLE_FAILED',
			entry,
			1,
			`The draft holds no \`${entry}\`, which the manifest's entry is built from`,
			`Write \`${entry}\` with app-draft-write`
		);
		return { modules: [], refusals };
	}
	visit(entry);
	const modulesOf = () =>
		order.map(({ path, program, sdk, sdkNamespaces }) => ({ path, program, sdk, sdkNamespaces }));
	if (refusals.length > 0) return { modules: modulesOf(), refusals };

	const ids = new Map<string, string>(
		order.map((module, index) => [module.path, `${LINKER_PREFIX}m${index + 1}`])
	);
	const SDK = `${LINKER_PREFIX}m0`;
	const ref = (target: Target) => (target.kind === 'sdk' ? SDK : (ids.get(target.path) as string));
	const keyOf = (target: Target) => (target.kind === 'sdk' ? 'sdk' : target.path);
	const member = (target: Target, name: string) => `${ref(target)}[${JSON.stringify(name)}]`;

	// What each module exports, with where each value comes from, so that an import of a name nobody exports, or
	// that two `export *` give from different bindings (ES's ambiguous name), is refused here, not undefined at run
	// time; a module's own export takes precedence over any `export *`.
	const tables = new Map<string, ExportTable>();
	const sdkTable: ExportTable = new Map(
		remote.exports.map((name) => [
			name,
			{ origin: `sdk#${name}`, read: member({ kind: 'sdk' }, name) },
		])
	);
	const tableOf = (target: Target): ExportTable =>
		target.kind === 'sdk' ? sdkTable : (tables.get(target.path) ?? new Map());
	/** The SDK kit exports a namespace of this origin (`ns:<module>`) gives. */
	const kitOf = (origin: string): Set<string> => {
		const names = new Set<string>();
		if (!origin.startsWith('ns:')) return names;
		const key = origin.slice(3);
		const table = key === 'sdk' ? sdkTable : tables.get(key);
		for (const name of SDK_KIT_NAMES) {
			const entry = table?.get(name);
			if (entry !== undefined && entry !== 'ambiguous' && entry.origin === `sdk#${name}`)
				names.add(name);
		}
		return names;
	};
	const addNamespace = (module: Parsed, local: string, origin: string) => {
		const names = kitOf(origin);
		if (names.size > 0) module.sdkNamespaces.set(local, names);
	};
	const resolve = (
		module: Parsed,
		node: Node,
		target: Target,
		name: string
	): ExportEntry | undefined => {
		const found = tableOf(target).get(name);
		if (found !== undefined && found !== 'ambiguous') return found;
		const from = target.kind === 'sdk' ? SDK_REMOTE_SPECIFIER : target.path;
		refuse(
			'APP_BUNDLE_FAILED',
			module.path,
			lineOf(node),
			found === 'ambiguous'
				? `\`${module.path}\` imports '${name}' from '${from}', which two \`export *\` give from different modules`
				: `\`${module.path}\` imports '${name}' from '${from}', which does not export it`,
			found === 'ambiguous'
				? 'Export the name explicitly from one module, or import it from the module that declares it'
				: 'Import a name the module exports; app-draft-read shows what it holds'
		);
		return undefined;
	};
	const imported = new Map<Parsed, Map<string, ExportEntry>>();
	for (const module of order) {
		// Its imports, by local name.
		const locals = new Map<string, ExportEntry>();
		for (const statement of module.program.body) {
			if (statement.type !== 'ImportDeclaration') continue;
			const t = module.targets.get(statement) as Target;
			for (const specifier of (statement as ImportDeclaration).specifiers) {
				if (specifier.type === 'ImportNamespaceSpecifier') {
					locals.set(specifier.local.name, { origin: `ns:${keyOf(t)}`, read: ref(t) });
					addNamespace(module, specifier.local.name, `ns:${keyOf(t)}`);
					continue;
				}
				const name =
					specifier.type === 'ImportDefaultSpecifier' ? 'default' : nameOf(specifier.imported);
				const found = resolve(module, specifier, t, name);
				if (!found) continue;
				locals.set(specifier.local.name, { origin: found.origin, read: member(t, name) });
				const kit = found.origin.startsWith('sdk#') ? found.origin.slice(4) : undefined;
				if (kit !== undefined && SDK_KIT_NAMES.includes(kit))
					module.sdk.set(specifier.local.name, kit);
				else addNamespace(module, specifier.local.name, found.origin);
			}
		}
		imported.set(module, locals);
		const table: ExportTable = new Map();
		const stars: Target[] = [];
		const local = (name: string): ExportEntry => {
			const binding = locals.get(name);
			return { origin: binding?.origin ?? `${module.path}#${name}`, read: name };
		};
		for (const statement of module.program.body) {
			if (statement.type === 'ExportNamedDeclaration') {
				const declaration = statement.declaration;
				if (declaration?.type === 'VariableDeclaration')
					for (const each of declaration.declarations)
						for (const name of patternNames(each.id)) table.set(name, local(name));
				else if (declaration?.id) table.set(declaration.id.name, local(declaration.id.name));
				const t = module.targets.get(statement);
				for (const specifier of statement.specifiers) {
					const exportedName = nameOf(specifier.exported);
					const localName = nameOf(specifier.local);
					if (!t) {
						table.set(exportedName, local(localName));
						continue;
					}
					const found = resolve(module, specifier, t, localName);
					if (found) table.set(exportedName, { origin: found.origin, read: member(t, localName) });
				}
			} else if (statement.type === 'ExportDefaultDeclaration') {
				const declaration = (statement as ExportDefaultDeclaration).declaration;
				const named =
					(declaration.type === 'FunctionDeclaration' || declaration.type === 'ClassDeclaration') &&
					declaration.id
						? declaration.id.name
						: undefined;
				table.set('default', {
					origin: `${module.path}#default`,
					read: named ?? `${LINKER_PREFIX}default`,
				});
			} else if (statement.type === 'ExportAllDeclaration') {
				const t = module.targets.get(statement) as Target;
				if (statement.exported)
					table.set(nameOf(statement.exported), { origin: `ns:${keyOf(t)}`, read: ref(t) });
				else stars.push(t);
			}
		}
		const explicit = new Set(table.keys());
		const starred = new Map<string, ExportEntry | 'ambiguous'>();
		for (const t of stars)
			for (const [name, found] of tableOf(t)) {
				if (name === 'default' || explicit.has(name)) continue;
				const entry =
					found === 'ambiguous' ? found : { origin: found.origin, read: member(t, name) };
				const prior = starred.get(name);
				if (prior === undefined) starred.set(name, entry);
				else if (prior === 'ambiguous' || entry === 'ambiguous' || prior.origin !== entry.origin)
					starred.set(name, 'ambiguous');
			}
		for (const [name, entry] of starred) table.set(name, entry);
		tables.set(module.path, table);
	}
	if (refusals.length > 0) return { modules: modulesOf(), refusals };

	const emitted: string[] = [];
	for (const module of order) {
		const edits: Array<[number, number, string]> = [];
		// A hashbang is allowed only at a script's start, which a module's body no longer is.
		if (module.source.startsWith('#!')) {
			const end = lineEnd(module.source, 0);
			edits.push([0, end < 0 ? module.source.length : end, '']);
		}
		const bindings: string[] = [];
		for (const [name, binding] of imported.get(module) ?? new Map<string, ExportEntry>())
			bindings.push(`const ${name} = ${binding.read};`);
		for (const statement of module.program.body) {
			switch (statement.type) {
				// A removed statement leaves `;`, so the statements either side of it never join.
				case 'ImportDeclaration':
				case 'ExportAllDeclaration':
					edits.push([statement.start, statement.end, ';']);
					break;
				case 'ExportNamedDeclaration': {
					const declaration = (statement as ExportNamedDeclaration).declaration;
					if (declaration) edits.push([statement.start, declaration.start, '']);
					else edits.push([statement.start, statement.end, ';']);
					break;
				}
				case 'ExportDefaultDeclaration': {
					const declaration = (statement as ExportDefaultDeclaration).declaration;
					// `export default`'s own two tokens, since the expression may start inside parentheses.
					const words = tokenizer(module.source.slice(statement.start, statement.end), {
						ecmaVersion: 'latest',
						sourceType: 'module',
					});
					words.getToken();
					const end = statement.start + words.getToken().end;
					const named =
						(declaration.type === 'FunctionDeclaration' ||
							declaration.type === 'ClassDeclaration') &&
						declaration.id;
					if (named) edits.push([statement.start, end, '']);
					else {
						edits.push([statement.start, end, `const ${LINKER_PREFIX}default =`]);
						edits.push([statement.end, statement.end, ';']);
					}
					break;
				}
				default:
					break;
			}
		}
		// One pass over the source, the edits in order: re-slicing per edit is quadratic in a module's exports.
		const pieces: string[] = [];
		let at = 0;
		for (const [start, end, text] of edits.sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
			pieces.push(module.source.slice(at, start), text);
			at = Math.max(at, end);
		}
		pieces.push(module.source.slice(at));
		// Computed keys, so an export named `__proto__` is a property and not the object's prototype.
		const outputs = [...(tables.get(module.path) ?? new Map()).entries()]
			.filter((pair): pair is [string, ExportEntry] => pair[1] !== 'ambiguous')
			.map(([name, entry]) => `[${JSON.stringify(name)}]: ${entry.read}`);
		emitted.push(
			`var ${ids.get(module.path)} = (function () {\n${bindings.join('\n')}\n${pieces.join('')}\nreturn ${LINKER_PREFIX}exports({${outputs.join(', ')}});\n})();`
		);
	}

	const code = [
		'(function () {',
		"'use strict';",
		`var ${SDK} = (function () {\n${remote.source};\nreturn ${remote.global};\n})();`,
		`function ${LINKER_PREFIX}exports(values) { return Object.freeze(Object.assign(Object.create(null), values)); }`,
		...emitted,
		'})();',
		'',
	].join('\n');
	return { code, modules: modulesOf(), refusals };
}
