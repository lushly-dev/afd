/**
 * The `deployment write` and `deployment check` commands of the bin, over `@lushly-dev/loam-deployment`, whose
 * own suite covers `writeDeployment` and `analyzeDeployment` (#1780). These are the cases that go through `runCli`,
 * and `deployment check`'s suite kept whole, a few of whose cases call `analyzeDeployment` beside the bin.
 */
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli } from './cli.js';
import { analyzeDeployment, writeDeployment } from './deployment.js';
import { temporaryDirectory } from './test-support.js';

const TOKEN = 'token-that-must-stay-out-of-every-served-file';
const URL_SECRET = 'http://127.0.0.1:7410/mcp';
const COMMAND_SECRET = '/srv/notes-umbel';
const CSP =
	"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'";

const PLUGIN = {
	title: 'An app',
	version: '0.1.0',
	description: 'An app, for the tests of the deployment.',
};

const nativePackage = (id: string, extra: object = {}) => ({
	manifest_version: 1,
	protocol: 1,
	plugin: { ...PLUGIN, id, kind: 'native', domains: [id] },
	native: { entry: 'dist/native.js' },
	...extra,
});
const viewPackage = (id: string) => ({
	manifest_version: 1,
	protocol: 1,
	plugin: { ...PLUGIN, id, kind: 'view', domains: [id] },
	view: {},
});
const mountedPackage = (id: string, transport = 'http') => ({
	manifest_version: 1,
	protocol: 1,
	plugin: { ...PLUGIN, id, kind: 'mounted', domains: [id] },
	mount: { prefix: id, transport },
});

async function write(root: string, path: string, text: string): Promise<void> {
	await mkdir(dirname(join(root, path)), { recursive: true });
	await writeFile(join(root, path), text);
}

interface Layout {
	root: string;
	config: string;
	dist: string;
	out: string;
}

async function layout(toml: string, packages: Record<string, unknown> = {}): Promise<Layout> {
	const root = await temporaryDirectory();
	await write(root, 'deploy/loam.deployment.toml', toml);
	for (const [name, manifest] of Object.entries(packages)) {
		await write(root, `deploy/${name}/app-manifest.json`, JSON.stringify(manifest));
		await write(root, `deploy/${name}/dist/native.js`, 'export default {};\n');
	}
	await write(
		root,
		'dist/index.html',
		`<!doctype html>\n<html><head>\n<meta\n\thttp-equiv="Content-Security-Policy"\n\tcontent="${CSP}"\n/>\n</head></html>`
	);
	await write(
		root,
		'dist/deployment.json',
		'{"deployment_version":2,"generation":"empty","workspace":{"id":"personal","name":"Personal"},"sandbox_origin":null,"apps":[]}'
	);
	await write(root, 'dist/assets/app.js', '1;');
	return {
		root,
		config: join(root, 'deploy/loam.deployment.toml'),
		dist: join(root, 'dist'),
		out: join(root, 'out'),
	};
}

const write_ = ({ config, dist, out }: Layout, mountsOut?: string) =>
	writeDeployment({ config, dist, out, ...(mountsOut ? { mountsOut } : {}) });

const SPEC_FILE = `deployment_version = 1

[sandbox]
origin = "https://sandbox.example.com"

[apps.hello]
app = "hello"
package = "hello"
order = 10

[apps.board]
app = "board"
package = "board"

[apps.work]
app = "umbel"
package = "umbel"
title = "Work knowledge"
prefix = "work"
audience = "team"
transport = "http"
url = "${URL_SECRET}"
bearer_env = "LOAM_TEST_TOKEN"
projects = ["atlas", "borealis"]
space = { atlas = "atlas", borealis = "default" }
expose = { agent = true, palette = true }

[apps.work.commands."work-event-ack"]
expose = { palette = true }
effects = ["plugin-state"]

[apps.home]
app = "umbel"
package = "umbel"
prefix = "home"
audience = "person"
transport = "stdio"
command = ["umbel", "--workspace", "${COMMAND_SECRET}", "serve", "--stdio"]
`;

const SPEC_PACKAGES = {
	hello: nativePackage('hello'),
	board: viewPackage('board'),
	umbel: mountedPackage('umbel'),
};

beforeEach(() => {
	process.env.LOAM_TEST_TOKEN = TOKEN;
});

afterEach(() => {
	delete process.env.LOAM_TEST_TOKEN;
});

describe('deployment write, through the bin', () => {
	it('keeps them out of what the bin prints too', async () => {
		const paths = await layout(SPEC_FILE, SPEC_PACKAGES);
		let text = '';
		const code = await runCli(
			['deployment', 'write', '--config', paths.config, '--dist', paths.dist, '--out', paths.out],
			{ stdout: (chunk) => (text += chunk) }
		);
		expect(code).toBe(0);
		expect(text).not.toContain(TOKEN);
		expect(text).not.toContain(URL_SECRET);
		expect(text).not.toContain(COMMAND_SECRET);
		expect(JSON.parse(text).data.instances).toEqual(['hello', 'board', 'work', 'home']);
	});

	it('names the line of a TOML error, and quotes none of it', async () => {
		const paths = await layout(
			`deployment_version = 1\n\n[apps.home]\ncommand = ["umbel", "--workspace", "${COMMAND_SECRET}"\nurl = "${URL_SECRET}"\n`
		);
		let text = '';
		const code = await runCli(['deployment', 'check', paths.config], {
			stdout: (chunk) => {
				text += chunk;
			},
		});
		expect(code).toBe(1);
		expect(JSON.parse(text).error.message).toMatch(/line \d+, column \d+/);
		expect(text).not.toContain(COMMAND_SECRET);
		expect(text).not.toContain(URL_SECRET);
	});
});

describe('deployment check', () => {
	const check = async (paths: Layout) => {
		let text = '';
		const code = await runCli(['deployment', 'check', paths.config], {
			stdout: (chunk) => (text += chunk),
		});
		return { code, result: JSON.parse(text) };
	};

	it('passes the example, writing nothing, with its notices', async () => {
		const paths = await layout(SPEC_FILE, SPEC_PACKAGES);
		const { code, result } = await check(paths);
		expect(result.error).toBeUndefined();
		expect(code).toBe(0);
		expect(existsSync(paths.out)).toBe(false);
		const notices = result.data.notices.map((notice: { code: string; instance: string }) => [
			notice.instance,
			notice.code,
		]);
		expect(notices).toEqual([
			// Phase 3 specification, 2.1: a deployment with no `[identity]` is `local`, and says so.
			[undefined, 'LOCAL_IDENTITY'],
			['work', 'MOUNT_ANNOTATIONS_UNTRUSTED'],
			['work', 'TEAM_INSTANCE_SINGLE_PRINCIPAL'],
			['home', 'MOUNT_ANNOTATIONS_UNTRUSTED'],
			['home', 'STDIO_TRUSTED_CODE'],
		]);
		expect(JSON.stringify(result)).not.toContain(TOKEN);
		expect(JSON.stringify(result)).not.toContain(COMMAND_SECRET);
	});

	describe('P2-E6: (CLI unit) a mounted instance and its projects (9.1, 4.2)', () => {
		const mounted = (extra: string, levels?: string[]) =>
			layout(
				`deployment_version = 2\n\n[apps.work]\napp = "umbel"\npackage = "umbel"\nprefix = "work"\ntransport = "http"\nurl = "http://127.0.0.1:1/mcp"\n${extra}`,
				{
					umbel: {
						...mountedPackage('umbel'),
						...(levels ? { app: { scope_levels: levels } } : {}),
					},
				}
			);
		const warned = async (extra: string, levels?: string[]) => {
			const { code, result } = await check(await mounted(extra, levels));
			expect(code).toBe(0);
			return result.data.warnings.map(({ code: found, key }: { code: string; key: string }) => [
				found,
				key,
			]);
		};

		it('warns INSTANCE_LEVELS_OVERRIDDEN where `projects` overrides a workspace-only manifest', async () => {
			const listed = 'audience = "person"\nprojects = ["atlas"]\n';
			expect(await warned(listed, ['workspace'])).toEqual([
				['INSTANCE_LEVELS_OVERRIDDEN', 'apps.work.projects'],
			]);
			expect(await warned(listed)).toEqual([['INSTANCE_LEVELS_OVERRIDDEN', 'apps.work.projects']]);
			expect(await warned(listed, ['workspace', 'project'])).toEqual([]);
			expect(await warned(listed, ['project'])).toEqual([]);
			expect(await warned('audience = "person"\n', ['workspace'])).toEqual([]);
		});

		it('warns TEAM_INSTANCE_WHOLE_WORKSPACE for a team instance with no `projects`, and keeps its notice', async () => {
			const paths = await mounted('audience = "team"\n', ['workspace', 'project']);
			const { code, result } = await check(paths);
			expect(code).toBe(0);
			expect(result.data.warnings).toEqual([
				{
					code: 'TEAM_INSTANCE_WHOLE_WORKSPACE',
					key: 'apps.work',
					message: 'This team instance serves every member of the workspace.',
					suggestion:
						'List the projects it serves under `projects`, if every member should not reach it.',
				},
			]);
			expect(result.data.notices.map(({ code: found }: { code: string }) => found)).toContain(
				'TEAM_INSTANCE_SINGLE_PRINCIPAL'
			);
			expect(
				await warned('audience = "team"\nprojects = ["atlas"]\n', ['workspace', 'project'])
			).toEqual([]);
		});

		it('warns INSTANCE_SPACE_UNLISTED for a pinned space with no `projects`: workspace-level calls are unpinned (phase 6, 8.3)', async () => {
			expect(
				await warned('audience = "person"\nspace = { atlas = "main" }\n', ['workspace', 'project'])
			).toEqual([['INSTANCE_SPACE_UNLISTED', 'apps.work.space']]);
			expect(
				await warned('audience = "person"\nprojects = ["atlas"]\nspace = { atlas = "main" }\n', [
					'workspace',
					'project',
				])
			).toEqual([]);
		});
	});

	const refusalCodes = async (toml: string, packages: Record<string, unknown>) => {
		const { instanceRefusals, refusals } = await analyzeDeployment(
			(await layout(toml, packages)).config
		);
		return [...refusals, ...instanceRefusals].map(({ code }) => code);
	};

	it('fails where a write only warns', async () => {
		const paths = await layout(
			'deployment_version = 1\n\n[apps.gone]\napp = "gone"\npackage = "gone"\n'
		);
		const { code, result } = await check(paths);
		expect(code).toBe(1);
		expect(result.error.code).toBe('APP_PACKAGE_UNAVAILABLE');
		expect((await write_(paths)).ok).toBe(true);
	});

	it("G2: refuses a package whose project summary breaks ui.project_summary's rule, as the kernel would", async () => {
		const summarized = (levels: string[]) =>
			nativePackage('hello', {
				manifest_version: 2,
				app: { scope_levels: levels },
				commands: [
					{
						name: 'hello-count',
						description: 'Count the names greeted.',
						effects: ['inspect'],
						input_schema: { type: 'object', properties: {}, additionalProperties: false },
					},
				],
				ui: { project_summary: { command: 'hello-count' } },
			});
		const file = 'deployment_version = 1\n\n[apps.hello]\napp = "hello"\npackage = "p"\n';
		expect(await refusalCodes(file, { p: summarized(['project']) })).toEqual([]);
		const { instanceRefusals } = await analyzeDeployment(
			(await layout(file, { p: summarized(['workspace']) })).config
		);
		expect(instanceRefusals.map(({ code, key }) => [code, key])).toEqual([
			['MANIFEST_SUMMARY_INVALID', 'apps.hello: ui.project_summary'],
		]);
	});

	it('refuses a package holding another app', async () => {
		expect(
			await refusalCodes('deployment_version = 1\n\n[apps.hello]\napp = "hello"\npackage = "p"\n', {
				p: nativePackage('other'),
			})
		).toEqual(['DEPLOYMENT_APP_MISMATCH']);
	});

	it('wants a sandbox for a view, and only for a view', async () => {
		const file = 'deployment_version = 1\n\n[apps.board]\napp = "board"\npackage = "p"\n';
		expect(await refusalCodes(file, { p: viewPackage('board') })).toEqual([
			'VIEW_SANDBOX_ORIGIN_INVALID',
		]);
		expect(
			await refusalCodes(file.replaceAll('board', 'hello'), { p: nativePackage('hello') })
		).toEqual([]);
	});

	it('P5-C4: wants a sandbox for the copilot off the desktop, even with no view app (10.2.2)', async () => {
		const copilot =
			'\n[copilot]\n\n[[copilot.providers]]\nid = "scripted"\nkind = "test"\nmodel = "script"\n';
		for (const kind of ['static', 'hosted']) {
			const file = `deployment_version = 4\n\n[host]\nkind = "${kind}"\n\n[apps]\n${copilot}`;
			expect(await refusalCodes(file, {}), kind).toEqual(['VIEW_SANDBOX_ORIGIN_INVALID']);
			expect(
				await refusalCodes(`${file}\n[sandbox]\norigin = "https://loam-sandbox.example.net"\n`, {}),
				kind
			).toEqual([]);
		}
		expect(
			await refusalCodes(`deployment_version = 4\n\n[host]\nkind = "static"\n\n[apps]\n`, {})
		).toEqual([]);
	});

	it('wants an audience of a mounted package, and refuses mounted keys on another', async () => {
		expect(
			await refusalCodes(
				`deployment_version = 1\n\n[apps.umbel]\napp = "umbel"\npackage = "p"\nurl = "${URL_SECRET}"\n`,
				{ p: mountedPackage('umbel') }
			)
		).toContain('DEPLOYMENT_AUDIENCE_REQUIRED');
		expect(
			await refusalCodes(
				'deployment_version = 1\n\n[apps.work]\napp = "hello"\npackage = "p"\nprefix = "work"\naudience = "person"\n',
				{ p: nativePackage('hello') }
			)
		).toContain('DEPLOYMENT_INSTANCE_MISMATCH');
	});

	it('checks the keys of the transport the manifest defaults', async () => {
		const mounted = (extra: string, transport: string) =>
			refusalCodes(
				`deployment_version = 1\n\n[apps.work]\napp = "umbel"\npackage = "p"\naudience = "person"\n${extra}`,
				{ p: mountedPackage('umbel', transport) }
			);
		expect(await mounted('', 'http')).toEqual(['DEPLOYMENT_TRANSPORT_KEYS']);
		expect(await mounted(`url = "${URL_SECRET}"\n`, 'http')).toEqual([]);
		expect(await mounted('', 'stdio')).toEqual(['DEPLOYMENT_TRANSPORT_KEYS']);
		expect(await mounted('command = ["umbel"]\n', 'stdio')).toEqual([]);
		expect(await mounted(`command = ["umbel"]\nurl = "${URL_SECRET}"\n`, 'stdio')).toContain(
			'DEPLOYMENT_TRANSPORT_KEYS'
		);
		expect(await mounted('command = ["umbel"]\n', 'http')).toContain('DEPLOYMENT_TRANSPORT_KEYS');
		const team = await refusalCodes(
			'deployment_version = 1\n\n[apps.work]\napp = "umbel"\npackage = "p"\naudience = "team"\ncommand = ["umbel"]\n',
			{ p: mountedPackage('umbel', 'stdio') }
		);
		// The file alone can say this one, whichever transport the manifest defaults.
		expect(team).toEqual(['DEPLOYMENT_TEAM_NEEDS_HTTP']);
	});

	it('checks config against the schema, naming no value', async () => {
		const withSchema = nativePackage('hello', {
			config: {
				schema: {
					type: 'object',
					properties: { default_name: { type: 'string' } },
					required: ['default_name'],
					additionalProperties: false,
				},
			},
		});
		const file = (config: string) =>
			`deployment_version = 1\n\n[apps.hello]\napp = "hello"\npackage = "p"\n${config}`;
		expect(
			await refusalCodes(file('config = { default_name = "friend" }\n'), { p: withSchema })
		).toEqual([]);
		expect(await refusalCodes(file(''), { p: withSchema })).toEqual(['APP_CONFIG_INVALID']);
		expect(await refusalCodes(file('config = { a = 1 }\n'), { p: nativePackage('hello') })).toEqual(
			['APP_CONFIG_INVALID']
		);
		const { instanceRefusals } = await analyzeDeployment(
			(await layout(file('config = { default_name = 12345 }\n'), { p: withSchema })).config
		);
		expect(instanceRefusals[0]?.message).not.toContain('12345');
	});

	describe('prefixes (D66)', () => {
		const two = (first: string, second: string) => `deployment_version = 1

[apps.work]
app = "umbel"
package = "p"
audience = "person"
url = "${URL_SECRET}"
${first}

[apps.home]
app = "umbel"
package = "p"
audience = "person"
url = "${URL_SECRET}"
${second}
`;
		const packages = { p: mountedPackage('umbel') };

		it('defaults the first instance to the manifest and wants a name of the next', async () => {
			const { instanceRefusals, instances } = await analyzeDeployment(
				(await layout(two('', ''), packages)).config
			);
			expect(instances[0]?.prefix).toBe('umbel');
			expect(instanceRefusals.map(({ code, key }) => [code, key])).toEqual([
				['INSTANCE_PREFIX_REQUIRED', 'apps.home.prefix'],
			]);
			// With none to give, the kernel refuses it at load.
			const paths = await layout(two('', ''), packages);
			const written = await write_(paths);
			expect(written.ok && written.projection.apps[1]?.prefix).toBeUndefined();
		});

		it('refuses the same prefix twice, with the exact message', async () => {
			const { instanceRefusals } = await analyzeDeployment(
				(await layout(two('prefix = "umbel"', 'prefix = "umbel"'), packages)).config
			);
			expect(instanceRefusals[0]).toMatchObject({
				code: 'INSTANCE_PREFIX_CONFLICT',
				message:
					'Command prefix `umbel` is already used by instance `work`; choose another prefix for `home`.',
			});
		});

		it('refuses a shell domain, and an app id already held', async () => {
			const shell = await refusalCodes(two('prefix = "layout"', 'prefix = "home"'), packages);
			expect(shell).toEqual(['INSTANCE_PREFIX_CONFLICT']);
			const held = await refusalCodes(
				`deployment_version = 1

[apps.hello]
app = "hello"
package = "native"

[apps.work]
app = "umbel"
package = "p"
prefix = "hello"
audience = "person"
url = "${URL_SECRET}"
`,
				{ ...packages, native: nativePackage('hello') }
			);
			expect(held).toEqual(['INSTANCE_PREFIX_CONFLICT']);
		});

		it('refuses the later of an app and a prefix that share a domain', async () => {
			expect(
				await refusalCodes(
					`deployment_version = 1

[apps.work]
app = "umbel"
package = "p"
prefix = "hello"
audience = "person"
url = "${URL_SECRET}"

[apps.hello]
app = "hello"
package = "native"
`,
					{ ...packages, native: nativePackage('hello') }
				)
			).toEqual(['APP_DOMAIN_CONFLICT']);
		});
	});

	it('takes a mounted app with its own id as its prefix', async () => {
		expect(
			await refusalCodes(
				`deployment_version = 1\n\n[apps.umbel]\napp = "umbel"\npackage = "p"\naudience = "person"\nurl = "${URL_SECRET}"\n`,
				{ p: mountedPackage('umbel') }
			)
		).toEqual([]);
	});

	it('carries a package warning without failing', async () => {
		const paths = await layout(
			'deployment_version = 1\n\n[apps.hello]\napp = "hello"\npackage = "p"\n',
			{
				p: nativePackage('hello', {
					commands: [
						{
							name: 'hello-list',
							description: 'List the names greeted, as a sidebar list.',
							effects: ['inspect'],
							input_schema: { type: 'object' },
							requires: ['hello-nothing'],
						},
					],
				}),
			}
		);
		const { code, result } = await check(paths);
		expect(code).toBe(0);
		expect(result.data.warnings[0].code).toBe('MANIFEST_REQUIRES_UNKNOWN');
	});
});

describe('P6-E1: deployment write --host, through the bin (phase 6 specification, 3.3)', () => {
	const FOUR = 'deployment_version = 4\napps = {}\n\n[workspace]\nid = "acme"\n';
	const withHost = (kind: string) =>
		`deployment_version = 4\n\n[workspace]\nid = "acme"\n\n[host]\nkind = "${kind}"\n\n[apps]\n`;

	it('P6-E1: `--host` against the file is DEPLOYMENT_HOST_MISMATCH through the CLI, and nothing is written', async () => {
		const declared = await layout(withHost('static'));
		let text = '';
		const code = await runCli(
			[
				'deployment',
				'write',
				'--config',
				declared.config,
				'--dist',
				declared.dist,
				'--out',
				declared.out,
				'--host',
				'hosted',
			],
			{ stdout: (chunk) => (text += chunk) }
		);
		expect(code).toBe(1);
		expect(JSON.parse(text).error).toMatchObject({ code: 'DEPLOYMENT_HOST_MISMATCH' });
		expect(JSON.parse(text).error.suggestion).toBeTruthy();
		expect(existsSync(declared.out)).toBe(false);
	});

	it('P6-E1: `--host` takes only the three kinds', async () => {
		const paths = await layout(FOUR);
		let text = '';
		const code = await runCli(
			[
				'deployment',
				'write',
				'--config',
				paths.config,
				'--dist',
				paths.dist,
				'--out',
				paths.out,
				'--host',
				'cloud',
			],
			{ stdout: (chunk) => (text += chunk) }
		);
		expect(code).toBe(1);
		expect(JSON.parse(text).error.code).toBe('CLI_USAGE');
	});

	it('`deployment check --discover` refuses held commands lacking a preview (#3583)', async () => {
		const server = createServer(async (req, res) => {
			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(chunk as Buffer);
			const msg = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
				id: number;
				method: string;
				params?: { name?: string };
			};
			let result: unknown;
			if (msg.method === 'server/discover') {
				result = { supportedVersions: ['2026-07-28'] };
			} else if (msg.method === 'tools/call' && msg.params?.name === 'afd-help') {
				result = {
					structuredContent: {
						success: true,
						data: { commands: [{ name: 'draft-show' }, { name: 'draft-send' }, { name: 'wipe' }] },
					},
				};
			} else if (msg.method === 'tools/call' && msg.params?.name === 'afd-detail') {
				result = {
					structuredContent: {
						success: true,
						data: [
							{
								name: 'draft-show',
								mutation: false,
								inputSchema: { type: 'object', properties: { draft: { type: 'string' } } },
							},
							{
								name: 'draft-send',
								mutation: true,
								approval: 'required',
								inputSchema: { type: 'object', properties: { draft: { type: 'string' } } },
							},
							{
								name: 'wipe',
								mutation: true,
								approval: 'required',
								inputSchema: { type: 'object', properties: { all: { type: 'boolean' } } },
							},
						],
					},
				};
			}
			res.writeHead(200, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		try {
			const address = server.address();
			if (!address || typeof address === 'string') throw new Error('no port');
			const url = `http://127.0.0.1:${address.port}/mcp`;
			const paths = await layout(
				`deployment_version = 4

[apps.mail]
app = "mailfix"
package = "mailfix"
prefix = "mailfix"
audience = "person"
transport = "http"
url = "${url}"
bearer_env = "LOAM_TEST_TOKEN"
approvals = "shell"

[apps.mail.commands."mailfix-draft-send"]
expose = { agent = true }
preview = { command = "mailfix-draft-show", input = ["draft"] }
`,
				{ mailfix: mountedPackage('mailfix') }
			);
			// Without --discover, static check passes (no network).
			let staticOut = '';
			const staticCode = await runCli(['deployment', 'check', paths.config], {
				stdout: (chunk) => (staticOut += chunk),
			});
			expect(staticCode).toBe(0);
			expect(JSON.parse(staticOut).success).toBe(true);

			// With --discover, held command `mailfix-wipe` lacking a preview is refused.
			let discoverOut = '';
			const discoverCode = await runCli(['deployment', 'check', paths.config, '--discover'], {
				stdout: (chunk) => (discoverOut += chunk),
			});
			expect(discoverCode).toBe(1);
			expect(discoverOut).not.toContain(TOKEN);
			expect(discoverOut).not.toContain(url);
			const parsed = JSON.parse(discoverOut);
			expect(parsed.error.code).toBe('INSTANCE_APPROVAL_UNRELEASED');
			expect(parsed.error.details.refusals[0].key).toBe('apps.mail.commands["mailfix-wipe"]');
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});

	it.each(['static', 'hosted', 'desktop'] as const)(
		'`deployment write --host %s` refuses a mount bearer over plain http to a non-loopback host (#3862)',
		async (kind) => {
			const badUrl = 'http://remote.example/mcp';
			const paths = await layout(
				`deployment_version = 4

[apps.work]
app = "umbel"
package = "umbel"
prefix = "work"
audience = "person"
transport = "http"
url = "${badUrl}"
bearer_env = "LOAM_TEST_TOKEN"
`,
				{ umbel: mountedPackage('umbel') }
			);
			const mountsOut = join(paths.root, 'private/mounts.json');
			let out = '';
			const code = await runCli(
				[
					'deployment',
					'write',
					'--config',
					paths.config,
					'--dist',
					paths.dist,
					'--out',
					paths.out,
					'--host',
					kind,
					...(kind !== 'hosted' ? ['--mounts-out', mountsOut] : []),
				],
				{ stdout: (chunk) => (out += chunk) }
			);
			expect(code).toBe(1);
			expect(out).not.toContain(TOKEN);
			expect(out).not.toContain(badUrl);
			const parsed = JSON.parse(out);
			expect(parsed.success).toBe(false);
			expect(parsed.error.code).toBe('DEPLOYMENT_URL_INVALID');
			expect(existsSync(paths.out)).toBe(false);
			expect(existsSync(mountsOut)).toBe(false);
		}
	);

	it('P8-S2: `deployment write --host hosted` requires `--skills-out` when an app declares skills and writes them privately when supplied', async () => {
		const paths = await layout(
			`deployment_version = 4

[workspace]
id = "acme"

[host]
kind = "hosted"

[identity]
mode = "provider"
organization = "acme"

[apps.hello]
app = "hello"
package = "hello"
`,
			{
				hello: nativePackage('hello', {
					manifest_version: 5,
					afd_contract: '1.0',
					skills: [{ name: 'hello-guide', path: 'skills/hello-guide' }],
				}),
			}
		);
		await write(
			paths.root,
			'deploy/hello/skills/hello-guide/SKILL.md',
			'---\nname: hello-guide\ndescription: Guide for hello.\n---\n\n# Hello\n'
		);

		// Without --skills-out: refuses fail-closed instead of silently discarding skills.
		let refusedOut = '';
		const refusedCode = await runCli(
			[
				'deployment',
				'write',
				'--config',
				paths.config,
				'--dist',
				paths.dist,
				'--out',
				paths.out,
				'--host',
				'hosted',
			],
			{ stdout: (chunk) => (refusedOut += chunk) }
		);
		expect(refusedCode).toBe(1);
		expect(JSON.parse(refusedOut).error.code).toBe('DEPLOYMENT_PATH_INVALID');
		expect(existsSync(paths.out)).toBe(false);

		// With --skills-out: writes skills privately and omits them from the public site.
		const skillsOut = join(paths.root, 'private-skills');
		let okOut = '';
		const okCode = await runCli(
			[
				'deployment',
				'write',
				'--config',
				paths.config,
				'--dist',
				paths.dist,
				'--out',
				paths.out,
				'--host',
				'hosted',
				'--skills-out',
				skillsOut,
			],
			{ stdout: (chunk) => (okOut += chunk) }
		);
		expect(okCode, okOut).toBe(0);
		expect(existsSync(join(skillsOut, 'hello/skills/hello-guide/SKILL.md'))).toBe(true);
		expect(existsSync(join(paths.out, 'apps/hello/skills/hello-guide/SKILL.md'))).toBe(false);
	});
});
