/**
 * The skill catalog (`spec/mcp-resources.md`, S2 to S8): its checks, orders, MIME types and
 * directory listing, shared across Node's synchronous `SkillCatalog` and the browser-safe
 * WebCrypto `@lushly-dev/afd-server/direct-skills` catalog, plus reading a skill from disk.
 * The cases follow the Rust catalog's (`packages/rust/src/server/skills.rs`).
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadVectors } from '../../core/test-support/vectors.js';
import { createDirectSkillCatalog, DIGEST_META_KEY, SKILLS_EXTENSION_ID } from './direct-skills.js';
import {
	MAX_SKILL_BYTES,
	MAX_SKILL_FILES,
	type Skill,
	SkillCatalog,
	type SkillCatalogOptions,
	skillFromDirectory,
	skillMimeType,
} from './skills.js';
import { bytesToBase64 } from './skills-core.js';

const skillMd = (name: string) => `---\nname: ${name}\ndescription: Does ${name}.\n---\n\nBody.\n`;

interface CatalogLike {
	readonly directoryRead: boolean;
	readonly size: number;
	entries(): Record<string, unknown>[];
	entry(uri: string): Record<string, unknown> | undefined;
	resources(): Record<string, unknown>[];
	file(uri: string): { bytes: Uint8Array; mimeType: string } | undefined;
	directory(uri: string): Record<string, unknown>[] | undefined;
}

const IMPLEMENTATIONS: ReadonlyArray<{
	name: string;
	build: (skills: readonly Skill[], options?: SkillCatalogOptions) => Promise<CatalogLike>;
}> = [
	{
		name: 'SkillCatalog (Node)',
		build: async (skills, options) => new SkillCatalog(skills, options),
	},
	{
		name: 'DirectSkillCatalog (WebCrypto)',
		build: async (skills, options) =>
			(await createDirectSkillCatalog(skills, options)) as unknown as CatalogLike,
	},
];

describe('skillMimeType', () => {
	it.each([
		['SKILL.md', 'text/markdown'],
		['a/B.MD', 'text/markdown'],
		['a.txt', 'text/plain'],
		['a.json', 'application/json'],
		['a.yaml', 'application/yaml'],
		['a.YML', 'application/yaml'],
		['a.toml', 'application/toml'],
		['a.csv', 'text/csv'],
		['a.html', 'text/html'],
		['a.css', 'text/css'],
		['a.js', 'text/javascript'],
		['a.mjs', 'text/javascript'],
		['a.ts', 'text/x-typescript'],
		['a.py', 'text/x-python'],
		['a.sh', 'text/x-shellscript'],
		['a.svg', 'image/svg+xml'],
		['a.png', 'image/png'],
		['a.jpg', 'image/jpeg'],
		['a.JPEG', 'image/jpeg'],
		['a.gif', 'image/gif'],
		['a.pdf', 'application/pdf'],
		['a.bin', 'application/octet-stream'],
		['noext', 'application/octet-stream'],
		['dir.md/file', 'application/octet-stream'],
		['constructor', 'application/octet-stream'],
		['.md', 'text/markdown'],
	])('%s is %s', (path, expected) => {
		expect(skillMimeType(path)).toBe(expected);
	});
});

describe.each(IMPLEMENTATIONS)('$name checks', ({ build }) => {
	const one = (path: string, text: string | Uint8Array) =>
		build([{ path, files: { 'SKILL.md': text } }]);

	it('counts files and bytes against the extension limits', async () => {
		const files = Object.fromEntries(
			Array.from({ length: MAX_SKILL_FILES }, (_, index) => [`f${index}.txt`, 'x'])
		);
		await expect(
			build([{ path: 'a', files: { 'SKILL.md': skillMd('a'), ...files } }])
		).rejects.toThrow('files');
		const atLimit = Object.fromEntries(
			Array.from({ length: MAX_SKILL_FILES - 1 }, (_, i) => [`f${i}`, 'x'])
		);
		await expect(
			build([{ path: 'a', files: { 'SKILL.md': skillMd('a'), ...atLimit } }])
		).resolves.toBeDefined();
		await expect(
			build([
				{
					path: 'a',
					files: { 'SKILL.md': skillMd('a'), 'big.bin': new Uint8Array(MAX_SKILL_BYTES) },
				},
			])
		).rejects.toThrow('bytes');
	});

	it.each(['', '/a', 'a/', 'a//b', './a', 'a/./b', 'a/../b', '../a'])(
		'refuses the file path %j',
		async (bad) => {
			await expect(
				build([{ path: 'a', files: { 'SKILL.md': skillMd('a'), [bad]: 'x' } }])
			).rejects.toThrow();
		}
	);

	it('refuses file URIs outside the S2 RFC 3986 manifest boundary (#1984)', async () => {
		const withFiles = (files: Record<string, string>) =>
			build([{ path: 'a', files: { 'SKILL.md': skillMd('a'), ...files } }]);

		// Percent-encoded dot segments and empty/dot leaves before ? or #.
		for (const bad of ['%2e%2e/x.md', 'refs/%2E', 'refs/.%2e', 'x/..?y', '?y', '#frag']) {
			await expect(withFiles({ [bad]: 'x' }), bad).rejects.toThrow(
				new RegExp(`skill "a".*skill://a/${bad.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`)
			);
		}
		// Two spellings of one file after RFC 3986 §6.2.2 normalization.
		for (const pair of [
			['A.md', '%41.md'],
			['b.md', '%62.md'],
			['a b.md', 'a%20b.md'],
			['a%2fb.md', 'a%2Fb.md'],
			['refs/%2e%2e/x.md', 'x.md'],
		] as const) {
			await expect(withFiles({ [pair[0]]: '1', [pair[1]]: '2' }), pair.join(', ')).rejects.toThrow(
				'twice'
			);
		}
		await expect(withFiles({ '%53KILL.md': 'x' })).rejects.toThrow('twice');

		// Percent signs that decode to nothing unreserved, and dot segments staying inside the skill.
		for (const good of ['50%-off.md', 'refs%2fguide.md', 'refs/%2e%2e/x.md', 'a%20b.md']) {
			await expect(withFiles({ [good]: 'x' }), good).resolves.toBeDefined();
		}
	});

	it('refuses a file and a directory at one URI', async () => {
		await expect(
			build([{ path: 'a', files: { 'SKILL.md': skillMd('a'), x: '1', 'x/y': '2' } }])
		).rejects.toThrow();
	});

	it('refuses file text that is not well-formed', async () => {
		await expect(
			build([{ path: 'a', files: { 'SKILL.md': skillMd('a'), 'lone.txt': '\ud800' } }])
		).rejects.toThrow('lone.txt');
	});

	it('checks names, paths, descriptions and global name uniqueness across prefixes', async () => {
		const longName = 'a'.repeat(65);
		await expect(one(longName, skillMd(longName))).rejects.toThrow();
		const longest = 'a'.repeat(64);
		await expect(one(longest, skillMd(longest))).resolves.toBeDefined();
		for (const bad of ['-a', 'a-', 'A', 'a_b', 'a b'])
			await expect(one(bad, skillMd(bad)), bad).rejects.toThrow();
		await expect(one('Acme/a', skillMd('a'))).rejects.toThrow();
		await expect(one('a', '---\nname: a\ndescription: ""\n---\n')).rejects.toThrow('description');
		await expect(one('a', `---\nname: a\ndescription: ${'é'.repeat(1025)}\n---\n`)).rejects.toThrow(
			'description'
		);
		await expect(
			one('a', `---\nname: a\ndescription: ${'é'.repeat(1024)}\n---\n`)
		).resolves.toBeDefined();
		await expect(
			one('a', `---\nname: a\ndescription: ${'😀'.repeat(1024)}\n---\n`)
		).resolves.toBeDefined();
		await expect(one('a', '---\nname: 7\ndescription: x\n---\n')).rejects.toThrow('name');
		await expect(one('a', new Uint8Array([0xff, 0xfe]))).rejects.toThrow('UTF-8');
		await expect(
			build([
				{ path: 'a', files: { 'SKILL.md': skillMd('a') } },
				{ path: 'a', files: { 'SKILL.md': skillMd('a') } },
			])
		).rejects.toThrow('used twice');
		await expect(
			build([
				{ path: 'acme/shared', files: { 'SKILL.md': skillMd('shared') } },
				{ path: 'beta/shared', files: { 'SKILL.md': skillMd('shared') } },
			])
		).rejects.toThrow('unique in a catalog');
	});

	it('keeps frontmatter other than name and description as the author wrote it', async () => {
		const text =
			'---\nname: a\ndescription: d\nupdated: 2026-11-01\nmetadata:\n  version: "1.0"\n---\n';
		const catalog = await build([{ path: 'a', files: { 'SKILL.md': text } }]);
		expect(catalog.entries()[0]?.frontmatter).toEqual({
			name: 'a',
			description: 'd',
			updated: '2026-11-01',
			metadata: { version: '1.0' },
		});
	});
});

describe.each(IMPLEMENTATIONS)('$name orders', ({ build }) => {
	it('lists skills in catalog order and manifests SKILL.md first, then by UTF-8 bytes', async () => {
		const catalog = await build([
			{
				path: 'p/b',
				files: { 'z.md': 'z', 'A.md': 'a', 'SKILL.md': skillMd('b'), 'm/n.txt': 'n', 'é.md': 'e' },
			},
			{ path: 'a', files: { 'SKILL.md': skillMd('a') } },
		]);
		expect(catalog.entries().map((entry) => entry.uri)).toEqual([
			'skill://p/b/SKILL.md',
			'skill://a/SKILL.md',
		]);
		const manifest = ((catalog.entries()[0]?.resources ?? []) as Array<{ uri: string }>).map(
			(file) => file.uri
		);
		expect(manifest).toEqual([
			'skill://p/b/SKILL.md',
			'skill://p/b/A.md',
			'skill://p/b/m/n.txt',
			'skill://p/b/z.md',
			'skill://p/b/é.md',
		]);
		expect(catalog.resources().map((resource) => resource.uri)).toEqual([
			...manifest,
			'skill://a/SKILL.md',
		]);
		expect(catalog.size).toBe(2);
	});

	it('lists directory children in byte order of their own names', async () => {
		const catalog = await build([
			{
				path: 'b',
				files: {
					'SKILL.md': skillMd('b'),
					'references/one.md': '1',
					'references/deep/two.md': '2',
					'assets/x.bin': 'x',
					'z.txt': 'z',
				},
			},
		]);
		const names = (uri: string) => catalog.directory(uri)?.map((child) => child.uri);
		expect(names('skill://b')).toEqual([
			'skill://b/SKILL.md',
			'skill://b/assets',
			'skill://b/references',
			'skill://b/z.txt',
		]);
		expect(names('skill://b/references')).toEqual([
			'skill://b/references/deep',
			'skill://b/references/one.md',
		]);
		expect(catalog.directory('skill://b')?.[1]).toEqual({
			uri: 'skill://b/assets',
			name: 'assets',
			mimeType: 'inode/directory',
		});
		expect(names('skill://b/')).toBeUndefined();
		expect(names('skill://b/missing')).toBeUndefined();
		expect(names('skill://b/z.txt')).toBeUndefined();
		expect(names('skill://c')).toBeUndefined();
	});
});

describe('DirectSkillCatalog S2-S8 conformance (spec/vectors/mcp-resources.json)', () => {
	interface SpecFile {
		catalog: {
			skills: Array<{
				path: string;
				files: Array<{ path: string; text?: string; base64?: string }>;
			}>;
			skillsList: { skills: unknown[] };
			resourcesList: { resources: unknown[] };
			reads: Array<{ uri: string; contents: unknown[] }>;
			errors: Array<{ method: string; uri: string; code: number }>;
			skillsGet: Array<{ uri: string; skillsListIndex: number }>;
		};
		catalogFailures: Array<{
			name: string;
			skills: SpecFile['catalog']['skills'];
			entry: string;
		}>;
	}
	const spec = loadVectors<SpecFile>('mcp-resources');
	const toSkills = (skills: SpecFile['catalog']['skills']): Skill[] =>
		skills.map((skill) => ({
			path: skill.path,
			files: Object.fromEntries(
				skill.files.map((file) => [
					file.path,
					file.text !== undefined
						? file.text
						: new Uint8Array(Buffer.from(file.base64 ?? '', 'base64')),
				])
			),
		}));

	it.each(spec.catalogFailures)('refuses $name', async ({ skills, entry }) => {
		await expect(createDirectSkillCatalog(toSkills(skills))).rejects.toThrow(entry);
	});

	it('matches Node SkillCatalog and spec/vectors/mcp-resources.json byte for byte', async () => {
		const skills = toSkills(spec.catalog.skills);
		const nodeCatalog = new SkillCatalog(skills);
		const directCatalog = await createDirectSkillCatalog(skills);

		expect(directCatalog.capabilities).toEqual({
			resources: { subscribe: false, listChanged: false },
			extensions: { [SKILLS_EXTENSION_ID]: {} },
		});
		expect(directCatalog.entries()).toEqual(nodeCatalog.entries());
		expect(directCatalog.resources()).toEqual(nodeCatalog.resources());

		// skills/list & resources/list (legacy and modern cache hints)
		expect(directCatalog.handleRequest('skills/list')).toEqual({
			ok: true,
			result: { skills: spec.catalog.skillsList.skills },
		});
		expect(directCatalog.handleRequest('skills/list', {}, { modern: true, ttlMs: 12_000 })).toEqual(
			{
				ok: true,
				result: {
					skills: spec.catalog.skillsList.skills,
					resultType: 'complete',
					ttlMs: 12_000,
					cacheScope: 'public',
				},
			}
		);
		expect(directCatalog.handleRequest('resources/list')).toEqual({
			ok: true,
			result: { resources: spec.catalog.resourcesList.resources },
		});
		expect(directCatalog.handleRequest('resources/templates/list')).toEqual({
			ok: true,
			result: { resourceTemplates: [] },
		});

		// skills/get
		for (const { uri, skillsListIndex } of spec.catalog.skillsGet) {
			expect(directCatalog.handleRequest('skills/get', { uri })).toEqual({
				ok: true,
				result: { skill: spec.catalog.skillsList.skills[skillsListIndex] },
			});
		}

		// resources/read (UTF-8 text and non-UTF-8 base64 blob)
		for (const { uri, contents } of spec.catalog.reads) {
			expect(directCatalog.handleRequest('resources/read', { uri })).toEqual({
				ok: true,
				result: { contents },
			});
		}

		// S4 / R4 error cases (-32602 with data.uri)
		for (const { method, uri, code } of spec.catalog.errors) {
			const res = directCatalog.handleRequest(method, { uri });
			expect(res).toEqual({
				ok: false,
				code,
				message: 'Resource not found',
				data: { uri },
			});
		}

		// Cursor refusal (-32602), unsupported methods (-32601), invalid params (-32602)
		expect(directCatalog.handleRequest('skills/list', { cursor: 'c1' })).toMatchObject({
			ok: false,
			code: -32602,
		});
		expect(directCatalog.handleRequest('resources/list', { cursor: 'c1' })).toMatchObject({
			ok: false,
			code: -32602,
		});
		expect(directCatalog.handleRequest('resources/templates/list', { cursor: 'c1' })).toMatchObject(
			{
				ok: false,
				code: -32602,
			}
		);
		expect(
			directCatalog.handleRequest('resources/subscribe', { uri: 'skill://a/SKILL.md' })
		).toMatchObject({
			ok: false,
			code: -32601,
		});
		expect(
			directCatalog.handleRequest('resources/directory/read', { uri: 'skill://hello-greeting' })
		).toMatchObject({
			ok: false,
			code: -32601,
		});
		expect(directCatalog.handleRequest('skills/get', { uri: 42 })).toMatchObject({
			ok: false,
			code: -32602,
		});
		expect(directCatalog.handleRequest('skills/list', 'not-an-object')).toMatchObject({
			ok: false,
			code: -32602,
		});
		expect(directCatalog.handleRequest('unknown/method')).toMatchObject({
			ok: false,
			code: -32601,
		});
	});

	it('supports directoryRead: true, base64 padding lengths, and isolates bytes against mutation', async () => {
		const raw0 = new Uint8Array([]);
		const raw1 = new Uint8Array([0xff]);
		const raw2 = new Uint8Array([0xff, 0xfe]);
		const raw3 = new Uint8Array([0xff, 0xfe, 0xfd]);
		const raw4 = new Uint8Array([0xff, 0xfe, 0xfd, 0x00]);
		const catalog = await createDirectSkillCatalog(
			[
				{
					path: 'bin-test',
					files: {
						'SKILL.md': skillMd('bin-test'),
						'data/b0.bin': raw0,
						'data/b1.bin': raw1,
						'data/b2.bin': raw2,
						'data/b3.bin': raw3,
						'data/b4.bin': raw4,
					},
				},
			],
			{ directoryRead: true }
		);
		expect(catalog.capabilities.extensions[SKILLS_EXTENSION_ID]).toEqual({ directoryRead: true });

		// Mutating caller-supplied buffers after construction must not affect stored bytes or digests.
		raw1[0] = 0x00;
		raw4[0] = 0x00;
		expect(catalog.read('skill://bin-test/data/b0.bin')).toEqual({
			uri: 'skill://bin-test/data/b0.bin',
			mimeType: 'application/octet-stream',
			text: '',
		});
		expect(catalog.read('skill://bin-test/data/b1.bin')).toEqual({
			uri: 'skill://bin-test/data/b1.bin',
			mimeType: 'application/octet-stream',
			blob: Buffer.from([0xff]).toString('base64'),
		});
		expect(catalog.read('skill://bin-test/data/b2.bin')).toEqual({
			uri: 'skill://bin-test/data/b2.bin',
			mimeType: 'application/octet-stream',
			blob: Buffer.from([0xff, 0xfe]).toString('base64'),
		});
		expect(catalog.read('skill://bin-test/data/b3.bin')).toEqual({
			uri: 'skill://bin-test/data/b3.bin',
			mimeType: 'application/octet-stream',
			blob: Buffer.from([0xff, 0xfe, 0xfd]).toString('base64'),
		});
		expect(catalog.read('skill://bin-test/data/b4.bin')).toEqual({
			uri: 'skill://bin-test/data/b4.bin',
			mimeType: 'application/octet-stream',
			blob: Buffer.from([0xff, 0xfe, 0xfd, 0x00]).toString('base64'),
		});

		// Multi-chunk base64 fallback matches RFC 4648 when native Uint8Array.toBase64 is absent.
		const large = new Uint8Array(25_001);
		for (let i = 0; i < large.length; i += 1) large[i] = (i * 31 + 17) & 0xff;
		expect(bytesToBase64(large)).toBe(Buffer.from(large).toString('base64'));
		const withoutNative = Object.defineProperty(new Uint8Array(large), 'toBase64', {
			value: undefined,
		});
		expect(bytesToBase64(withoutNative)).toBe(Buffer.from(large).toString('base64'));

		// Mutating returned objects/buffers must not corrupt the catalog.
		const entries = catalog.entries();
		const firstEntry = entries[0];
		if (!firstEntry) throw new Error('expected first skill entry');
		firstEntry.frontmatter.name = 'tampered';
		expect(catalog.entries()[0]?.frontmatter.name).toBe('bin-test');
		const file = catalog.file('skill://bin-test/data/b1.bin');
		if (!file) throw new Error('expected binary skill file');
		file.bytes[0] = 0x42;
		expect(catalog.file('skill://bin-test/data/b1.bin')?.bytes[0]).toBe(0xff);

		// Directory reads work via handleRequest and include dev.afd/digest on file children.
		const dirRes = catalog.handleRequest(
			'resources/directory/read',
			{ uri: 'skill://bin-test/data' },
			{ modern: true }
		);
		expect(dirRes.ok).toBe(true);
		if (dirRes.ok) {
			expect(dirRes.result.resultType).toBe('complete');
			expect(dirRes.result.cacheScope).toBe('public');
			expect(dirRes.result.ttlMs).toBe(300_000);
			const children = dirRes.result.resources as Array<{
				uri: string;
				_meta?: Record<string, unknown>;
			}>;
			expect(children.map((c) => c.uri)).toEqual([
				'skill://bin-test/data/b0.bin',
				'skill://bin-test/data/b1.bin',
				'skill://bin-test/data/b2.bin',
				'skill://bin-test/data/b3.bin',
				'skill://bin-test/data/b4.bin',
			]);
			expect(children[0]?._meta?.[DIGEST_META_KEY]).toMatch(/^sha256:[0-9a-f]{64}$/);
		}
		expect(
			catalog.handleRequest('resources/directory/read', { uri: 'skill://bin-test/missing' })
		).toEqual({
			ok: false,
			code: -32602,
			message: 'Resource not found',
			data: { uri: 'skill://bin-test/missing' },
		});
	});

	it('includes resultType: "complete" on every modern handleRequest success', async () => {
		const catalog = await createDirectSkillCatalog(
			[
				{
					path: 'modern-check',
					files: { 'SKILL.md': skillMd('modern-check'), 'refs/a.txt': 'ok' },
				},
			],
			{ directoryRead: true }
		);
		const methods: ReadonlyArray<[string, Record<string, unknown>]> = [
			['skills/list', {}],
			['skills/get', { uri: 'skill://modern-check/SKILL.md' }],
			['resources/list', {}],
			['resources/templates/list', {}],
			['resources/read', { uri: 'skill://modern-check/refs/a.txt' }],
			['resources/directory/read', { uri: 'skill://modern-check' }],
		];
		for (const [method, params] of methods) {
			const res = catalog.handleRequest(method, params, { modern: true, ttlMs: 5_000 });
			expect(res.ok, method).toBe(true);
			if (res.ok) {
				expect(res.result.resultType, method).toBe('complete');
				expect(res.result.ttlMs, method).toBe(5_000);
				expect(res.result.cacheScope, method).toBe('public');
			}
		}
	});
});

describe('skillFromDirectory', () => {
	const roots: string[] = [];
	afterEach(() => {
		for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	});

	it('reads a directory, follows links inside it and refuses links that leave it', async () => {
		const temp = mkdtempSync(join(tmpdir(), 'afd-skill-'));
		roots.push(temp);
		const skill = join(temp, 'hello');
		mkdirSync(join(skill, 'references'), { recursive: true });
		writeFileSync(join(skill, 'SKILL.md'), skillMd('hello'));
		writeFileSync(join(skill, 'references/STYLE.md'), '# Style\n');
		writeFileSync(join(temp, 'outside.md'), 'secret');

		const loaded = await skillFromDirectory('hello', skill);
		const catalog = new SkillCatalog([loaded]);
		expect(catalog.resources()).toHaveLength(2);
		expect(
			Buffer.from(catalog.file('skill://hello/references/STYLE.md')?.bytes ?? []).toString()
		).toBe('# Style\n');

		symlinkSync('SKILL.md', join(skill, 'alias.md'));
		expect(Object.keys((await skillFromDirectory('hello', skill)).files)).toHaveLength(3);

		symlinkSync(join(temp, 'outside.md'), join(skill, 'leak.md'));
		await expect(skillFromDirectory('hello', skill)).rejects.toThrow(/leak\.md.*leaves/);
		rmSync(join(skill, 'leak.md'));

		symlinkSync(temp, join(skill, 'up'));
		await expect(skillFromDirectory('hello', skill)).rejects.toThrow();
		await expect(skillFromDirectory('hello', join(temp, 'missing'))).rejects.toThrow('hello');
	});
});
