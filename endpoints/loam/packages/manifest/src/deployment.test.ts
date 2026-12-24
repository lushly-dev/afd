import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readDeployment } from './read-deployment.js';
import { readProjection } from './read-projection.js';

// The specification's example (3.1), read as JSON, with a server path for the home directory.
const FILE = {
	deployment_version: 1,
	sandbox: { origin: 'https://sandbox.example.com' },
	apps: {
		hello: {
			app: 'hello',
			package: '../apps/hello/dist/package',
			order: 10,
			config: { default_name: 'friend' },
		},
		work: {
			app: 'umbel',
			package: './apps/umbel',
			title: 'Work knowledge',
			prefix: 'work',
			audience: 'team',
			transport: 'http',
			url: 'http://127.0.0.1:7410/mcp',
			bearer_file: '/srv/work-umbel/state/keys/http.token',
			projects: ['atlas', 'borealis'],
			space: { atlas: 'atlas', borealis: 'default' },
			expose: { agent: true, palette: true },
			commands: {
				'work-event-ack': { expose: { palette: true }, effects: ['plugin-state'] },
			},
		},
		home: {
			app: 'umbel',
			package: './apps/umbel',
			prefix: 'home',
			audience: 'person',
			transport: 'stdio',
			command: ['umbel', '--workspace', '/srv/notes-umbel', 'serve', '--stdio'],
		},
	},
};

// The phase 1 specification's example (3.2), as version 2 writes it (phase 2 specification, 2.2).
const PROJECTION = {
	deployment_version: 2,
	generation: `sha256-${'3b7e9f'.padEnd(64, '0')}`,
	workspace: { id: 'acme', name: 'Acme' },
	sandbox_origin: 'https://sandbox.example.com',
	apps: [
		{
			instance: 'hello',
			app: 'hello',
			package: 'apps/hello/',
			order: 10,
			config: { default_name: 'friend' },
			boot: {
				title: 'Hello',
				kind: 'native',
				icon: 'system/document',
				order: 10,
				scope_levels: ['workspace', 'project'],
				rail: true,
				parts: ['sidebar', 'inspector'],
				layout: { sidebar: { open: true, width: 260 }, inspector: { open: false } },
				refusal: null,
			},
		},
		{
			instance: 'work',
			app: 'umbel',
			package: 'apps/work/',
			title: 'Work knowledge',
			prefix: 'work',
			audience: 'team',
			transport: 'http',
			route: 'mounts/work/mcp',
			projects: ['atlas', 'borealis'],
			space: { atlas: 'atlas', borealis: 'default' },
			expose: { agent: true, palette: true },
			commands: { 'work-event-ack': { expose: { palette: true }, effects: ['plugin-state'] } },
		},
		{
			instance: 'home',
			app: 'umbel',
			package: 'apps/home/',
			prefix: 'home',
			audience: 'person',
			transport: 'stdio',
		},
	],
};

// What `vite build` serves (phase 2 specification, 2.2).
const EMPTY = {
	deployment_version: 2,
	generation: 'empty',
	workspace: { id: 'personal', name: 'Personal' },
	sandbox_origin: null,
	apps: [],
};

const withEntry = (id: string, entry: Record<string, unknown>) => ({
	deployment_version: 1,
	apps: { [id]: entry },
});
const mounted = { app: 'umbel', package: './apps/umbel', audience: 'person' };

function refusalsOf(
	json: unknown
): { code: string; key: string; message: string; suggestion: string }[] {
	const read = readDeployment(json);
	return read.ok ? [] : read.refusals;
}

describe('readDeployment', () => {
	it("accepts the specification's example", () => {
		expect(refusalsOf(FILE)).toEqual([]);
		expect(readDeployment(FILE).ok).toBe(true);
	});

	it.each([
		['an unknown root key', { ...FILE, bogus: 1 }, 'DEPLOYMENT_INVALID', 'bogus'],
		[
			'an unknown key in sandbox',
			{ ...FILE, sandbox: { origin: 'https://a.example', bogus: 1 } },
			'DEPLOYMENT_INVALID',
			'sandbox.bogus',
		],
		[
			'an unknown key in an instance',
			withEntry('hello', { app: 'hello', package: 'p', bogus: 1 }),
			'DEPLOYMENT_INVALID',
			'apps.hello.bogus',
		],
		[
			'an unknown key in an override',
			withEntry('work', { ...mounted, commands: { 'work-a': { bogus: 1 } } }),
			'DEPLOYMENT_INVALID',
			'apps.work.commands["work-a"].bogus',
		],
		[
			'a version it does not read',
			{ ...FILE, deployment_version: 6 },
			'DEPLOYMENT_VERSION_UNSUPPORTED',
			'deployment_version',
		],
		[
			'an instance id outside the pattern',
			withEntry('Hello', { app: 'hello', package: 'p' }),
			'DEPLOYMENT_INVALID',
			'apps.Hello',
		],
		[
			'an override name outside the pattern',
			withEntry('work', { ...mounted, commands: { Bad: {} } }),
			'DEPLOYMENT_INVALID',
			'apps.work.commands.Bad',
		],
		[
			'an instance called expose holding a stray key',
			withEntry('expose', { app: 'expose', package: 'p', cli: true }),
			'DEPLOYMENT_INVALID',
			'apps.expose.cli',
		],
		[
			'a native or view instance not named for its app',
			withEntry('other', { app: 'hello', package: 'p' }),
			'DEPLOYMENT_INSTANCE_MISMATCH',
			'apps.other',
		],
		[
			'a mounted key without an audience',
			withEntry('work', { app: 'umbel', package: 'p', prefix: 'work' }),
			'DEPLOYMENT_AUDIENCE_REQUIRED',
			'apps.work.audience',
		],
		[
			'a team instance over stdio',
			withEntry('work', {
				...mounted,
				audience: 'team',
				transport: 'stdio',
				command: ['umbel'],
			}),
			'DEPLOYMENT_TEAM_NEEDS_HTTP',
			'apps.work.transport',
		],
		[
			'two credential keys',
			withEntry('work', {
				...mounted,
				transport: 'http',
				url: 'https://a.example/mcp',
				bearer_file: '/a',
				bearer_env: 'A',
			}),
			'DEPLOYMENT_CREDENTIAL_CONFLICT',
			'apps.work.bearer_env',
		],
		[
			'plain http off loopback',
			withEntry('work', { ...mounted, transport: 'http', url: 'http://a.example/mcp' }),
			'DEPLOYMENT_URL_INVALID',
			'apps.work.url',
		],
		[
			'a url that does not parse',
			withEntry('work', { ...mounted, transport: 'http', url: 'nonsense' }),
			'DEPLOYMENT_URL_INVALID',
			'apps.work.url',
		],
		[
			'a url of another scheme',
			withEntry('work', { ...mounted, transport: 'http', url: 'ftp://a.example/mcp' }),
			'DEPLOYMENT_URL_INVALID',
			'apps.work.url',
		],
		[
			'http without a url',
			withEntry('work', { ...mounted, transport: 'http' }),
			'DEPLOYMENT_TRANSPORT_KEYS',
			'apps.work.url',
		],
		[
			'stdio without a command',
			withEntry('work', { ...mounted, transport: 'stdio' }),
			'DEPLOYMENT_TRANSPORT_KEYS',
			'apps.work.command',
		],
		[
			'a url under stdio',
			withEntry('work', {
				...mounted,
				transport: 'stdio',
				command: ['umbel'],
				url: 'https://a.example/mcp',
			}),
			'DEPLOYMENT_TRANSPORT_KEYS',
			'apps.work.url',
		],
		[
			'a command under http',
			withEntry('work', {
				...mounted,
				transport: 'http',
				url: 'https://a.example/mcp',
				command: ['umbel'],
			}),
			'DEPLOYMENT_TRANSPORT_KEYS',
			'apps.work.command',
		],
		[
			'expose.mcp true',
			withEntry('work', { ...mounted, expose: { mcp: true } }),
			'DEPLOYMENT_EXPOSE_UNAVAILABLE',
			'apps.work.expose.mcp',
		],
		[
			'expose.cli true in an override',
			withEntry('work', { ...mounted, commands: { 'work-a': { expose: { cli: true } } } }),
			'DEPLOYMENT_EXPOSE_UNAVAILABLE',
			'apps.work.commands["work-a"].expose.cli',
		],
		[
			'expose.apps',
			withEntry('work', { ...mounted, expose: { apps: true } }),
			'DEPLOYMENT_EXPOSE_UNAVAILABLE',
			'apps.work.expose.apps',
		],
		[
			'expose.apps for a whole version 4 instance',
			{ ...withEntry('work', { ...mounted, expose: { apps: true } }), deployment_version: 4 },
			'DEPLOYMENT_EXPOSE_UNAVAILABLE',
			'apps.work.expose.apps',
		],
		[
			"a command's expose.apps before version 4",
			withEntry('work', { ...mounted, commands: { 'work-a': { expose: { apps: true } } } }),
			'DEPLOYMENT_EXPOSE_UNAVAILABLE',
			'apps.work.commands["work-a"].expose.apps',
		],
		[
			'labels before version 4',
			withEntry('work', { ...mounted, labels: 'per-part' }),
			'DEPLOYMENT_INVALID',
			'apps.work.labels',
		],
		[
			'labels of another value',
			{ ...withEntry('work', { ...mounted, labels: 'trusted' }), deployment_version: 4 },
			'DEPLOYMENT_INVALID',
			'apps.work.labels',
		],
	])('refuses %s', (_name, json, code, key) => {
		const refusal = refusalsOf(json).find((candidate) => candidate.key === key);
		expect(refusal?.code).toBe(code);
		expect(refusal?.suggestion).not.toBe('');
	});

	it("reads labels and a command's expose.apps in a version 4 mounted entry (phase 5 specification, 5.1, 7.5)", () => {
		const read = readDeployment({
			deployment_version: 4,
			apps: {
				work: {
					...mounted,
					labels: 'per-part',
					commands: { 'work-a': { expose: { agent: true, apps: true } } },
				},
			},
		});
		expect(read.ok).toBe(true);
		// A native entry with `labels` is a mounted one, and says whom it serves (phase 1's 4.2).
		const native = readDeployment({
			deployment_version: 4,
			apps: { hello: { app: 'hello', package: './apps/hello', labels: 'whole' } },
		});
		expect(native.ok ? [] : native.refusals.map((each) => each.code)).toContain(
			'DEPLOYMENT_AUDIENCE_REQUIRED'
		);
	});

	it('reads a native entry that only closes commands to other apps (phase 5 specification, 9.1)', () => {
		const codes = (id: string, commands: object, version = 4) => {
			const read = readDeployment({
				deployment_version: version,
				apps: { [id]: { app: 'tally', package: './apps/tally', commands } },
			});
			return read.ok ? [] : read.refusals.map((each) => each.code);
		};
		const closes = { 'tally-get': { expose: { apps: false } } };
		expect(codes('tally', closes)).toEqual([]);
		expect(codes('tally', closes, 3)).toEqual(['DEPLOYMENT_EXPOSE_UNAVAILABLE']);
		// Still a native entry, so it is named as its app.
		expect(codes('other', closes)).toEqual(['DEPLOYMENT_INSTANCE_MISMATCH']);
	});

	it("leaves an entry whose one mounted key is `commands` to the package's own check (phase 5 specification, 9.1)", () => {
		const closes = { 'tally-get': { expose: { apps: false } } };
		// Anything more under `commands` alone is for the package's own check to name, which knows the app's kind.
		const widened = { ...closes, 'tally-add': { expose: { apps: true } } };
		const alone = readDeployment({
			deployment_version: 4,
			apps: { tally: { app: 'tally', package: './apps/tally', commands: widened } },
		});
		expect(alone.ok).toBe(true);
		// With another mounted key it is a mounted instance, which says whom it serves.
		const labelled = readDeployment({
			deployment_version: 4,
			apps: {
				tally: { app: 'tally', package: './apps/tally', labels: 'whole', commands: closes },
			},
		});
		expect(labelled.ok ? [] : labelled.refusals.map((each) => each.code)).toEqual([
			'DEPLOYMENT_AUDIENCE_REQUIRED',
		]);
	});

	describe('approvals and preview (phase 5 specification, 7.2; P5-A6)', () => {
		const send = {
			expose: { agent: true },
			preview: { command: 'work-draft-show', input: ['draft'] },
		};
		const v4 = (entry: Record<string, unknown>) => ({
			deployment_version: 4,
			apps: { work: { ...mounted, ...entry } },
		});

		it('reads approvals = "shell" with a preview for each released command', () => {
			const read = readDeployment(
				v4({ approvals: 'shell', commands: { 'work-draft-send': send } })
			);
			expect(read.ok).toBe(true);
			if (read.ok) {
				expect(read.deployment.apps.work).toMatchObject({
					approvals: 'shell',
					commands: { 'work-draft-send': { preview: { command: 'work-draft-show' } } },
				});
			}
			expect(readDeployment(v4({ approvals: 'none' })).ok).toBe(true);
		});

		it.each([
			[
				'approvals = "shell" with no preview',
				v4({ approvals: 'shell', commands: { 'work-draft-send': { expose: { agent: true } } } }),
				'DEPLOYMENT_PREVIEW_REQUIRED',
				'apps.work.approvals',
			],
			[
				'a preview without approvals = "shell"',
				v4({ commands: { 'work-draft-send': send } }),
				'DEPLOYMENT_PREVIEW_INVALID',
				'apps.work.commands["work-draft-send"].preview',
			],
			[
				'a preview naming its own command',
				v4({
					approvals: 'shell',
					commands: {
						'work-draft-send': { preview: { command: 'work-draft-send', input: ['draft'] } },
					},
				}),
				'DEPLOYMENT_PREVIEW_INVALID',
				'apps.work.commands["work-draft-send"].preview.command',
			],
			[
				'a preview with no input key',
				v4({
					approvals: 'shell',
					commands: { 'work-draft-send': { preview: { command: 'work-draft-show', input: [] } } },
				}),
				'DEPLOYMENT_INVALID',
				'apps.work.commands["work-draft-send"].preview.input',
			],
			[
				'approvals of another value',
				v4({ approvals: 'agent' }),
				'DEPLOYMENT_INVALID',
				'apps.work.approvals',
			],
			[
				'approvals before version 4',
				withEntry('work', { ...mounted, approvals: 'shell' }),
				'DEPLOYMENT_INVALID',
				'apps.work.approvals',
			],
		])('refuses %s, with a suggestion', (_name, json, code, key) => {
			const refusal = refusalsOf(json).find((candidate) => candidate.key === key);
			expect(refusal?.code).toBe(code);
			expect(refusal?.suggestion).toMatch(/\S/);
		});

		describe("a preview's optional keys (N6)", () => {
			const withOptional = (optional: unknown, version = 4) => ({
				...v4({
					approvals: 'shell',
					commands: {
						'work-draft-send': {
							preview: { command: 'work-draft-show', input: ['draft', 'revision'], optional },
						},
					},
				}),
				deployment_version: version,
			});

			it.each([4, 5])('reads keys of input a call may leave out, in version %i', (version) => {
				const read = readDeployment(withOptional(['revision'], version));
				expect(read.ok ? [] : read.refusals).toEqual([]);
				if (read.ok) {
					expect(read.deployment.apps.work).toMatchObject({
						commands: {
							'work-draft-send': {
								preview: { input: ['draft', 'revision'], optional: ['revision'] },
							},
						},
					});
				}
			});

			it.each([
				[
					'a key that is not in input',
					['revision', 'thread'],
					'DEPLOYMENT_PREVIEW_INVALID',
					'apps.work.commands["work-draft-send"].preview.optional[1]',
					'`thread`',
				],
				[
					'a key listed twice',
					['revision', 'revision'],
					'DEPLOYMENT_PREVIEW_INVALID',
					'apps.work.commands["work-draft-send"].preview.optional[1]',
					'`revision`',
				],
				[
					'every key of input',
					['revision', 'draft'],
					'DEPLOYMENT_PREVIEW_INVALID',
					'apps.work.commands["work-draft-send"].preview.optional',
					'every key of `preview.input`',
				],
				[
					'an empty list',
					[],
					'DEPLOYMENT_INVALID',
					'apps.work.commands["work-draft-send"].preview.optional',
					undefined,
				],
				[
					'a key that is not a key name',
					['re vision'],
					'DEPLOYMENT_INVALID',
					'apps.work.commands["work-draft-send"].preview.optional[0]',
					undefined,
				],
			])('refuses %s, naming it, with a suggestion', (_name, optional, code, key, named) => {
				const refusals = refusalsOf(withOptional(optional));
				const refusal = refusals.find((candidate) => candidate.key === key);
				expect(refusal?.code, JSON.stringify(refusals)).toBe(code);
				expect(refusal?.suggestion).toMatch(/\S/);
				if (named) expect(refusal?.message).toContain(named);
				// One refusal for one key out of place: the key in input is not refused with it.
				expect(refusals.filter((each) => each.key.includes('.optional'))).toHaveLength(1);
			});
		});

		it('reads a native entry naming approvals as a mounted one, which says whom it serves', () => {
			const native = readDeployment({
				deployment_version: 4,
				apps: { hello: { app: 'hello', package: './apps/hello', approvals: 'none' } },
			});
			expect(native.ok ? [] : native.refusals.map((each) => each.code)).toContain(
				'DEPLOYMENT_AUDIENCE_REQUIRED'
			);
		});
	});

	it.each(['https://sandbox.example.com;script-src', 'https://Sandbox.example.com', 'https://a"b'])(
		'refuses the sandbox origin %s, which would reach the CSP',
		(origin) => {
			const read = readDeployment({ deployment_version: 1, sandbox: { origin }, apps: {} });
			expect(read.ok).toBe(false);
			if (!read.ok)
				expect(read.refusals[0]).toMatchObject({
					code: 'DEPLOYMENT_INVALID',
					key: 'sandbox.origin',
				});
		}
	);

	it('accepts mcp and cli set false, and a loopback name', () => {
		expect(
			refusalsOf(
				withEntry('work', {
					...mounted,
					transport: 'http',
					url: 'http://localhost:7410/mcp',
					expose: { mcp: false, cli: false },
				})
			)
		).toEqual([]);
	});

	it('says what it means by a close key', () => {
		const [refusal] = refusalsOf(withEntry('work', { ...mounted, prefixx: 'work' }));
		expect(refusal?.suggestion).toContain('Did you mean `prefix`?');
	});
});

describe('readProjection', () => {
	it("accepts the specification's example and the empty shell's", () => {
		expect(readProjection(PROJECTION).ok).toBe(true);
		expect(readProjection(EMPTY).ok).toBe(true);
	});
	it('accepts a granted mounted folder without a boot record only in v5', () => {
		const grant = (folder: string) => ({
			...EMPTY,
			deployment_version: 5,
			apps: [{ ...PROJECTION.apps[1], workspace_folder: folder }],
		});
		expect(readProjection(grant('project/exports')).ok).toBe(true);
		expect(readProjection({ ...grant('exports'), deployment_version: 4 }).ok).toBe(false);
		expect(readProjection(grant('../other')).ok).toBe(false);
	});

	it('accepts `trusted = true` on a mounted entry of a version 5 projection, on every host (#5633)', () => {
		const marked = (trusted: unknown, more: object = {}, app = 1) =>
			readProjection({
				...EMPTY,
				deployment_version: 5,
				apps: [{ ...PROJECTION.apps[app], trusted }],
				...more,
			}).ok;
		expect(marked(true)).toBe(true);
		for (const kind of ['static', 'desktop']) expect(marked(true, { host: { kind } })).toBe(true);
		expect(marked(true, { host: { kind: 'hosted', kernel: 'api/kernel' } })).toBe(true);
		// Written only when true, only from version 5, and only for a mounted app.
		for (const trusted of [false, 'yes', 1, null])
			expect(marked(trusted), `${trusted}`).toBe(false);
		expect(marked(true, { deployment_version: 4 })).toBe(false);
		expect(PROJECTION.apps[0]).not.toHaveProperty('transport');
		expect(marked(true, {}, 0)).toBe(false);
	});

	it('accepts caller_identity on a desktop projection of either version, and `account` alone on a hosted one (#5639)', () => {
		const told = (version: number, kind: string, caller_identity: unknown, plugin?: unknown) =>
			readProjection({
				...EMPTY,
				deployment_version: version,
				host: kind === 'hosted' ? { kind, kernel: 'api/kernel' } : { kind },
				...(version === 5 ? { identity: { mode: 'local' } } : {}),
				apps: [
					{ ...PROJECTION.apps[1], caller_identity, ...(plugin === undefined ? {} : { plugin }) },
				],
			});
		for (const version of [4, 5])
			expect(told(version, 'desktop', ['account', 'calling-app']).ok, `${version}`).toBe(true);
		// The plugin the desktop writes beside it is only ever beside it, and an id.
		expect(told(4, 'desktop', ['account'], 'mail-pro').ok).toBe(true);
		expect(told(4, 'desktop', ['account'], 'a~b').ok).toBe(false);
		expect(told(4, 'desktop', undefined, 'mail-pro').ok).toBe(false);
		expect(told(4, 'static', ['account']).ok).toBe(false);
		expect(told(5, 'hosted', ['account']).ok).toBe(true);
		expect(told(4, 'hosted', ['account']).ok).toBe(false);
		// Only the page names the calling app, so the relay sends none; and no installed plugin is hosted.
		expect(told(5, 'hosted', ['calling-app']).ok).toBe(false);
		expect(told(5, 'hosted', ['account', 'calling-app']).ok).toBe(false);
		expect(told(5, 'hosted', ['account'], 'mail-pro').ok).toBe(false);
		for (const list of [[], ['account', 'account'], ['email'], 'account'])
			expect(told(5, 'desktop', list).ok, JSON.stringify(list)).toBe(false);
	});

	it('reads no version 1 projection: dist and its projection are written together', () => {
		const read = readProjection({ deployment_version: 1, sandbox_origin: null, apps: [] });
		expect(read.ok).toBe(false);
	});

	it.each([
		['a boot record with a key it does not hold', { bogus: 1 }, 'apps[0].boot.bogus'],
		['a boot record missing a field', { refusal: undefined }, 'apps[0].boot.refusal'],
		['an unknown kind', { kind: 'plugin' }, 'apps[0].boot.kind'],
		['an unknown part', { parts: ['tray'] }, 'apps[0].boot.parts[0]'],
		['an unknown level', { scope_levels: ['team'] }, 'apps[0].boot.scope_levels[0]'],
		[
			'a layout with a key it does not hold',
			{ layout: { tray: { open: true } } },
			'apps[0].boot.layout.tray',
		],
		[
			'a layout value out of shape',
			{ layout: { sidebar: { width: 'wide' } } },
			'apps[0].boot.layout.sidebar.width',
		],
		[
			'a refusal with a key it does not hold',
			{ refusal: { code: 'A', message: '', suggestion: '', url: 'x' } },
			'apps[0].boot.refusal.url',
		],
	])('refuses %s', (_name, change, key) => {
		const [hello, ...rest] = PROJECTION.apps;
		const boot = { ...(hello?.boot as Record<string, unknown>), ...change };
		const read = readProjection({ ...PROJECTION, apps: [{ ...hello, boot }, ...rest] });
		expect(read.ok).toBe(false);
		if (!read.ok) expect(read.refusals.map((refusal) => refusal.key)).toContain(key);
	});

	it.each([
		['no generation', { generation: undefined }, 'generation'],
		['a generation that is not a digest', { generation: 'sha1-abc' }, 'generation'],
		['no workspace', { workspace: undefined }, 'workspace'],
		['a reserved workspace', { workspace: { id: 'assets', name: 'Assets' } }, 'workspace.id'],
		['a workspace off its pattern', { workspace: { id: 'Acme', name: 'Acme' } }, 'workspace.id'],
	])('refuses %s', (_name, change, key) => {
		const read = readProjection({ ...EMPTY, ...change });
		expect(read.ok).toBe(false);
		if (!read.ok) expect(read.refusals.map((refusal) => refusal.key)).toContain(key);
	});

	it.each(['url', 'bearer_file', 'bearer_env', 'command', 'cwd'])(
		'refuses %s, which never reaches a page',
		(key) => {
			const [hello, ...rest] = PROJECTION.apps;
			const read = readProjection({
				...PROJECTION,
				apps: [{ ...hello, [key]: 'x' }, ...rest],
			});
			expect(read.ok).toBe(false);
			if (read.ok) return;
			expect(read.refusals).toHaveLength(1);
			expect(read.refusals[0]?.code).toBe('DEPLOYMENT_INVALID');
			expect(read.refusals[0]?.key).toBe(`apps[0].${key}`);
		}
	);

	it('refuses the rest as the same code, naming the key', () => {
		const { sandbox_origin: _origin, ...noOrigin } = EMPTY;
		for (const [json, key] of [
			[{ ...EMPTY, deployment_version: 6 }, 'deployment_version'],
			[noOrigin, 'sandbox_origin'],
			[{ ...EMPTY, sandbox_origin: 'nope' }, 'sandbox_origin'],
			[{ ...EMPTY, apps: [{ instance: 'a', app: 'a', package: '/etc/' }] }, 'apps[0].package'],
			[
				{
					...EMPTY,
					apps: [{ instance: 'a', app: 'a', package: 'apps/a/', expose: { mcp: true } }],
				},
				'apps[0].expose.mcp',
			],
		] as const) {
			const read = readProjection(json);
			expect(read.ok, key).toBe(false);
			if (read.ok) continue;
			expect(read.refusals.map((refusal) => [refusal.code, refusal.key])).toEqual([
				['DEPLOYMENT_INVALID', key],
			]);
		}
	});

	it('refuses a repeated instance', () => {
		const app = { instance: 'a', app: 'a', package: 'apps/a/' };
		const read = readProjection({ ...EMPTY, apps: [app, app] });
		expect(read.ok).toBe(false);
		if (!read.ok) expect(read.refusals[0]?.key).toBe('apps[1].instance');
	});

	describe("a preview's optional keys (N6), on the desktop's golden deployment.json", () => {
		const golden = JSON.parse(
			readFileSync(
				new URL('../test/fixtures/desktop-projection-golden.json', import.meta.url),
				'utf8'
			)
		) as {
			expected: {
				deployment: {
					apps: Array<{ instance: string; commands?: Record<string, { preview?: object }> }>;
				};
			};
		};
		const withOptional = (optional: unknown) => {
			const deployment = structuredClone(golden.expected.deployment);
			const send = deployment.apps.find((app) => app.instance === 'mail')?.commands?.[
				'mail-draft-send'
			];
			if (!send?.preview) throw new Error('the golden mail entry previews its send');
			send.preview = { ...send.preview, optional };
			return deployment;
		};
		const at = 'apps[1].commands["mail-draft-send"].preview.optional';

		it('reads a preview that marks a key of its input optional', () => {
			const read = readProjection(withOptional(['revision']));
			expect(read.ok ? [] : read.refusals).toEqual([]);
		});

		it.each([
			['one valid key and one unknown key', ['revision', 'thread'], `${at}[1]`],
			['a key listed twice', ['revision', 'revision'], `${at}[1]`],
			['every key of input', ['draft', 'revision'], at],
		])(
			'refuses the whole declaration for %s, rather than reading part of it',
			(_name, optional, key) => {
				const read = readProjection(withOptional(optional));
				expect(read.ok).toBe(false);
				if (read.ok) return;
				expect(read.refusals.map(({ code, key }) => [code, key])).toEqual([
					['DEPLOYMENT_PREVIEW_INVALID', key],
				]);
				expect(read.refusals[0]?.suggestion).toMatch(/\S/);
			}
		);
	});
});

describe('readDeployment, version 2 (phase 2 specification, 4.2)', () => {
	const v2 = (extra: Record<string, unknown>) => ({ ...FILE, deployment_version: 2, ...extra });
	const codesOf = (json: unknown) => refusalsOf(json).map((refusal) => [refusal.code, refusal.key]);

	it('reads the workspace and the base path, with their defaults', () => {
		const read = readDeployment(
			v2({ workspace: { id: 'acme', name: 'Acme Inc' }, site: { base_path: '/loam/' } })
		);
		expect(read.ok && [read.workspace, read.basePath]).toEqual([
			{ id: 'acme', name: 'Acme Inc' },
			'/loam/',
		]);
		const named = readDeployment(v2({ workspace: { id: 'acme' } }));
		expect(named.ok && named.workspace).toEqual({ id: 'acme', name: 'Acme' });
		const bare = readDeployment(v2({}));
		expect(bare.ok && [bare.workspace, bare.basePath]).toEqual([
			{ id: 'personal', name: 'Personal' },
			'/',
		]);
	});

	it('reads a version 1 file as the personal workspace at /', () => {
		const read = readDeployment(FILE);
		expect(read.ok && [read.workspace, read.basePath]).toEqual([
			{ id: 'personal', name: 'Personal' },
			'/',
		]);
	});

	it.each([
		'apps',
		'assets',
		'mounts',
		'sandbox',
		'p',
		'~',
		'deployment.json',
		'index.html',
		'404.html',
		'Acme',
		'-acme',
		'a'.repeat(64),
	])('refuses the workspace id %s', (id) => {
		expect(codesOf(v2({ workspace: { id } }))).toEqual([
			['DEPLOYMENT_WORKSPACE_INVALID', 'workspace.id'],
		]);
	});

	it.each(['loam/', '/loam', '//evil.example/', '/a/../', '/./', '/a b/', '/a?b/'])(
		'refuses the base path %s',
		(base_path) => {
			expect(codesOf(v2({ site: { base_path } }))).toEqual([
				['DEPLOYMENT_BASE_PATH_INVALID', 'site.base_path'],
			]);
		}
	);

	it.each(['/', '/loam/', '/a.b/c~d/'])('accepts the base path %s', (base_path) => {
		expect(codesOf(v2({ site: { base_path } }))).toEqual([]);
	});

	it('refuses an instance named p, which would read as a project segment', () => {
		expect(codesOf(v2({ apps: { p: { app: 'p', package: './p' } } }))).toEqual([
			['DEPLOYMENT_INSTANCE_RESERVED', 'apps.p'],
		]);
	});

	it.each(['shell', 'loam'])(
		'refuses an instance named %s, which names the shell, in every version (phase 4, 6.6)',
		(id) => {
			expect(codesOf(v2({ apps: { [id]: { app: id, package: `./${id}` } } }))).toEqual([
				['DEPLOYMENT_INSTANCE_RESERVED', `apps.${id}`],
			]);
		}
	);

	it('refuses an instance title that says Loam as a word, and takes one that does not', () => {
		const work = { ...FILE.apps.work, title: 'Loam work' };
		expect(codesOf(v2({ apps: { work } }))).toEqual([
			['DEPLOYMENT_TITLE_RESERVED', 'apps.work.title'],
		]);
		expect(codesOf(v2({ apps: { work: { ...work, title: 'Loamy work' } } }))).toEqual([]);
	});

	it.each(['shell', 'loam'])('refuses an instance named %s in a version 1 file too', (id) => {
		expect(codesOf({ ...FILE, apps: { [id]: { app: id, package: `./${id}` } } })).toEqual([
			['DEPLOYMENT_INSTANCE_RESERVED', `apps.${id}`],
		]);
	});

	it.each(['Loam_work', 'Lo' + String.fromCharCode(0x200b) + 'am work'])(
		'refuses the title %j, which says Loam once read plainly',
		(title) => {
			const work = { ...FILE.apps.work, title };
			expect(codesOf(v2({ apps: { work } }))).toEqual([
				['DEPLOYMENT_TITLE_RESERVED', 'apps.work.title'],
			]);
		}
	);

	it('refuses a projects slug off the project pattern', () => {
		const work = { ...FILE.apps.work, projects: ['atlas', 'Bad_Slug'] };
		expect(codesOf(v2({ apps: { work } }))).toEqual([
			['DEPLOYMENT_PROJECT_INVALID', 'apps.work.projects[1]'],
		]);
	});

	it('refuses an unknown key under workspace and site', () => {
		expect(codesOf(v2({ workspace: { id: 'acme', owner: 'x' } }))).toEqual([
			['DEPLOYMENT_INVALID', 'workspace.owner'],
		]);
		expect(codesOf(v2({ site: { base: '/' } }))).toEqual([['DEPLOYMENT_INVALID', 'site.base']]);
	});

	it('refuses workspace and site in a version 1 file', () => {
		expect(codesOf({ ...FILE, workspace: { id: 'acme' } })).toEqual([
			['DEPLOYMENT_INVALID', 'workspace'],
		]);
	});
});
