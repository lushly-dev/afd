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
 * A new entry point, export, trailing optional parameter or optional member, an overload appended
 * to a function or class method, or a new member of a class or enum, needs at least `minor`. A
 * declaration that joins or leaves the
 * `(not exported)` section needs nothing by itself: what reaches it changed too, and is judged.
 */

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
 * @returns {{ format: string | null, entries: Map<string, { kind: string, text: string }> }}
 *   keys are `<subpath>`, `<subpath> <export>` and `<subpath> <export>.<member>`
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
			add(subpath, { kind: 'entry', text: '' });
			continue;
		}
		if (subpath === null) continue;
		if (!inFence && line.startsWith('File: ')) {
			add(subpath, { kind: 'entry', text: line });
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
			});
			continue;
		}
		const match = line.match(HEAD);
		const kind = match?.[1] ?? 'unknown';
		const name = match?.[2] ?? line;
		const header = line.replace(/ \{\}?$/, '');
		current = { key: `${subpath} ${name}`, kind };
		add(current.key, { kind, text: header });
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

/**
 * A changed signature that every old call still matches: overloads appended after the old ones,
 * which still resolve first, or trailing optional parameters. Returns why, or null. A new overload
 * of an interface, object-type or abstract member is not one: every implementation must add it.
 */
function compatibleChange(before, after) {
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
	return null;
}

const REQUIRED_MEMBER_CONTAINERS = new Set(['interface', 'type']);

/** Whether `key` names an export of the entry point, or a member of the export, `parent` names. */
const within = (key, parent) => key.startsWith(`${parent} `) || key.startsWith(`${parent}.`);

const noun = (what) => (what === 'member' ? 'member' : what === 'entry' ? 'entry point' : 'export');

/** The bump a set of report changes needs, with one reason per change that sets it. */
export function requiredBumps(changes) {
	const major = [];
	const minor = [];
	for (const item of changes) {
		const label = item.key.replace(/^(\S+|\(not exported\)) /, (_, sub) =>
			sub === '.' ? '' : `${sub} `
		);
		const what = item.after?.kind ?? item.before?.kind;
		// A declaration joining or leaving the unexported section changes nothing a caller names.
		const unexported = item.key === NOT_EXPORTED || item.key.startsWith(`${NOT_EXPORTED} `);
		const isContainer = what !== 'member';
		if (unexported && isContainer && item.change !== 'changed') continue;
		if (item.change === 'removed') {
			// An export or entry point whose members all go is reported once, at its own key.
			const parent = changes.some(
				(other) => other.change === 'removed' && other !== item && within(item.key, other.key)
			);
			if (!parent) major.push(`removed ${noun(what)} ${label}`);
		} else if (item.change === 'changed') {
			const compatible = compatibleChange(item.before, item.after);
			if (compatible) minor.push(`${compatible} to ${label}`);
			else
				major.push(
					`changed ${noun(what)} ${label}: \`${item.before.text}\` is now \`${item.after.text}\``
				);
		} else if (
			changes.some(
				(other) => other.change === 'added' && other !== item && within(item.key, other.key)
			)
		) {
			// Part of an export or entry point that is itself new.
		} else if (
			what === 'member' &&
			((REQUIRED_MEMBER_CONTAINERS.has(item.after.container) && !item.after.optional) ||
				(item.after.container === 'class' && item.after.abstract))
		) {
			major.push(`new ${item.after.abstract ? 'abstract' : 'required'} member ${label}`);
		} else minor.push(`added ${noun(what)} ${label}`);
	}
	if (major.length) return { level: 'major', reasons: major };
	if (minor.length) return { level: 'minor', reasons: minor };
	return { level: null, reasons: [] };
}
