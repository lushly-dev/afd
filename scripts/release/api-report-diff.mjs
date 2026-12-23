/**
 * Reads an exported-API report (scripts/release/api-report.mjs) back into keyed entries and
 * decides the bump a change between two reports needs (#4146).
 *
 * A report is Markdown: `## \`<subpath>\`` per entry point, then a `ts` fence in which each line
 * at column 0 opens an export and each tab-indented line is one of its members. An entry point
 * without types is a `File:` line. The last section, `(not exported)`, lists the declarations the
 * exports reach without exporting them, each opened by `declare`.
 *
 * Rule: a removed entry point, export or member, or a changed one (its text differs), needs
 * `major`; so does a new required member of an interface or object type, which every value of it
 * must now carry, and a new abstract member of a class, which every subclass must now implement.
 * A new entry point, export, trailing optional parameter, optional member or optional field on an
 * exported schema / inline object type, an overload appended to a function or class method, a
 * new member of a class or enum, or a strict append-only `ZodCommandDefinition` addition to the
 * `readonly` return tuple of `@lushly-dev/specimen-afd`'s `createSpecimenCommands` (#2214), needs
 * at least `minor`. A declaration that joins or leaves the `(not exported)` section needs nothing
 * by itself: what reaches it changed too, and is judged. For Violet Elements, including its 0.x
 * preview, string-literal aliases are compared by value. Removing values requires a major, adding
 * values requires a minor and reordering alone requires no bump.
 *
 * Tuple-length compatibility risk (#2214): `@lushly-dev/specimen-afd`'s `createSpecimenCommands`
 * exposes an inferred `readonly [ZodCommandDefinition<...>, ...]` tuple while the `specimen-afd`
 * major window is closed. Appending new `ZodCommandDefinition` elements at the end preserves
 * iteration, spreading, command registration, and indexing of all existing elements (`0..N-1`),
 * but callers asserting exact tuple length (`ReturnType<typeof createSpecimenCommands>['length']`)
 * or destructuring with fixed arity without a rest element will see a type error. Widening the
 * return type to `readonly ZodCommandDefinition[]` is deferred to the next `specimen-afd` major.
 */

import ts from '@typescript/typescript6';

export const VIOLET_PACKAGE = '@lushly-dev/violet-elements';

/** Bumped when the layout or the rendering changes, so an old report is not compared line by line. */
export const REPORT_FORMAT = 'api-report-format: 2';
/** The section of declarations the exports reach without exporting them. */
export const NOT_EXPORTED = '(not exported)';

const HEAD =
	/^(?:export|declare) (?:\/\* type-only \*\/ )?(?:abstract )?(const enum|\w+) ([\w$.]+)/;
const MODIFIERS = /^(?:(?:private|protected|public|abstract|readonly|declare) )+/;

/**
 * A member line's key (its name, with `static`, `get` or `set` where they apply), whether it is
 * optional (`name?:` or `name?(`) and whether it is abstract.
 */
export function memberInfo(line) {
	const leading = line.match(MODIFIERS)?.[0] ?? '';
	const text = line.slice(leading.length);
	const stat = text.startsWith('static ');
	const after = (stat ? text.slice(7) : text).match(MODIFIERS)?.[0] ?? '';
	const rest = (stat ? text.slice(7) : text).slice(after.length);
	const abstract = /\babstract\b/.test(leading + after);
	let key;
	let optional = false;
	if (/^constructor\(/.test(rest)) key = 'constructor';
	else if (rest.startsWith('new ') || rest.startsWith('new(')) key = 'new()';
	else if (rest.startsWith('(') || rest.startsWith('<')) key = '()';
	else if (rest.startsWith('['))
		key = rest.slice(0, rest.indexOf(']') + 1).replace(/\[[^:]+: /, '[');
	else {
		const accessor = rest.match(/^(get|set) (?![(:<?])/);
		const body = accessor ? rest.slice(4) : rest;
		const name = body.match(/^(\[[^\]]+\]|'[^']*'|"[^"]*"|[^\s?(<:;]+)/)?.[0] ?? body;
		optional = body[name.length] === '?';
		key = accessor ? `${accessor[1]} ${name}` : name;
	}
	return { key: stat ? `static ${key}` : key, optional, abstract };
}

/** The key a member line is known by. */
export const memberKey = (line) => memberInfo(line).key;

/**
 * @returns {{ format: string | null, entries: Map<string, { kind: string, text: string, at: string[] }> }}
 *   keys are `<subpath>`, `<subpath> <export>` and `<subpath> <export>.<member>`; `at` holds the
 *   same parts apart, because a subpath can hold dots and spaces of its own
 */
export function parseReport(text) {
	const lines = text.replace(/\r\n/g, '\n').split('\n');
	const format =
		lines.find((line) => line.startsWith('<!-- api-report-format:'))?.slice(5, -4) ?? null;
	const entries = new Map();
	const add = (key, value) => {
		const had = entries.get(key);
		const joined = had && (had.text ? `${had.text}\n${value.text}` : value.text);
		entries.set(key, had ? { ...had, text: joined } : value);
	};
	let subpath = null;
	let inFence = false;
	let current = null;
	for (const line of lines) {
		const heading = line.match(/^## `(.+)`$/);
		if (heading) {
			subpath = heading[1];
			add(subpath, { kind: 'entry', text: '', at: [subpath] });
			continue;
		}
		if (subpath === null) continue;
		if (!inFence && line.startsWith('File: ')) {
			add(subpath, { kind: 'entry', text: line, at: [subpath] });
			continue;
		}
		if (line === '```ts') {
			inFence = true;
			continue;
		}
		if (line === '```') {
			inFence = false;
			current = null;
			continue;
		}
		if (!inFence || line === '}') continue;
		if (line.startsWith('\t')) {
			if (!current) continue;
			const member = line.slice(1).replace(/,$/, '');
			const info = memberInfo(member);
			add(`${current.key}.${info.key}`, {
				kind: 'member',
				container: current.kind,
				optional: info.optional,
				abstract: info.abstract,
				text: member,
				at: [...current.at, info.key],
			});
			continue;
		}
		const match = line.match(HEAD);
		const kind = match?.[1] ?? 'unknown';
		const name = match?.[2] ?? line;
		const header = line.replace(/ \{\}?$/, '');
		current = { key: `${subpath} ${name}`, kind, at: [subpath, name] };
		add(current.key, { kind, text: header, at: current.at });
	}
	return { format, entries };
}

/**
 * @returns {Array<{ change: 'removed' | 'added' | 'changed', key: string, before?: object, after?: object }>}
 */
export function compareReports(before, after) {
	const changes = [];
	for (const [key, value] of before.entries) {
		const now = after.entries.get(key);
		if (!now) changes.push({ change: 'removed', key, before: value });
		else if (now.text !== value.text)
			changes.push({ change: 'changed', key, before: value, after: now });
	}
	for (const [key, value] of after.entries)
		if (!before.entries.has(key)) changes.push({ change: 'added', key, after: value });
	return changes;
}

/** Splits at commas outside brackets, parentheses, braces and angle brackets. */
function topLevelSplit(text) {
	const parts = [];
	let depth = 0;
	let start = 0;
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if ('([{<'.includes(c)) depth++;
		else if (')]}'.includes(c) || (c === '>' && text[i - 1] !== '=')) depth--;
		else if (c === ',' && depth === 0) {
			parts.push(text.slice(start, i).trim());
			start = i + 1;
		}
	}
	parts.push(text.slice(start).trim());
	return parts.filter(Boolean);
}

/** A signature line cut at its parameter list: `{ head, params, tail }`, or null. */
function splitParameters(line) {
	let angle = 0;
	for (let i = 0; i < line.length; i++) {
		const c = line[i];
		if (c === '<') angle++;
		else if (c === '>' && line[i - 1] !== '=') angle--;
		else if (c === '(' && angle === 0) {
			let depth = 0;
			for (let j = i; j < line.length; j++) {
				if (line[j] === '(') depth++;
				else if (line[j] === ')' && --depth === 0)
					return { head: line.slice(0, i), params: line.slice(i + 1, j), tail: line.slice(j + 1) };
			}
			return null;
		}
	}
	return null;
}

/** Whether `after` is `before` with optional or rest parameters added at the end. */
function addsTrailingOptional(before, after) {
	const a = splitParameters(before);
	const b = splitParameters(after);
	if (!a || !b || a.head !== b.head || a.tail !== b.tail) return false;
	const old = topLevelSplit(a.params);
	const now = topLevelSplit(b.params);
	if (now.length <= old.length || old.some((param, i) => now[i] !== param)) return false;
	return now.slice(old.length).every((param) => /^(\.\.\.[\w$]+|[\w$]+\?): /.test(param));
}

/** Find the matching closing delimiter for `open` at `start`, respecting nesting and quotes. */
function findMatching(text, start, open, close) {
	let depth = 0;
	let quote = null;
	for (let i = start; i < text.length; i++) {
		const c = text[i];
		if (quote) {
			if (c === '\\') i++;
			else if (c === quote) quote = null;
			continue;
		}
		if (c === "'" || c === '"' || c === '`') quote = c;
		else if (c === open) depth++;
		else if (c === close && (close !== '>' || text[i - 1] !== '=') && --depth === 0) return i;
	}
	return -1;
}

/** Split an object or Zod-shape body on top-level `;`, respecting nesting and quotes. */
function splitMembers(body) {
	const parts = [];
	let depth = 0;
	let quote = null;
	let start = 0;
	for (let i = 0; i < body.length; i++) {
		const c = body[i];
		if (quote) {
			if (c === '\\') i++;
			else if (c === quote) quote = null;
			continue;
		}
		if (c === "'" || c === '"' || c === '`') quote = c;
		else if ('([{<'.includes(c)) depth++;
		else if (')]}'.includes(c) || (c === '>' && body[i - 1] !== '=')) depth--;
		else if (c === ';' && depth === 0) {
			parts.push(body.slice(start, i).trim());
			start = i + 1;
		}
	}
	const tail = body.slice(start).trim();
	if (tail) parts.push(tail);
	return parts.filter(Boolean);
}

/** Split a generic argument list on top-level `,`, respecting nesting and quotes. */
function splitTypeArgs(body) {
	const parts = [];
	let depth = 0;
	let quote = null;
	let start = 0;
	for (let i = 0; i < body.length; i++) {
		const c = body[i];
		if (quote) {
			if (c === '\\') i++;
			else if (c === quote) quote = null;
			continue;
		}
		if (c === "'" || c === '"' || c === '`') quote = c;
		else if ('([{<'.includes(c)) depth++;
		else if (')]}'.includes(c) || (c === '>' && body[i - 1] !== '=')) depth--;
		else if (c === ',' && depth === 0) {
			parts.push(body.slice(start, i).trim());
			start = i + 1;
		}
	}
	const tail = body.slice(start).trim();
	if (tail) parts.push(tail);
	return parts;
}

function parseShapeMember(member) {
	const match = member.match(/^(readonly )?('[^']*'|"[^"]*"|[\w$]+)(\?)?:\s*([\s\S]+)$/);
	if (!match) return null;
	return {
		readonly: Boolean(match[1]),
		name: match[2],
		optional: Boolean(match[3]),
		type: match[4],
	};
}

function isZodOptionalType(type) {
	const match = type.match(/^(?:z\.)?ZodOptional</);
	if (!match) return false;
	return findMatching(type, match[0].length - 1, '<', '>') === type.length - 1;
}

function compareBraceBodies(bodyA, bodyB, isZodObject, allowPlainObject) {
	if (bodyA === bodyB) return 'equal';
	const mapA = new Map();
	const mapB = new Map();
	for (const m of splitMembers(bodyA)) {
		const parsed = parseShapeMember(m);
		if (!parsed || mapA.has(parsed.name)) return 'incompatible';
		mapA.set(parsed.name, parsed);
	}
	for (const m of splitMembers(bodyB)) {
		const parsed = parseShapeMember(m);
		if (!parsed || mapB.has(parsed.name)) return 'incompatible';
		mapB.set(parsed.name, parsed);
	}
	let added = false;
	for (const [name, a] of mapA) {
		const b = mapB.get(name);
		if (!b || a.readonly !== b.readonly || a.optional !== b.optional) return 'incompatible';
		const res = matchTypeWithOptionalAdditions(a.type, b.type, !isZodObject && allowPlainObject);
		if (res === 'incompatible') return 'incompatible';
		if (res === 'added') added = true;
	}
	for (const [name, b] of mapB) {
		if (mapA.has(name)) continue;
		const ok = isZodObject
			? !b.optional && isZodOptionalType(b.type)
			: allowPlainObject && b.optional;
		if (!ok) return 'incompatible';
		added = true;
	}
	return added ? 'added' : 'equal';
}

/**
 * Walk two type strings in lockstep, allowing optional-field additions ONLY inside:
 * 1. `(z.)?ZodObject<{ ... }, ...>` shapes (added members must be `(z.)?ZodOptional<...>`)
 * 2. Plain object payload types inside the output (second) type argument of
 *    `ZodCommandDefinition<Input, Output>` (added members must be `name?: ...`), never inside
 *    string/template literals or type-level operators (`Required<...>`, `keyof`, `extends`, etc.).
 */
function matchTypeWithOptionalAdditions(before, after, allowPlainObject = false) {
	if (before === after) return 'equal';
	let i = 0;
	let j = 0;
	let added = false;
	while (i < before.length && j < after.length) {
		const c = before[i];
		if (c === "'" || c === '"' || c === '`') {
			if (after[j] !== c) return 'incompatible';
			const quote = c;
			i++;
			j++;
			while (i < before.length && j < after.length) {
				if (before[i] !== after[j]) return 'incompatible';
				if (before[i] === '\\') {
					i++;
					j++;
					if (i >= before.length || j >= after.length || before[i] !== after[j])
						return 'incompatible';
					i++;
					j++;
					continue;
				}
				const done = before[i] === quote;
				i++;
				j++;
				if (done) break;
			}
			continue;
		}
		if (c === '<' && after[j] === '<') {
			const prefix = before.slice(0, i);
			const endA = findMatching(before, i, '<', '>');
			const endB = findMatching(after, j, '<', '>');
			if (endA < 0 || endB < 0) return 'incompatible';
			if (/(?:^|[^\w$])ZodCommandDefinition$/.test(prefix)) {
				const argsA = splitTypeArgs(before.slice(i + 1, endA));
				const argsB = splitTypeArgs(after.slice(j + 1, endB));
				if (argsA.length !== 2 || argsB.length !== 2) return 'incompatible';
				const resIn = matchTypeWithOptionalAdditions(argsA[0], argsB[0], false);
				if (resIn === 'incompatible') return 'incompatible';
				const resOut = matchTypeWithOptionalAdditions(argsA[1], argsB[1], true);
				if (resOut === 'incompatible') return 'incompatible';
				if (resIn === 'added' || resOut === 'added') added = true;
				i = endA + 1;
				j = endB + 1;
				continue;
			}
			// Any other generic wrapper (e.g. Required<...>, Pick<...>, Omit<...>) disallows plain
			// object additions inside its arguments; ZodObject<...> is handled directly at `{`.
			if (!/(?:^|[^\w$])(?:z\.)?ZodObject$/.test(prefix)) {
				const res = matchTypeWithOptionalAdditions(
					before.slice(i + 1, endA),
					after.slice(j + 1, endB),
					false
				);
				if (res === 'incompatible') return 'incompatible';
				if (res === 'added') added = true;
				i = endA + 1;
				j = endB + 1;
				continue;
			}
		}
		if (c === '{' && after[j] === '{') {
			const endA = findMatching(before, i, '{', '}');
			const endB = findMatching(after, j, '{', '}');
			if (endA < 0 || endB < 0) return 'incompatible';
			const prefix = before.slice(0, i);
			const isZodObject = /(?:^|[^\w$])(?:z\.)?ZodObject<$/.test(prefix);
			const plainAllowed = allowPlainObject && !/(?:^|[^\w$])(?:keyof|extends)\s+$/.test(prefix);
			if (!isZodObject && !plainAllowed) {
				if (before.slice(i, endA + 1) !== after.slice(j, endB + 1)) return 'incompatible';
			} else {
				const res = compareBraceBodies(
					before.slice(i + 1, endA),
					after.slice(j + 1, endB),
					isZodObject,
					plainAllowed
				);
				if (res === 'incompatible') return 'incompatible';
				if (res === 'added') added = true;
			}
			i = endA + 1;
			j = endB + 1;
			continue;
		}
		if (c !== after[j]) return 'incompatible';
		i++;
		j++;
	}
	if (i !== before.length || j !== after.length) return 'incompatible';
	return added ? 'added' : 'equal';
}

/**
 * Whether `after` differs from `before` only by adding optional fields to exported ZodObject
 * shapes (`name: (z.)?ZodOptional<...>`) or `ZodCommandDefinition` output payload objects
 * (`name?: ...`) (#4645).
 */
function differsOnlyByAddedOptionalFields(before, after) {
	if (before === after) return false;
	return matchTypeWithOptionalAdditions(before, after, false) === 'added';
}

const SPECIMEN_AFD_PACKAGE = '@lushly-dev/specimen-afd';
const CREATE_SPECIMEN_COMMANDS_KEY = '. createSpecimenCommands';
const CREATE_SPECIMEN_COMMANDS_PREFIX = 'export function createSpecimenCommands(';

/**
 * Splits a comma-separated type list while enforcing balanced delimiters (`()`, `[]`, `{}`, `<>`),
 * closed quotes, and non-empty elements. Returns `null` on any malformed or ambiguous input so the
 * caller falls back to `major`.
 */
function splitStrictCommaList(body) {
	const parts = [];
	const stack = [];
	const closeFor = { '(': ')', '[': ']', '{': '}', '<': '>' };
	let quote = null;
	let start = 0;
	for (let i = 0; i < body.length; i++) {
		const c = body[i];
		if (quote) {
			if (c === '\\') {
				i++;
				if (i >= body.length) return null;
			} else if (c === quote) {
				quote = null;
			}
			continue;
		}
		if (c === "'" || c === '"' || c === '`') quote = c;
		else if (closeFor[c]) stack.push(closeFor[c]);
		else if (c === ')' || c === ']' || c === '}' || (c === '>' && body[i - 1] !== '=')) {
			if (!stack.length || stack[stack.length - 1] !== c) return null;
			stack.pop();
		} else if (c === ',' && stack.length === 0) {
			const part = body.slice(start, i).trim();
			if (!part) return null;
			parts.push(part);
			start = i + 1;
		}
	}
	if (quote !== null || stack.length !== 0) return null;
	const tail = body.slice(start).trim();
	if (!tail) return null;
	parts.push(tail);
	return parts;
}

/** Whether a tuple element is a plain, exact-arity `ZodCommandDefinition<Input, Output>`. */
function isZodCommandDefinitionElement(elem) {
	const prefix = 'ZodCommandDefinition<';
	if (!elem.startsWith(prefix)) return false;
	if (findMatching(elem, prefix.length - 1, '<', '>') !== elem.length - 1) return false;
	const typeArgs = splitStrictCommaList(elem.slice(prefix.length, -1));
	return typeArgs !== null && typeArgs.length === 2;
}

/**
 * Parses `export function createSpecimenCommands(...): readonly [ZodCommandDefinition<...>, ...];`
 * into `{ signature, elements }`, or returns `null` if the line does not match that exact shape.
 */
function parseCreateSpecimenCommandsTuple(line) {
	if (!line.startsWith(CREATE_SPECIMEN_COMMANDS_PREFIX)) return null;
	const openParen = CREATE_SPECIMEN_COMMANDS_PREFIX.length - 1;
	const closeParen = findMatching(line, openParen, '(', ')');
	if (closeParen < 0) return null;
	const signature = line.slice(0, closeParen + 1);
	const returnPart = line.slice(closeParen + 1);
	if (!returnPart.startsWith(': readonly [') || !returnPart.endsWith('];')) return null;
	const openBracket = closeParen + 1 + ': readonly '.length;
	const closeBracket = findMatching(line, openBracket, '[', ']');
	if (closeBracket !== line.length - 2) return null;
	const elements = splitStrictCommaList(line.slice(openBracket + 1, closeBracket));
	if (!elements || elements.length === 0) return null;
	if (!elements.every(isZodCommandDefinitionElement)) return null;
	return { signature, elements };
}

/**
 * Narrow `minor` classification for `@lushly-dev/specimen-afd`'s `createSpecimenCommands` (#2214):
 * returns `true` ONLY when `after` keeps the exact signature and every existing tuple element at
 * its original index (`0..before.length - 1`) unchanged and appends one or more well-formed
 * `ZodCommandDefinition<Input, Output>` elements to the `readonly [...]` return tuple.
 *
 * Compatibility risk: callers asserting exact tuple length or fixed-arity destructuring without a
 * rest element will see a type error; callers that iterate, spread, register, or index existing
 * slots (`0..before.length - 1`) remain compatible. Any edit to an earlier element, removal,
 * reordering, widening, signature change, unrelated tuple, or ambiguous diff returns `false`
 * (keeping `major`).
 */
function appendsToCreateSpecimenCommandsTuple(before, after, key, packageName) {
	if (packageName !== SPECIMEN_AFD_PACKAGE || key !== CREATE_SPECIMEN_COMMANDS_KEY) return false;
	if (before.kind !== 'function' || after.kind !== 'function') return false;
	if (before.text.includes('\n') || after.text.includes('\n')) return false;
	const oldTuple = parseCreateSpecimenCommandsTuple(before.text);
	const newTuple = parseCreateSpecimenCommandsTuple(after.text);
	if (!oldTuple || !newTuple) return false;
	if (oldTuple.signature !== newTuple.signature) return false;
	if (newTuple.elements.length <= oldTuple.elements.length) return false;
	return oldTuple.elements.every((elem, i) => newTuple.elements[i] === elem);
}

/**
 * A changed signature that every old call still matches: overloads appended after the old ones,
 * which still resolve first, trailing optional parameters, optional fields added to an exported
 * schema or inline object type (#4645), or strict append-only `ZodCommandDefinition` additions to
 * `@lushly-dev/specimen-afd`'s `createSpecimenCommands` readonly return tuple (#2214). Returns why,
 * or null. A new overload of an interface, object-type or abstract member is not one: every
 * implementation must add it.
 */
function compatibleChange(before, after, key, packageName) {
	const old = before.text.split('\n');
	const now = after.text.split('\n');
	const implemented =
		before.kind === 'member' &&
		(REQUIRED_MEMBER_CONTAINERS.has(after.container) || before.abstract || after.abstract);
	if (!implemented && now.length > old.length && old.every((line, i) => now[i] === line))
		return 'added overload';
	if (
		now.length === old.length &&
		old.every((line, i) => line === now[i] || addsTrailingOptional(line, now[i]))
	)
		return 'added optional parameter';
	if (
		now.length === old.length &&
		old.every((line, i) => line === now[i] || differsOnlyByAddedOptionalFields(line, now[i]))
	)
		return 'added optional field';
	if (appendsToCreateSpecimenCommandsTuple(before, after, key, packageName))
		return 'appended command definition';
	return null;
}

const REQUIRED_MEMBER_CONTAINERS = new Set(['interface', 'type']);

/** Whether `key` names an export of the entry point, or a member of the export, `parent` names. */
const within = (key, parent) => key.startsWith(`${parent} `) || key.startsWith(`${parent}.`);
/** The same, decided by a change's place in the report rather than by the text of its key. */
const placeOf = ({ before, after }) => (before ?? after).at;
export const inside = (at, parent) =>
	at.length > parent.length && parent.every((part, i) => at[i] === part);

const noun = (what) => (what === 'member' ? 'member' : what === 'entry' ? 'entry point' : 'export');

/** Only a plain Violet string-literal alias can gain values without changing another contract. */
function literalValues(entry) {
	if (entry.kind !== 'type' || !/^(?:export|declare) type [\w$.]+ = /.test(entry.text)) return null;
	const source = ts.createSourceFile('alias.ts', entry.text, ts.ScriptTarget.Latest);
	const [alias] = source.statements;
	if (
		source.parseDiagnostics.length ||
		source.statements.length !== 1 ||
		!ts.isTypeAliasDeclaration(alias)
	)
		return null;
	const members = ts.isUnionTypeNode(alias.type) ? alias.type.types : [alias.type];
	const values = new Set();
	for (const member of members) {
		if (!ts.isLiteralTypeNode(member) || !ts.isStringLiteral(member.literal)) return null;
		values.add(member.literal.text);
	}
	return values;
}

/** The bump a set of report changes needs, with one reason per change that sets it. */
export function requiredBumps(changes, options) {
	const { major, minor } = classifyChanges(changes, options);
	const reasons = (found) => found.map(({ reason }) => reason);
	if (major.length) return { level: 'major', reasons: reasons(major) };
	if (minor.length) return { level: 'minor', reasons: reasons(minor) };
	return { level: null, reasons: [] };
}

/**
 * Each change as `{ item, reason }`: `major` and `minor` hold those that need that bump, and `other`
 * the unexported declarations that joined or left, which need none by themselves. A change inside
 * something that is itself new or gone is left out. `exact` finds that by place: the text of the
 * keys also takes `./theme.css` for a part of `./theme`, which `requiredBumps` still does.
 */
export function classifyChanges(changes, { packageName, exact = false } = {}) {
	const partOf = (item, other) =>
		exact ? inside(placeOf(item), placeOf(other)) : within(item.key, other.key);
	const major = [];
	const minor = [];
	const other = [];
	for (const item of changes) {
		const label = item.key.replace(/^(\S+|\(not exported\)) /, (_, sub) =>
			sub === '.' ? '' : `${sub} `
		);
		const what = item.after?.kind ?? item.before?.kind;
		// A declaration joining or leaving the unexported section changes nothing a caller names.
		const unexported = item.key === NOT_EXPORTED || item.key.startsWith(`${NOT_EXPORTED} `);
		const isContainer = what !== 'member';
		if (unexported && isContainer && item.change !== 'changed') {
			if (item.key !== NOT_EXPORTED) other.push({ item, reason: `${item.change} ${label}` });
			continue;
		}
		if (item.change === 'removed') {
			// An export or entry point whose members all go is reported once, at its own key.
			const parent = changes.some(
				(other) => other.change === 'removed' && other !== item && partOf(item, other)
			);
			if (!parent) major.push({ item, reason: `removed ${noun(what)} ${label}` });
		} else if (item.change === 'changed') {
			if (packageName === VIOLET_PACKAGE) {
				const old = literalValues(item.before);
				const now = literalValues(item.after);
				if (old && now) {
					const removed = old.difference(now);
					if (removed.size)
						major.push({
							item,
							reason: `changed export ${label}: removed ${[...removed].map((value) => JSON.stringify(value)).join(', ')}`,
						});
					else if (now.size > old.size)
						minor.push({ item, reason: `added literal values to ${label}` });
					continue;
				}
			}
			const compatible = compatibleChange(item.before, item.after, item.key, packageName);
			if (compatible) minor.push({ item, reason: `${compatible} to ${label}` });
			else
				major.push({
					item,
					reason: `changed ${noun(what)} ${label}: \`${item.before.text}\` is now \`${item.after.text}\``,
				});
		} else if (
			changes.some((other) => other.change === 'added' && other !== item && partOf(item, other))
		) {
			// Part of an export or entry point that is itself new.
		} else if (
			what === 'member' &&
			((REQUIRED_MEMBER_CONTAINERS.has(item.after.container) && !item.after.optional) ||
				(item.after.container === 'class' && item.after.abstract))
		) {
			major.push({
				item,
				reason: `new ${item.after.abstract ? 'abstract' : 'required'} member ${label}`,
			});
		} else minor.push({ item, reason: `added ${noun(what)} ${label}` });
	}
	return { major, minor, other };
}
