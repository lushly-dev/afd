import { readdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build, type Rolldown } from 'vite';
import { describe, expect, it } from 'vitest';
import { narrowFastMessages, narrowMessages } from '../scripts/narrow-fast-messages.mjs';

const chromePackage = fileURLToPath(new URL('../../chrome/package.json', import.meta.url));
const FAST_ESM = dirname(createRequire(chromePackage).resolve('@lushly-dev/fast-element'));
const interfaces = join(FAST_ESM, 'interfaces.js');

/** A page that reads one code from the library, built with the plugin: its code, and the modules in it. */
async function bundle(): Promise<{ code: string; modules: string[] }> {
	const result = await build({
		configFile: false,
		logLevel: 'silent',
		plugins: [
			{
				name: 'entry',
				resolveId: (id) => (id === 'virtual:entry' ? '\0entry' : null),
				load: (id) =>
					id === '\0entry'
						? `import { Message } from ${JSON.stringify(interfaces.replaceAll('\\', '/'))}; console.log(Message.missingElementDefinition);`
						: null,
			},
			narrowFastMessages(),
		],
		build: { write: false, modulePreload: false, rolldownOptions: { input: 'virtual:entry' } },
	});
	const { output } = result as Rolldown.RolldownOutput;
	const chunks = output.filter((item) => item.type === 'chunk');
	return {
		code: chunks.map(({ code }) => code).join(''),
		modules: chunks.flatMap(({ moduleIds }) => moduleIds),
	};
}

/**
 * How `source` uses `Message`, without the reads of one code by its name (`Message.noDefaultResolver`) and the plain
 * import that brings it: nothing, or what the narrowed module could not answer.
 */
function otherUses(source: string, names: ReadonlySet<string>): string[] {
	const code = source
		.replace(/\/\*[\s\S]*?\*\//g, '')
		.replace(/^\s*\/\/.*$/gm, '')
		.replace(/import\s*\{[^}]*\}\s*from\s*["'][^"']+["'];/g, (statement) =>
			/\bMessage\s+as\b/.test(statement) ? statement : ''
		);
	return [...code.matchAll(/.*?\bMessage\b(?:\.(\w+)\b(?!\s*=[^=]))?/g)]
		.filter(([, name]) => !name || !names.has(name))
		.map(([use]) => use.trim());
}

describe("narrowing @lushly-dev/fast-element's error codes for Loam web", () => {
	it('keeps every code under its own name', async () => {
		const library = (await import(pathToFileURL(interfaces).href)) as {
			Message: Record<string, number | string>;
		};
		const table = Object.entries(library.Message).filter(([, code]) => typeof code === 'number');
		const code = narrowMessages(await readFile(interfaces, 'utf8'));
		expect(table.length).toBeGreaterThan(20);
		expect(code).toContain(
			`${table.map(([name, code]) => `export const ${name} = ${code};\n`).join('')}export * as Message from './interfaces.js';`
		);
	});

	it('leaves the rest of the module as it is', async () => {
		const source = (await readFile(interfaces, 'utf8')).replaceAll('\r\n', '\n');
		const [before, after] = narrowMessages(source).split(
			/(?:export const \w+ = \d+;\n)+export \* as Message from .*;/
		) as [string, string];
		expect(after).not.toBe('');
		expect(source.startsWith(before)).toBe(true);
		expect(source.endsWith(after)).toBe(true);
	});

	it('writes the code where it is read, and no name', async () => {
		const { code } = await bundle();
		expect(code).toContain('1401');
		expect(code).not.toContain('missingElementDefinition');
		expect(code).not.toContain('needsArrayObservation');
	});

	it('refuses a table of another shape', () => {
		expect(() => narrowMessages('export const Message = {};')).toThrow(/changed shape/);
		expect(() =>
			narrowMessages(
				'export var Message;\n(function (Message) {\n    Message[Message["one"] = 1 + 1] = "one";\n})(Message || (Message = {}));'
			)
		).toThrow(/changed shape/);
	});

	it('refuses a module that reads the table itself', async () => {
		const source = await readFile(interfaces, 'utf8');
		expect(() => narrowMessages(`${source}\n// Says a Message.`)).not.toThrow();
		expect(() =>
			narrowMessages(`${source}\nexport const first = () => Message.noDefaultResolver;`)
		).toThrow(/changed shape/);
	});

	it('puts no module of its own in the page, only the library file the codes are from', async () => {
		const { modules } = await bundle();
		expect(modules.map((id) => id.replaceAll('\\', '/'))).toEqual([
			interfaces.replaceAll('\\', '/'),
			'\0entry',
		]);
	});

	it('the library reads a code by its name alone', async () => {
		const { Message } = (await import(pathToFileURL(interfaces).href)) as { Message: object };
		const names = new Set(Object.keys(Message).filter((name) => !/^\d+$/.test(name)));
		const files = (await readdir(FAST_ESM, { recursive: true })).filter((file) =>
			file.endsWith('.js')
		);
		let readers = 0;
		for (const file of files) {
			const source = await readFile(join(FAST_ESM, file), 'utf8');
			// The declarative module has a table of its own, under the same name.
			if (/interfaces\.js$/.test(file) || /^declarative[\\/]/.test(file)) continue;
			if (/\bMessage\./.test(source)) readers += 1;
			expect(otherUses(source, names), file).toEqual([]);
		}
		expect(readers).toBeGreaterThan(5);
	});

	it.each([
		'f(1, Message);',
		'return Message;',
		'const all = { ...Message };',
		'if (code in Message) f();',
		'const name = Message[code];',
		'const name = Message?.[code];',
		'const { noDefaultResolver } = Message;',
		'for (const [name] of Object.entries(Message)) f(name);',
		'export { Message };',
		'Message.noDefaultResolver = 1;',
		'f(Message.unknownCode);',
		'import { isString, Message as M } from "../interfaces.js";',
	])('sees a use that needs the table: %s', (use) => {
		const names = new Set(['noDefaultResolver']);
		const source = `import { Message } from "../interfaces.js";\nthrow FAST.error(Message.noDefaultResolver, {});\n`;
		expect(otherUses(source, names)).toEqual([]);
		expect(otherUses(source + use, names)).toHaveLength(1);
	});

	it('is in the page build', async () => {
		const config = await readFile(
			fileURLToPath(new URL('../vite.config.ts', import.meta.url)),
			'utf8'
		);
		expect(config).toContain('narrowFastMessages(),');
	});
});
