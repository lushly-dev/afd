import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ManifestV5 } from '@lushly-dev/loam-manifest';
import { describe, expect, it } from 'vitest';
import {
	createInboundDispatcher,
	type InboundSkillAppV1,
	type InboundSkillWarningV1,
	type InboundSourceV1,
} from './index.js';
import { USE_LOAM_SKILL_MD, USE_LOAM_SKILL_NAME } from './use-loam.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const USE_LOAM_PATH = resolve(HERE, './use-loam/SKILL.md');

const DUMMY_SOURCE: InboundSourceV1 = {
	agent: {
		call: async <T = unknown>() => ({ success: true, data: {} as T }),
	},
	commands: () => ({ shell: [], apps: [], mounted: [] }),
};

const VALID_SKILL_MD = (name: string, body = '# Guide\n') =>
	`---\nname: ${name}\ndescription: Guide for ${name}.\n---\n\n${body}`;

function makeManifest(pluginId: string, skills: Array<{ name: string; path: string }>): ManifestV5 {
	return {
		manifest_version: 5,
		plugin: { id: pluginId, name: pluginId, version: '0.1.0', kind: 'native' },
		entry: { module: './dist/index.js' },
		commands: [{ name: `${pluginId}-ping`, description: 'Ping', input_schema: { type: 'object' } }],
		skills,
	} as unknown as ManifestV5;
}

describe('P8-S3: use-loam shell skill & desktop loam-inbound skill emission', () => {
	it('P8-S3: pins USE_LOAM_SKILL_MD byte-for-byte to inbound/use-loam/SKILL.md and teaches Loam concepts with project id (not slug) and without afd-help', () => {
		const onDisk = readFileSync(USE_LOAM_PATH, 'utf8');
		expect(USE_LOAM_SKILL_MD).toBe(onDisk);
		expect(USE_LOAM_SKILL_NAME).toBe('use-loam');
		expect(onDisk).toContain('tools/list');
		expect(onDisk).toContain('afd-detail');
		expect(onDisk).toContain('dev.loam/scope');
		expect(onDisk).toContain('<project-id>');
		expect(onDisk).not.toContain('<project-slug>');
		expect(onDisk).toContain('CONFIRMATION_PENDING');
		expect(onDisk).toContain('confirmation-get');
		expect(onDisk).toContain('confirmation-withdraw');
		expect(onDisk).toContain('dev.loam/labels');
		expect(onDisk).not.toContain('afd-help');
	});

	it('P8-S3: serves use-loam and deployed app skills via skills/* and resources/* with dev.afd/digest while keeping server/discover at -32601', async () => {
		const files = new Map<string, string>([
			[
				'http://loam.local/apps/hello/skills-index.json',
				JSON.stringify({
					version: 1,
					skills: [
						{
							name: 'hello-guide',
							path: 'skills/hello-guide',
							files: ['SKILL.md', 'references/usage.md'],
						},
					],
				}),
			],
			[
				'http://loam.local/apps/hello/skills/hello-guide/SKILL.md',
				VALID_SKILL_MD('hello-guide', '# Hello Guide\n'),
			],
			['http://loam.local/apps/hello/skills/hello-guide/references/usage.md', '# Usage details\n'],
		]);
		const observedMaxBytes: number[] = [];
		const app: InboundSkillAppV1 = {
			instance: 'hello',
			source: 'host',
			packageUrl: 'http://loam.local/apps/hello/',
			manifest: makeManifest('hello', [{ name: 'hello-guide', path: 'skills/hello-guide' }]),
		};
		const artifact: InboundSkillAppV1 = {
			instance: 'art',
			source: 'artifact',
			packageUrl: 'http://loam.local/apps/art/',
			manifest: makeManifest('art', [{ name: 'art-guide', path: 'skills/art-guide' }]),
		};

		const dispatcher = createInboundDispatcher(DUMMY_SOURCE, {
			skills: {
				enabled: true,
				apps: () => [app, artifact],
				fetchText: async (url, options) => {
					if (options?.maxBytes !== undefined) observedMaxBytes.push(options.maxBytes);
					const text = files.get(url);
					if (text === undefined) throw new Error(`HTTP 404 for ${url}`);
					return text;
				},
			},
		});

		const init = (await dispatcher.handle({ jsonrpc: '2.0', id: 1, method: 'initialize' })) as {
			result: { capabilities: Record<string, unknown> };
		};
		expect(init.result.capabilities).toEqual({
			tools: {},
			resources: {},
			experimental: { 'io.modelcontextprotocol/skills': {} },
		});

		// server/discover stays -32601 on desktop inbound.
		expect(
			await dispatcher.handle({ jsonrpc: '2.0', id: 2, method: 'server/discover' })
		).toMatchObject({ error: { code: -32601 } });

		// skills/list returns use-loam and hello/hello-guide, never art/art-guide.
		const list = (await dispatcher.handle({ jsonrpc: '2.0', id: 3, method: 'skills/list' })) as {
			result: { skills: Array<{ name: string; uri: string }> };
		};
		expect(list.result.skills.map((s) => s.uri)).toEqual([
			'skill://use-loam/SKILL.md',
			'skill://hello/hello-guide/SKILL.md',
		]);
		expect(observedMaxBytes.every((n) => n === 65_536)).toBe(true);

		// skills/get and resources/read return skill metadata and content + dev.afd/digest.
		const got = (await dispatcher.handle({
			jsonrpc: '2.0',
			id: 4,
			method: 'skills/get',
			params: { uri: 'skill://hello/hello-guide/SKILL.md' },
		})) as {
			result: {
				skill: { uri: string; frontmatter: { name: string; description: string } };
			};
		};
		expect(got.result.skill).toMatchObject({
			uri: 'skill://hello/hello-guide/SKILL.md',
			frontmatter: {
				name: 'hello-guide',
				description: 'Guide for hello-guide.',
			},
		});

		const resources = (await dispatcher.handle({
			jsonrpc: '2.0',
			id: 5,
			method: 'resources/list',
		})) as {
			result: {
				resources: Array<{ uri: string; _meta?: { 'dev.afd/digest'?: string } }>;
			};
		};
		const usageResource = resources.result.resources.find(
			(r) => r.uri === 'skill://hello/hello-guide/references/usage.md'
		);
		expect(usageResource?._meta?.['dev.afd/digest']).toMatch(/^sha256:[0-9a-f]{64}$/);

		const readSkill = (await dispatcher.handle({
			jsonrpc: '2.0',
			id: 6,
			method: 'resources/read',
			params: { uri: 'skill://hello/hello-guide/SKILL.md' },
		})) as {
			result: {
				contents: Array<{ text?: string }>;
			};
		};
		expect(readSkill.result.contents[0]?.text).toContain('# Hello Guide');

		const read = (await dispatcher.handle({
			jsonrpc: '2.0',
			id: 7,
			method: 'resources/read',
			params: { uri: 'skill://hello/hello-guide/references/usage.md' },
		})) as {
			result: {
				contents: Array<{ text?: string }>;
			};
		};
		expect(read.result.contents[0]?.text).toBe('# Usage details\n');
	});

	it('P8-S3: disables skill emission and capability advertising when skills.enabled is false', async () => {
		const dispatcher = createInboundDispatcher(DUMMY_SOURCE, {
			skills: { enabled: false },
		});
		const init = (await dispatcher.handle({ jsonrpc: '2.0', id: 1, method: 'initialize' })) as {
			result: { capabilities: Record<string, unknown> };
		};
		expect(init.result.capabilities).toEqual({ tools: {} });
		for (const method of ['skills/list', 'skills/get', 'resources/list', 'resources/read']) {
			expect(await dispatcher.handle({ jsonrpc: '2.0', id: 2, method })).toMatchObject({
				error: { code: -32601 },
			});
		}
	});

	it('P8-S3: refuses tampered skills-index.json with SKILL_INDEX_INVALID, treats legacy 404 as zero skills, and deduplicates or drops conflicts fail-closed', async () => {
		const warnings: InboundSkillWarningV1[] = [];
		const files = new Map<string, string>([
			// Tampered index with ../ traversal.
			[
				'http://loam.local/apps/tampered/skills-index.json',
				JSON.stringify({
					version: 1,
					skills: [
						{ name: 't-guide', path: 'skills/t-guide', files: ['SKILL.md', '../secret.txt'] },
					],
				}),
			],
			// Two instances with identical skill bytes -> deduplicated to one entry.
			[
				'http://loam.local/apps/same-a/skills-index.json',
				JSON.stringify({
					version: 1,
					skills: [{ name: 'same-guide', path: 'skills/same-guide', files: ['SKILL.md'] }],
				}),
			],
			[
				'http://loam.local/apps/same-a/skills/same-guide/SKILL.md',
				VALID_SKILL_MD('same-guide', 'same\n'),
			],
			[
				'http://loam.local/apps/same-b/skills-index.json',
				JSON.stringify({
					version: 1,
					skills: [{ name: 'same-guide', path: 'skills/same-guide', files: ['SKILL.md'] }],
				}),
			],
			[
				'http://loam.local/apps/same-b/skills/same-guide/SKILL.md',
				VALID_SKILL_MD('same-guide', 'same\n'),
			],
			// Two instances with conflicting skill bytes -> dropped fail-closed.
			[
				'http://loam.local/apps/diff-a/skills-index.json',
				JSON.stringify({
					version: 1,
					skills: [{ name: 'diff-guide', path: 'skills/diff-guide', files: ['SKILL.md'] }],
				}),
			],
			[
				'http://loam.local/apps/diff-a/skills/diff-guide/SKILL.md',
				VALID_SKILL_MD('diff-guide', 'v1\n'),
			],
			[
				'http://loam.local/apps/diff-b/skills-index.json',
				JSON.stringify({
					version: 1,
					skills: [{ name: 'diff-guide', path: 'skills/diff-guide', files: ['SKILL.md'] }],
				}),
			],
			[
				'http://loam.local/apps/diff-b/skills/diff-guide/SKILL.md',
				VALID_SKILL_MD('diff-guide', 'v2\n'),
			],
		]);

		const apps: InboundSkillAppV1[] = [
			{
				instance: 'legacy',
				source: 'host',
				packageUrl: 'http://loam.local/apps/legacy/',
				manifest: makeManifest('legacy', [{ name: 'legacy-guide', path: 'skills/legacy-guide' }]),
			},
			{
				instance: 'tampered',
				source: 'host',
				packageUrl: 'http://loam.local/apps/tampered/',
				manifest: makeManifest('tampered', [{ name: 't-guide', path: 'skills/t-guide' }]),
			},
			{
				instance: 'same-a',
				source: 'host',
				packageUrl: 'http://loam.local/apps/same-a/',
				manifest: makeManifest('same', [{ name: 'same-guide', path: 'skills/same-guide' }]),
			},
			{
				instance: 'same-b',
				source: 'host',
				packageUrl: 'http://loam.local/apps/same-b/',
				manifest: makeManifest('same', [{ name: 'same-guide', path: 'skills/same-guide' }]),
			},
			{
				instance: 'diff-a',
				source: 'host',
				packageUrl: 'http://loam.local/apps/diff-a/',
				manifest: makeManifest('diff', [{ name: 'diff-guide', path: 'skills/diff-guide' }]),
			},
			{
				instance: 'diff-b',
				source: 'host',
				packageUrl: 'http://loam.local/apps/diff-b/',
				manifest: makeManifest('diff', [{ name: 'diff-guide', path: 'skills/diff-guide' }]),
			},
		];

		const dispatcher = createInboundDispatcher(DUMMY_SOURCE, {
			skills: {
				enabled: true,
				apps: () => apps,
				warn: (w) => warnings.push(w),
				fetchText: async (url) => {
					const text = files.get(url);
					if (text === undefined) throw new Error(`HTTP 404 for ${url}`);
					return text;
				},
			},
		});

		const list = (await dispatcher.handle({ jsonrpc: '2.0', id: 1, method: 'skills/list' })) as {
			result: { skills: Array<{ uri: string }> };
		};
		expect(list.result.skills.map((s) => s.uri)).toEqual([
			'skill://use-loam/SKILL.md',
			'skill://same/same-guide/SKILL.md',
		]);
		expect(
			warnings.some((w) => w.code === 'SKILL_INDEX_INVALID' && w.instance === 'tampered')
		).toBe(true);
		expect(warnings.some((w) => w.code === 'DEPLOYMENT_SKILL_CONFLICT')).toBe(true);
		// Legacy 404 emits zero warnings.
		expect(warnings.some((w) => w.instance === 'legacy')).toBe(false);
	});

	it('P8-S3: enforces deterministic 256 KiB catalog cap while keeping use-loam', async () => {
		const warnings: InboundSkillWarningV1[] = [];
		const bigBody = 'x'.repeat(60_000);
		const files = new Map<string, string>();
		const apps: InboundSkillAppV1[] = [];
		for (const id of ['z-app', 'a-app', 'b-app', 'c-app', 'd-app']) {
			const name = `${id}-guide`;
			files.set(
				`http://loam.local/apps/${id}/skills-index.json`,
				JSON.stringify({
					version: 1,
					skills: [{ name, path: `skills/${name}`, files: ['SKILL.md'] }],
				})
			);
			files.set(
				`http://loam.local/apps/${id}/skills/${name}/SKILL.md`,
				VALID_SKILL_MD(name, bigBody)
			);
			apps.push({
				instance: id,
				source: 'host',
				packageUrl: `http://loam.local/apps/${id}/`,
				manifest: makeManifest(id, [{ name, path: `skills/${name}` }]),
			});
		}
		const dispatcher = createInboundDispatcher(DUMMY_SOURCE, {
			skills: {
				enabled: true,
				apps: () => apps,
				warn: (w) => warnings.push(w),
				fetchText: async (url) => {
					const text = files.get(url);
					if (text === undefined) throw new Error(`HTTP 404 for ${url}`);
					return text;
				},
			},
		});
		const list = (await dispatcher.handle({ jsonrpc: '2.0', id: 1, method: 'skills/list' })) as {
			result: { skills: Array<{ uri: string }> };
		};
		// Sorted UTF-8 order: a-app, b-app, c-app, d-app fit (~240 KiB + use-loam < 256 KiB); z-app drops deterministically.
		expect(list.result.skills.map((s) => s.uri)).toEqual([
			'skill://use-loam/SKILL.md',
			'skill://a-app/a-app-guide/SKILL.md',
			'skill://b-app/b-app-guide/SKILL.md',
			'skill://c-app/c-app-guide/SKILL.md',
			'skill://d-app/d-app-guide/SKILL.md',
		]);
		expect(warnings.some((w) => w.code === 'SKILL_LIMIT_EXCEEDED' && w.instance === 'z-app')).toBe(
			true
		);
	});

	it('P8-S3: drops every skill from an app when any indexed entry fails fetch or size limits', async () => {
		const warnings: InboundSkillWarningV1[] = [];
		const files = new Map<string, string>([
			[
				'http://loam.local/apps/partial/skills-index.json',
				JSON.stringify({
					version: 1,
					skills: [
						{ name: 'first-ok', path: 'skills/first-ok', files: ['SKILL.md'] },
						{ name: 'second-bad', path: 'skills/second-bad', files: ['SKILL.md'] },
					],
				}),
			],
			[
				'http://loam.local/apps/partial/skills/first-ok/SKILL.md',
				VALID_SKILL_MD('first-ok', '# Valid sibling\n'),
			],
			// second-bad/SKILL.md intentionally missing -> fetch throws HTTP 404.
		]);
		const app: InboundSkillAppV1 = {
			instance: 'partial',
			source: 'host',
			packageUrl: 'http://loam.local/apps/partial/',
			manifest: makeManifest('partial', [
				{ name: 'first-ok', path: 'skills/first-ok' },
				{ name: 'second-bad', path: 'skills/second-bad' },
			]),
		};
		const dispatcher = createInboundDispatcher(DUMMY_SOURCE, {
			skills: {
				enabled: true,
				apps: () => [app],
				warn: (w) => warnings.push(w),
				fetchText: async (url) => {
					const text = files.get(url);
					if (text === undefined) throw new Error(`HTTP 404 for ${url}`);
					return text;
				},
			},
		});
		const list = (await dispatcher.handle({ jsonrpc: '2.0', id: 1, method: 'skills/list' })) as {
			result: { skills: Array<{ uri: string }> };
		};
		// Zero skills from `partial`: first-ok must NOT leak when second-bad fails.
		expect(list.result.skills.map((s) => s.uri)).toEqual(['skill://use-loam/SKILL.md']);
		expect(warnings.some((w) => w.code === 'SKILL_INDEX_INVALID' && w.instance === 'partial')).toBe(
			true
		);
	});

	it('P8-S3: percent-encodes filesystem segments in desktop fetch URLs while preserving literal filenames in catalog', async () => {
		const requestedUrls: string[] = [];
		const files = new Map<string, string>([
			[
				'http://loam.local/apps/enc/skills-index.json',
				JSON.stringify({
					version: 1,
					skills: [
						{
							name: 'enc-guide',
							path: 'skills/enc-guide',
							files: ['SKILL.md', 'references/100%20guide.md'],
						},
					],
				}),
			],
			[
				'http://loam.local/apps/enc/skills/enc-guide/SKILL.md',
				VALID_SKILL_MD('enc-guide', '# Encoded\n'),
			],
			[
				// Encoded segment `%2520` so `site.rs` percent-decodes back to literal `100%20guide.md`.
				'http://loam.local/apps/enc/skills/enc-guide/references/100%2520guide.md',
				'# Literal Percent File\n',
			],
		]);
		const app: InboundSkillAppV1 = {
			instance: 'enc',
			source: 'host',
			packageUrl: 'http://loam.local/apps/enc/',
			manifest: makeManifest('enc', [{ name: 'enc-guide', path: 'skills/enc-guide' }]),
		};
		const dispatcher = createInboundDispatcher(DUMMY_SOURCE, {
			skills: {
				enabled: true,
				apps: () => [app],
				fetchText: async (url) => {
					requestedUrls.push(url);
					const text = files.get(url);
					if (text === undefined) throw new Error(`HTTP 404 for ${url}`);
					return text;
				},
			},
		});
		const resources = (await dispatcher.handle({
			jsonrpc: '2.0',
			id: 1,
			method: 'resources/list',
		})) as { result: { resources: Array<{ uri: string }> } };
		expect(requestedUrls).toContain(
			'http://loam.local/apps/enc/skills/enc-guide/references/100%2520guide.md'
		);
		expect(resources.result.resources.map((r) => r.uri)).toContain(
			'skill://enc/enc-guide/references/100%20guide.md'
		);
		const read = (await dispatcher.handle({
			jsonrpc: '2.0',
			id: 2,
			method: 'resources/read',
			params: { uri: 'skill://enc/enc-guide/references/100%20guide.md' },
		})) as { result: { contents: Array<{ text?: string }> } };
		expect(read.result.contents[0]?.text).toBe('# Literal Percent File\n');
	});

	it('P8-S3: loads skills for mounted apps via baseUrl manifest fallback when appPort is unavailable', async () => {
		const files = new Map<string, string>([
			[
				'http://loam.local/apps/umbel/app-manifest.json',
				JSON.stringify({
					manifest_version: 5,
					protocol: 1,
					afd_contract: '1.0',
					plugin: {
						id: 'umbel',
						title: 'Umbel',
						version: '0.1.0',
						description: 'Umbel mounted app.',
						kind: 'mounted',
						domains: ['umbel'],
					},
					mount: { prefix: 'umbel', transport: 'http' },
					skills: [{ name: 'umbel-guide', path: 'skills/umbel-guide' }],
				}),
			],
			[
				'http://loam.local/apps/umbel/skills-index.json',
				JSON.stringify({
					version: 1,
					skills: [{ name: 'umbel-guide', path: 'skills/umbel-guide', files: ['SKILL.md'] }],
				}),
			],
			[
				'http://loam.local/apps/umbel/skills/umbel-guide/SKILL.md',
				VALID_SKILL_MD('umbel-guide', '# Umbel Mounted Guide\n'),
			],
		]);
		const dispatcher = createInboundDispatcher(DUMMY_SOURCE, {
			skills: {
				enabled: true,
				deployment: {
					deployment_version: 4,
					generation: 'g1',
					workspace: { id: 'personal', name: 'Personal' },
					sandbox_origin: null,
					host: { kind: 'desktop' },
					apps: [{ instance: 'umbel', app: 'umbel', package: 'apps/umbel/' }],
				} as never,
				baseUrl: 'http://loam.local/',
				ports: {
					fetchText: async (url: string) => {
						const text = files.get(url);
						if (text === undefined) throw new Error(`HTTP 404 for ${url}`);
						return text;
					},
				} as never,
				appPort: () => {
					throw new Error('APP_NOT_READY');
				},
			},
		});
		const list = (await dispatcher.handle({ jsonrpc: '2.0', id: 1, method: 'skills/list' })) as {
			result: { skills: Array<{ uri: string }> };
		};
		expect(list.result.skills.map((s) => s.uri)).toEqual([
			'skill://use-loam/SKILL.md',
			'skill://umbel/umbel-guide/SKILL.md',
		]);
	});

	it('P8-S3: rejects undeclared skill, reserved name and oversized > 64 KiB file in tampered skills-index.json', async () => {
		const warnings: InboundSkillWarningV1[] = [];
		const files = new Map<string, string>([
			[
				'http://loam.local/apps/undeclared/skills-index.json',
				JSON.stringify({
					version: 1,
					skills: [{ name: 'sneaky-guide', path: 'skills/sneaky-guide', files: ['SKILL.md'] }],
				}),
			],
			[
				'http://loam.local/apps/reserved/skills-index.json',
				JSON.stringify({
					version: 1,
					skills: [{ name: 'loam-admin', path: 'skills/loam-admin', files: ['SKILL.md'] }],
				}),
			],
			[
				'http://loam.local/apps/oversized/skills-index.json',
				JSON.stringify({
					version: 1,
					skills: [{ name: 'big-guide', path: 'skills/big-guide', files: ['SKILL.md'] }],
				}),
			],
			[
				'http://loam.local/apps/oversized/skills/big-guide/SKILL.md',
				VALID_SKILL_MD('big-guide', 'x'.repeat(70_000)),
			],
		]);
		const apps: InboundSkillAppV1[] = [
			{
				instance: 'undeclared',
				source: 'host',
				packageUrl: 'http://loam.local/apps/undeclared/',
				manifest: makeManifest('undeclared', [
					{ name: 'declared-guide', path: 'skills/declared-guide' },
				]),
			},
			{
				instance: 'reserved',
				source: 'host',
				packageUrl: 'http://loam.local/apps/reserved/',
				manifest: makeManifest('reserved', [
					{ name: 'reserved-guide', path: 'skills/reserved-guide' },
				]),
			},
			{
				instance: 'oversized',
				source: 'host',
				packageUrl: 'http://loam.local/apps/oversized/',
				manifest: makeManifest('oversized', [{ name: 'big-guide', path: 'skills/big-guide' }]),
			},
		];
		const dispatcher = createInboundDispatcher(DUMMY_SOURCE, {
			skills: {
				enabled: true,
				apps: () => apps,
				warn: (w) => warnings.push(w),
				fetchText: async (url) => {
					const text = files.get(url);
					if (text === undefined) throw new Error(`HTTP 404 for ${url}`);
					return text;
				},
			},
		});
		const list = (await dispatcher.handle({ jsonrpc: '2.0', id: 1, method: 'skills/list' })) as {
			result: { skills: Array<{ uri: string }> };
		};
		expect(list.result.skills.map((s) => s.uri)).toEqual(['skill://use-loam/SKILL.md']);
		expect(
			warnings.some((w) => w.code === 'SKILL_INDEX_INVALID' && w.instance === 'undeclared')
		).toBe(true);
		expect(
			warnings.some((w) => w.code === 'SKILL_INDEX_INVALID' && w.instance === 'reserved')
		).toBe(true);
		expect(
			warnings.some((w) => w.code === 'SKILL_LIMIT_EXCEEDED' && w.instance === 'oversized')
		).toBe(true);
	});

	it('P8-S3: does not misclassify an HTTP 500 error for instance id 404 as a legacy 404', async () => {
		const warnings: InboundSkillWarningV1[] = [];
		const app: InboundSkillAppV1 = {
			instance: '404',
			source: 'host',
			packageUrl: 'http://loam.local/apps/404/',
			manifest: makeManifest('404', [{ name: 'guide', path: 'skills/guide' }]),
		};
		const dispatcher = createInboundDispatcher(DUMMY_SOURCE, {
			skills: {
				enabled: true,
				apps: () => [app],
				warn: (w) => warnings.push(w),
				fetchText: async (url) => {
					throw new Error(`${url} answered 500`);
				},
			},
		});
		const list = (await dispatcher.handle({ jsonrpc: '2.0', id: 1, method: 'skills/list' })) as {
			result: { skills: Array<{ uri: string }> };
		};
		expect(list.result.skills.map((s) => s.uri)).toEqual(['skill://use-loam/SKILL.md']);
		expect(warnings.some((w) => w.code === 'SKILL_INDEX_INVALID' && w.instance === '404')).toBe(
			true
		);
	});

	it('P8-S3: does not admit a runtime-refused native app via baseUrl fallback when appPort throws', async () => {
		const files = new Map<string, string>([
			[
				'http://loam.local/apps/refused-native/app-manifest.json',
				JSON.stringify({
					manifest_version: 5,
					protocol: 1,
					afd_contract: '1.0',
					plugin: {
						id: 'refused-native',
						title: 'Refused Native',
						version: '0.1.0',
						description: 'Refused native app.',
						kind: 'native',
						domains: ['refused-native'],
					},
					native: { entry: 'dist/index.js' },
					skills: [{ name: 'refused-native-guide', path: 'skills/refused-native-guide' }],
				}),
			],
			[
				'http://loam.local/apps/refused-native/skills-index.json',
				JSON.stringify({
					version: 1,
					skills: [
						{
							name: 'refused-native-guide',
							path: 'skills/refused-native-guide',
							files: ['SKILL.md'],
						},
					],
				}),
			],
			[
				'http://loam.local/apps/refused-native/skills/refused-native-guide/SKILL.md',
				VALID_SKILL_MD('refused-native-guide', '# Should Not Emit\n'),
			],
		]);
		const dispatcher = createInboundDispatcher(DUMMY_SOURCE, {
			skills: {
				enabled: true,
				deployment: {
					deployment_version: 4,
					generation: 'g1',
					workspace: { id: 'personal', name: 'Personal' },
					sandbox_origin: null,
					host: { kind: 'desktop' },
					apps: [
						{
							instance: 'refused-native',
							app: 'refused-native',
							package: 'apps/refused-native/',
							boot: { kind: 'native', refusal: null },
						},
					],
				} as never,
				baseUrl: 'http://loam.local/',
				ports: {
					fetchText: async (url: string) => {
						const text = files.get(url);
						if (text === undefined) throw new Error(`HTTP 404 for ${url}`);
						return text;
					},
				} as never,
				appPort: () => {
					throw new Error('APP_NOT_READY');
				},
			},
		});
		const list = (await dispatcher.handle({ jsonrpc: '2.0', id: 1, method: 'skills/list' })) as {
			result: { skills: Array<{ uri: string }> };
		};
		expect(list.result.skills.map((s) => s.uri)).toEqual(['skill://use-loam/SKILL.md']);
	});
});
