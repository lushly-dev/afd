import { describe, expect, it } from 'vitest';
import { parseMarkdownFrontmatter } from './pack-frontmatter.js';

function read(header: string): Record<string, unknown> {
	const result = parseMarkdownFrontmatter(`---\n${header}\n---\nBody\n`);
	if (!result.ok) throw new Error(result.message);
	return result.data;
}

describe('a comment in pack frontmatter', () => {
	it('on a line of its own is skipped', () => {
		const data = read('# shown in the picker\nname: notes\ndescription: Drafts notes.');
		expect(data).toEqual({ name: 'notes', description: 'Drafts notes.' });
	});

	it('after a value is not part of the value', () => {
		const data = read('name: notes # the folder name\ndescription: Drafts notes.');
		expect(data.name, 'the comment became part of the name').toBe('notes');
	});

	it.each([
		['a plain value', 'a: Drafts notes.  # x', 'Drafts notes.'],
		['a comment after a tab', 'a: notes\t# x', 'notes'],
		['a comment that holds quotes', `a: notes # it's "x"`, 'notes'],
		['a boolean', 'a: true # x', true],
		['a number', 'a: 3 # x', 3],
		['a single-quoted value', "a: 'it''s # one' # y", "it's # one"],
		['a double-quoted value', String.raw`a: "a \" # b" # y`, 'a " # b'],
		['an inline list', 'a: [a-b] # y', ['a-b']],
		['an inline list, with a bracket in the comment', 'a: [a-b, c] # y]', ['a-b', 'c']],
		['an inline list with quotes', `a: ["x ] # y", don't] # z`, ['x ] # y', "don't"]],
		['a nested inline object', 'a: {"b":{"c": [1, 2]}} # y', { b: { c: [1, 2] } }],
		['an inline object', 'a: {"b": "} # c"} # y', { b: '} # c' }],
		['a block list', 'a: # x\n  - b # y\n  - "c: d" # z', ['b', 'c: d']],
		[
			'a list of maps',
			'a: # v\n  - # w\n    b: c # x\n  - d: "e # f" # y',
			[{ b: 'c' }, { d: 'e # f' }],
		],
		['a nested map', 'a: # x\n  b: c', { b: 'c' }],
		['a block text header', 'a: | # x\n  one\n  two # kept', 'one\ntwo # kept'],
	])('ends %s', (_name, header, expected) => {
		expect(read(header).a).toEqual(expected);
	});

	it.each([
		['with no space before it', 'a: C# notes', 'C# notes'],
		['inside quotes', 'a: "issue #42"', 'issue #42'],
	])('does not start at a # %s', (_name, header, expected) => {
		expect(read(header).a).toBe(expected);
	});

	it.each(['a: "b" c', 'a: [b] c # d', "a: 'b'# c"])('is all that may follow %s', (header) => {
		expect(() => read(header)).toThrow('Only a comment, after a space, may follow');
	});

	it.each([
		['|', 'Fixes\n#42 first.'],
		['>', 'Fixes #42 first.'],
	])('is text inside a %s block', (style, expected) => {
		expect(read(`a: ${style}\n  Fixes\n  #42 first.\nb: c`)).toEqual({ a: expected, b: 'c' });
	});

	it('is text on the first line of a block, and a comment again after it', () => {
		expect(read('a: |\n    #42\n    first\n  # x\n    # y\nb: c')).toEqual({
			a: '#42\nfirst',
			b: 'c',
		});
	});
});

describe('the first property of a list item', () => {
	it.each([
		['a comment', '    # what to look for\n'],
		['a comment at the margin', '# what to look for\n'],
		['a blank line', '\n'],
		['a comment and a blank line', '    # what to look for\n\n'],
	])('may be followed by %s', (_name, between) => {
		expect(read(`args:\n  - name: query\n${between}    type: string\n  - name: next`).args).toEqual(
			[{ name: 'query', type: 'string' }, { name: 'next' }]
		);
	});

	it.each([
		['|', 'one\n#2\n  three'],
		['>-', 'one #2   three'],
	])('may be a %s block', (style, description) => {
		const item = `  - description: ${style} # x\n      one\n      #2\n        three\n    # y\n    name: a`;
		expect(read(`args:\n${item}\n  - name: b\nc: d`)).toEqual({
			args: [{ description, name: 'a' }, { name: 'b' }],
			c: 'd',
		});
	});

	it('may be a block that ends the list item', () => {
		expect(read('args:\n  - a: |\n      one\n\n  - b: |\n      two').args).toEqual([
			{ a: 'one' },
			{ b: 'two' },
		]);
	});

	it('still refuses a later property at another indentation', () => {
		expect(() => read('args:\n  - a: b\n\n    c: d\n      e: f')).toThrow(
			'Unexpected indentation at frontmatter line 6'
		);
	});
});

describe('pack frontmatter values', () => {
	it.each([
		['>-', 'Drafts notes.'],
		['|-', 'Drafts\nnotes.'],
	])('reads a %s block', (style, expected) => {
		expect(read(`a: ${style}\n  Drafts\n  notes.`).a).toBe(expected);
	});

	it('keeps a comma inside a quoted list element', () => {
		expect(read(`a: [a-b, "c, d", 'e, f']`).a).toEqual(['a-b', 'c, d', 'e, f']);
	});

	it('reads a quote inside an unquoted list element as text', () => {
		expect(read(`a: [x:'b, c', d] # it's`).a).toEqual(["x:'b", "c'", 'd']);
	});
});
