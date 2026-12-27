/**
 * narrowFastMessages: a Vite plugin that drops the names of `@lushly-dev/fast-element`'s error codes from Loam's page.
 *
 * `Message` in `interfaces.js` is a two-way table of each code and its name, and first paint holds all of it to read a
 * few codes. Only the library's `debug.js`, which Loam's page never loads, turns a code into words. Here each code is a
 * constant of `interfaces.js`, and `Message` is that module, imported by itself, so the bundler writes the number where
 * the library reads it and leaves the rest out. An error says what it said before: its code.
 *
 * The codes stay in the library's own file, not a virtual module, so the build's module record names only files whose
 * licence the desktop's notices can find (#2808).
 *
 * It fails the build when the library's table changes shape, or when anything else in that module reads it.
 * `src/narrow-fast-messages.test.ts` holds the library to reading codes by name alone.
 */

const INTERFACES = /[\\/]fast-element[\\/]dist[\\/]esm[\\/]interfaces\.js(\?.*)?$/;
const TABLE =
	/export var Message;\n\(function \(Message\) \{\n([\s\S]*?)\n\}\)\(Message \|\| \(Message = \{\}\)\);/;
const ENTRY = /^Message\[Message\["(\w+)"\] = (\d+)\] = "\1";$/;

/** The library's module with each code a constant, and `Message` the module itself. */
export function narrowMessages(source) {
	const text = source.replaceAll('\r\n', '\n');
	const lines = TABLE.exec(text)?.[1]
		.replace(/\/\*[\s\S]*?\*\//g, '')
		.split('\n')
		.map((line) => line.trim())
		.filter((line) => line !== '' && !line.startsWith('//'));
	const entries = lines?.map((line) => ENTRY.exec(line));
	// The module has no `Message` of its own afterwards, so nothing else in it may read one.
	const rest = text.replace(TABLE, '').replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, '');
	if (!entries?.length || entries.includes(null) || /\bMessage\b/.test(rest))
		throw new Error(
			'narrow-fast-messages: fast-element interfaces.js changed shape; review scripts/narrow-fast-messages.mjs'
		);
	const codes = entries.map(([, name, code]) => `export const ${name} = ${code};`);
	return text.replace(TABLE, [...codes, "export * as Message from './interfaces.js';"].join('\n'));
}

export function narrowFastMessages() {
	return {
		name: 'loam-narrow-fast-messages',
		apply: 'build',
		enforce: 'pre',
		transform(code, id) {
			return INTERFACES.test(id) ? { code: narrowMessages(code), map: null } : null;
		},
	};
}
