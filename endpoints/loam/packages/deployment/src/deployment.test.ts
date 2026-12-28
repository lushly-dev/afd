import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { readDeployment, readProjection } from '@lushly-dev/loam-manifest/validate';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	analyzeDeployment,
	checkedProjection,
	withBasePath,
	withFrameSrc,
	writeDeployment,
} from './deployment.js';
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

/** Every file below `dir`, as text, so a scan misses nothing. */
function servedText(dir: string): string {
	return readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => readFileSync(join(entry.parentPath, entry.name), 'utf8'))
		.join('\n');
}

describe('deployment write', () => {
	it("carries a mounted entry's labels and a command's expose.apps into the projection (phase 5 specification, 5.1, 7.5)", async () => {
		const paths = await layout(
			'deployment_version = 4\n\n[apps.mail]\napp = "mailfix"\npackage = "mailfix"\nprefix = "mailfix"\naudience = "person"\ntransport = "http"\nurl = "http://127.0.0.1:1/mcp"\nlabels = "per-part"\n\n[apps.mail.commands."mailfix-draft-create"]\nexpose = { agent = true, apps = true }\n',
			{ mailfix: mountedPackage('mailfix') }
		);
		const written = await write_(paths);
		expect(written).toMatchObject({ ok: true });
		const projection = JSON.parse(readFileSync(join(paths.out, 'deployment.json'), 'utf8'));
		expect(readProjection(projection).ok).toBe(true);
		expect(projection.apps[0]).toMatchObject({
			instance: 'mail',
			labels: 'per-part',
			commands: { 'mailfix-draft-create': { expose: { agent: true, apps: true } } },
		});
	});

	it('closes a native command to other apps, and refuses a name or an override its package does not have (phase 5 specification, 9.1)', async () => {
		const commands = [
			{
				name: 'tally-get',
				description: 'Read the count.',
				effects: ['plugin-state'],
				input_schema: { type: 'object', properties: {}, additionalProperties: false },
				expose: { apps: true },
			},
		];
		const tally = nativePackage('tally', { manifest_version: 3, commands });
		const file = (name: string, expose: string) =>
			`deployment_version = 4\n\n[apps.tally]\napp = "tally"\npackage = "tally"\n\n[apps.tally.commands."${name}"]\nexpose = { ${expose} }\n`;
		const paths = await layout(file('tally-get', 'apps = false'), { tally });
		const analysis = await analyzeDeployment(paths.config);
		expect([...analysis.refusals, ...analysis.instanceRefusals]).toEqual([]);
		expect(await write_(paths)).toMatchObject({ ok: true });
		const projection = JSON.parse(readFileSync(join(paths.out, 'deployment.json'), 'utf8'));
		expect(readProjection(projection).ok).toBe(true);
		expect(projection.apps[0].commands).toEqual({ 'tally-get': { expose: { apps: false } } });

		const refusals = async (toml: string, packages: Record<string, unknown> = { tally }) => {
			const { refusals, instanceRefusals } = await analyzeDeployment(
				(await layout(toml, packages)).config
			);
			return [...refusals, ...instanceRefusals];
		};
		expect(await refusals(file('tally-gte', 'apps = false'))).toMatchObject([
			{ code: 'DEPLOYMENT_INSTANCE_MISMATCH', key: 'apps.tally.commands' },
		]);
		// Wider than the key allows: named as what it is, with the one form that is accepted, for a view too.
		const view = {
			...viewPackage('tally'),
			manifest_version: 3,
			view: { handlers: 'dist/handlers.html' },
			commands,
		};
		for (const found of [
			await refusals(file('tally-get', 'apps = true')),
			await refusals(file('tally-get', 'apps = false, agent = false')),
			await refusals(`${file('tally-get', 'apps = false')}effects = ["plugin-state"]\n`),
			(await refusals(file('tally-get', 'apps = true'), { tally: view })).filter(
				(each) => each.code !== 'VIEW_SANDBOX_ORIGIN_INVALID'
			),
		]) {
			expect(found).toMatchObject([
				{
					code: 'DEPLOYMENT_INSTANCE_MISMATCH',
					key: 'apps.tally.commands',
					suggestion: expect.stringContaining('expose.apps = false'),
				},
			]);
		}
		expect(
			(await refusals(file('tally-get', 'apps = false'), { tally: view })).map((each) => each.code)
		).toEqual(['VIEW_SANDBOX_ORIGIN_INVALID']);
		// A mounted package is still asked whom it serves, whatever its `commands` say.
		for (const expose of ['apps = true', 'apps = false'])
			expect(
				await refusals(file('tally-get', expose), { tally: mountedPackage('tally') })
			).toContainEqual(
				expect.objectContaining({
					code: 'DEPLOYMENT_AUDIENCE_REQUIRED',
					key: 'apps.tally.audience',
				})
			);
	});

	it("records an entry's kind by a refused manifest's word, else by its mounted keys", async () => {
		const paths = await layout(
			'deployment_version = 4\n\n[apps.work]\napp = "umbel"\npackage = "gone"\naudience = "person"\n\n[apps.hello]\napp = "hello"\npackage = "gone"\n\n[apps.board]\napp = "board"\npackage = "board"\n',
			{ board: { ...viewPackage('board'), unknown: true } }
		);
		expect(await write_(paths)).toMatchObject({ ok: true });
		const { apps } = JSON.parse(readFileSync(join(paths.out, 'deployment.json'), 'utf8'));
		expect(apps.map((each: { boot: { kind: string } }) => each.boot.kind)).toEqual([
			'mounted',
			'native',
			'view',
		]);
	});

	it("carries a mounted entry's approvals and a command's preview into the projection (phase 5 specification, 7.2)", async () => {
		const paths = await layout(
			'deployment_version = 4\n\n[apps.mail]\napp = "mailfix"\npackage = "mailfix"\nprefix = "mailfix"\naudience = "person"\ntransport = "http"\nurl = "http://127.0.0.1:1/mcp"\napprovals = "shell"\n\n[apps.mail.commands."mailfix-draft-send"]\nexpose = { agent = true }\npreview = { command = "mailfix-draft-show", input = ["draft"] }\n',
			{ mailfix: mountedPackage('mailfix') }
		);
		const written = await write_(paths);
		expect(written).toMatchObject({ ok: true });
		const projection = JSON.parse(readFileSync(join(paths.out, 'deployment.json'), 'utf8'));
		expect(readProjection(projection).ok).toBe(true);
		expect(projection.apps[0]).toMatchObject({
			instance: 'mail',
			approvals: 'shell',
			commands: {
				'mailfix-draft-send': { preview: { command: 'mailfix-draft-show', input: ['draft'] } },
			},
		});
	});

	it('`deployment check` refuses approvals = "shell" with no command naming a preview, and says how (P5-A6)', async () => {
		const paths = await layout(
			'deployment_version = 4\n\n[apps.mail]\napp = "mailfix"\npackage = "mailfix"\nprefix = "mailfix"\naudience = "person"\ntransport = "http"\nurl = "http://127.0.0.1:1/mcp"\napprovals = "shell"\n\n[apps.mail.commands."mailfix-draft-send"]\nexpose = { agent = true }\n',
			{ mailfix: mountedPackage('mailfix') }
		);
		const analysis = await analyzeDeployment(paths.config);
		const refusal = analysis.refusals.find((each) => each.code === 'DEPLOYMENT_PREVIEW_REQUIRED');
		expect(refusal).toMatchObject({ key: 'apps.mail.approvals' });
		expect(refusal?.suggestion).toContain('preview');
		expect(await write_(paths)).toMatchObject({ ok: false });
	});

	it('writes the projection of the specification', async () => {
		const paths = await layout(SPEC_FILE, SPEC_PACKAGES);
		const written = await write_(paths);
		expect(written).toMatchObject({ ok: true });
		if (!written.ok) return;
		const projection = JSON.parse(readFileSync(join(paths.out, 'deployment.json'), 'utf8'));
		expect(readProjection(projection).ok).toBe(true);
		const boot = (extra: object) => ({
			title: 'An app',
			kind: 'native',
			icon: 'system/folder',
			order: 100,
			scope_levels: ['workspace'],
			rail: true,
			parts: [],
			layout: {},
			refusal: null,
			...extra,
		});
		expect(projection).toEqual({
			deployment_version: 2,
			generation: expect.stringMatching(/^sha256-[0-9a-f]{64}$/),
			workspace: { id: 'personal', name: 'Personal' },
			sandbox_origin: 'https://sandbox.example.com',
			apps: [
				{
					instance: 'hello',
					app: 'hello',
					package: 'apps/hello/',
					order: 10,
					boot: boot({ order: 10 }),
				},
				{ instance: 'board', app: 'board', package: 'apps/board/', boot: boot({ kind: 'view' }) },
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
					commands: {
						'work-event-ack': { expose: { palette: true }, effects: ['plugin-state'] },
					},
					// An instance with `projects` serves only those projects (9.1).
					boot: boot({ kind: 'mounted', title: 'Work knowledge', scope_levels: ['project'] }),
				},
				{
					instance: 'home',
					app: 'umbel',
					package: 'apps/home/',
					prefix: 'home',
					audience: 'person',
					transport: 'stdio',
					boot: boot({ kind: 'mounted' }),
				},
			],
		});
		expect(written.mounts).toEqual([{ instance: 'work', url: URL_SECRET, bearer: TOKEN }]);
		// The umbel package names no levels, so the workspace's alone, and `projects` overrides them (9.1).
		expect(written.warnings.map(({ code, key }) => [code, key])).toEqual([
			['INSTANCE_LEVELS_OVERRIDDEN', 'apps.work.projects'],
		]);
		expect(existsSync(join(paths.out, 'assets/app.js'))).toBe(true);
		expect(existsSync(join(paths.out, 'apps/hello/dist/native.js'))).toBe(true);
		expect(existsSync(join(paths.out, 'apps/home/app-manifest.json'))).toBe(true);
	});

	it('serves no location, credential or command line', async () => {
		const paths = await layout(SPEC_FILE, SPEC_PACKAGES);
		await write_(paths);
		const served = servedText(paths.out);
		expect(served).not.toContain(TOKEN);
		expect(served).not.toContain(URL_SECRET);
		expect(served).not.toContain(COMMAND_SECRET);
		expect(served).not.toContain('LOAM_TEST_TOKEN');
	});

	it('P7-A4: sets frame-src to the sandbox origin whenever the deployment sets one, with a view listed or none (phase 7, step 6)', async () => {
		const withView = await layout(SPEC_FILE, SPEC_PACKAGES);
		await write_(withView);
		const page = readFileSync(join(withView.out, 'index.html'), 'utf8');
		expect(page).toContain(
			"connect-src 'self'; frame-src https://sandbox.example.com; object-src 'none'"
		);

		const noView = await layout(
			`deployment_version = 1

[sandbox]
origin = "https://sandbox.example.com"

[apps.hello]
app = "hello"
package = "hello"
`,
			{ hello: nativePackage('hello') }
		);
		await write_(noView);
		// The builder opens a draft as a worker app in any shell, so the renderer frame's origin is framed even here.
		expect(readFileSync(join(noView.out, 'index.html'), 'utf8')).toContain(
			'frame-src https://sandbox.example.com;'
		);

		// No sandbox origin, nothing to frame: `'none'`, and worker apps are unavailable.
		const noSandbox = await layout(
			'deployment_version = 1\n\n[apps.hello]\napp = "hello"\npackage = "hello"\n',
			{ hello: nativePackage('hello') }
		);
		await write_(noSandbox);
		expect(readFileSync(join(noSandbox.out, 'index.html'), 'utf8')).toContain("frame-src 'none'");
	});

	it('P7-A4: sets frame-src to the sandbox origin for a mounted entry, whether or not it lets its views render (D169; phase 7, step 6)', async () => {
		const mounted = (views: string) =>
			layout(
				`deployment_version = 4\n\n[sandbox]\norigin = "https://sandbox.example.com"\n\n[apps.mail]\napp = "mailfix"\npackage = "mailfix"\nprefix = "mailfix"\naudience = "person"\ntransport = "http"\nurl = "http://127.0.0.1:1/mcp"\n${views}`,
				{ mailfix: mountedPackage('mailfix') }
			);
		const opted = await mounted('views = true\n');
		expect(await write_(opted)).toMatchObject({ ok: true });
		expect(readFileSync(join(opted.out, 'index.html'), 'utf8')).toContain(
			'frame-src https://sandbox.example.com;'
		);
		const not = await mounted('');
		expect(await write_(not)).toMatchObject({ ok: true });
		expect(readFileSync(join(not.out, 'index.html'), 'utf8')).toContain(
			'frame-src https://sandbox.example.com;'
		);
	});

	it("writes the site with the sandbox origin it is given, in the projection and frame-src, the file's own replaced", async () => {
		const paths = await layout(SPEC_FILE, SPEC_PACKAGES);
		const written = await writeDeployment({
			config: paths.config,
			dist: paths.dist,
			out: paths.out,
			sandboxOrigin: 'https://127.0.0.1:8444',
		});
		expect(written.ok).toBe(true);
		const page = readFileSync(join(paths.out, 'index.html'), 'utf8');
		expect(page).toContain("frame-src https://127.0.0.1:8444; object-src 'none'");
		expect(page).not.toContain('sandbox.example.com');
		expect(
			JSON.parse(readFileSync(join(paths.out, 'deployment.json'), 'utf8')).sandbox_origin
		).toBe('https://127.0.0.1:8444');
		const refused = await writeDeployment({
			config: paths.config,
			dist: paths.dist,
			out: paths.out,
			sandboxOrigin: 'https://127.0.0.1:8444/path',
		});
		expect(refused.ok).toBe(false);
	});

	it('carries a refused or missing package, warning of each, so the rail can show it', async () => {
		const paths = await layout(
			`deployment_version = 1

[apps.bad]
app = "bad"
package = "bad"

[apps.gone]
app = "gone"
package = "gone"

[apps.broken]
app = "broken"
package = "broken"
`,
			{ bad: { ...nativePackage('bad'), ui: { surfaces: { tray: {} } } } }
		);
		await write(paths.root, 'deploy/broken/app-manifest.json', 'not json');
		const written = await write_(paths);
		expect(written.ok).toBe(true);
		if (!written.ok) return;
		const codes = written.warnings.map(({ code }) => code);
		expect(codes).toContain('MANIFEST_UNKNOWN_SURFACE');
		expect(codes.filter((code) => code === 'APP_PACKAGE_UNAVAILABLE')).toHaveLength(2);
		expect(written.projection.apps.map(({ instance }) => instance)).toEqual([
			'bad',
			'gone',
			'broken',
		]);
		// The raw manifest travels, which is how E7 reaches a browser.
		expect(existsSync(join(paths.out, 'apps/bad/app-manifest.json'))).toBe(true);
		expect(readProjection(written.projection).ok).toBe(true);
	});

	it('writes a version 3 file as a version 3 projection, with the identity and no secret (phase 3, 2.2)', async () => {
		const paths = await layout(
			'deployment_version = 3\napps = {}\n\n[workspace]\nid = "acme"\n\n[identity]\nmode = "provider"\nprovider = "better-auth"\norganization = "acme"\nmethods = ["passkey", "password"]\n'
		);
		const written = await write_(paths);
		expect(written.ok, JSON.stringify(written)).toBe(true);
		if (!written.ok) return;
		expect(written.projection.deployment_version).toBe(3);
		expect(written.projection.identity).toEqual({
			mode: 'provider',
			organization: 'acme',
			path: 'api/auth',
			methods: ['passkey', 'password'],
		});
		expect(readProjection(written.projection).ok).toBe(true);
		const served = JSON.parse(await readFile(join(paths.out, 'deployment.json'), 'utf8'));
		expect(served.identity).toEqual(written.projection.identity);
		// A version 2 file stays version 2, with no identity: phase 2's projections are unchanged.
		const v2 = await layout('deployment_version = 2\napps = {}\n');
		const second = await write_(v2);
		expect(second.ok && [second.projection.deployment_version, second.projection.identity]).toEqual(
			[2, undefined]
		);
	});

	it('stops a `provider` deployment with a mounted `stdio` instance (D95)', async () => {
		const paths = await layout(
			'deployment_version = 3\n\n[identity]\nmode = "provider"\norganization = "acme"\n\n[apps.home]\napp = "umbel"\npackage = "umbel"\nprefix = "home"\naudience = "person"\ntransport = "stdio"\ncommand = ["umbel"]\n'
		);
		const written = await write_(paths);
		expect(written.ok === false && written.refusals.map((refusal) => refusal.code)).toEqual([
			'DEPLOYMENT_STDIO_TEAM',
		]);
		expect(existsSync(paths.out)).toBe(false);
	});

	it('stops on what makes the file unreadable, leaving the output alone', async () => {
		// Version 3 is read from phase 3, version 4 from phase 6, and version 5 from phase 5 (agent packs); 6 is not.
		const paths = await layout('deployment_version = 6\napps = {}\n');
		const written = await write_(paths);
		expect(written).toMatchObject({ ok: false });
		expect(written.ok === false && written.refusals[0]?.code).toBe(
			'DEPLOYMENT_VERSION_UNSUPPORTED'
		);
		expect(existsSync(paths.out)).toBe(false);
	});

	it.each([
		['an unset variable', 'bearer_env = "LOAM_TEST_UNSET"'],
		['a missing file', 'bearer_file = "gone.token"'],
		['an empty file', 'bearer_file = "empty.token"'],
	])('stops on a credential that cannot be read: %s', async (_name, line) => {
		const paths = await layout(
			`deployment_version = 1

[apps.work]
app = "umbel"
package = "umbel"
audience = "person"
url = "${URL_SECRET}"
${line}
`,
			{ umbel: mountedPackage('umbel') }
		);
		await write(paths.root, 'deploy/empty.token', '\n');
		const written = await write_(paths);
		expect(written.ok === false && written.refusals[0]?.code).toBe(
			'DEPLOYMENT_CREDENTIAL_UNREADABLE'
		);
		expect(existsSync(paths.out)).toBe(false);
	});

	it('reads a token from a file relative to the deployment file, trimmed', async () => {
		const paths = await layout(
			`deployment_version = 1

[apps.work]
app = "umbel"
package = "umbel"
audience = "person"
url = "${URL_SECRET}"
bearer_file = "keys/http.token"
`,
			{ umbel: mountedPackage('umbel') }
		);
		await write(paths.root, 'deploy/keys/http.token', `${TOKEN}\n`);
		const written = await write_(paths);
		expect(written.ok && written.mounts).toEqual([
			{ instance: 'work', url: URL_SECRET, bearer: TOKEN },
		]);
		expect(servedText(paths.out)).not.toContain(TOKEN);
	});

	it('writes `mounts` only where asked, mode 0600, replacing a looser file', async () => {
		const paths = await layout(SPEC_FILE, SPEC_PACKAGES);
		const mountsOut = join(paths.root, 'private/mounts.json');
		await write(paths.root, 'private/mounts.json', 'old');
		await write_(paths, mountsOut);
		expect(JSON.parse(readFileSync(mountsOut, 'utf8')).mounts[0].bearer).toBe(TOKEN);
		// Windows has no POSIX mode bits: chmod only sets or clears the read-only flag.
		if (process.platform !== 'win32') expect(statSync(mountsOut).mode & 0o777).toBe(0o600);
	});

	it('refuses `--mounts-out` inside anything served', async () => {
		const paths = await layout(SPEC_FILE, SPEC_PACKAGES);
		for (const mountsOut of [
			join(paths.out, 'mounts.json'),
			join(paths.dist, 'mounts.json'),
			join(paths.root, 'deploy/umbel/mounts.json'),
		]) {
			const written = await write_(paths, mountsOut);
			expect(written.ok === false && written.refusals[0]?.key).toBe('--mounts-out');
		}
		expect(existsSync(paths.out)).toBe(false);
	});

	it('refuses an `--out` that overlaps what it reads, or holds other files', async () => {
		const paths = await layout(SPEC_FILE, SPEC_PACKAGES);
		for (const out of [
			paths.dist,
			join(paths.dist, 'out'),
			paths.root,
			join(paths.root, 'deploy'),
			join(paths.root, 'deploy/umbel/out'),
		]) {
			const written = await writeDeployment({ config: paths.config, dist: paths.dist, out });
			expect(written.ok === false && written.refusals[0]?.key, out).toBe('--out');
		}
		const other = join(paths.root, 'other');
		await write(paths.root, 'other/keep.txt', 'mine');
		const held = await writeDeployment({ config: paths.config, dist: paths.dist, out: other });
		expect(held.ok).toBe(false);
		expect(existsSync(join(other, 'keep.txt'))).toBe(true);
	});

	it('replaces an earlier deployment', async () => {
		const paths = await layout(SPEC_FILE, SPEC_PACKAGES);
		await write_(paths);
		await write(paths.out, 'stale.js', 'old');
		expect((await write_(paths)).ok).toBe(true);
		expect(existsSync(join(paths.out, 'stale.js'))).toBe(false);
	});

	it('refuses a dist that is not a built host', async () => {
		const paths = await layout(SPEC_FILE, SPEC_PACKAGES);
		const empty = await temporaryDirectory();
		const none = await writeDeployment({ config: paths.config, dist: empty, out: paths.out });
		expect(none.ok === false && none.refusals[0]?.key).toBe('--dist');
		await write(empty, 'index.html', '<html></html>');
		const bare = await writeDeployment({ config: paths.config, dist: empty, out: paths.out });
		expect(bare.ok === false && bare.refusals[0]?.message).toMatch(/Content-Security-Policy/);
	});

	it('does not copy a link leaving a package', async () => {
		const paths = await layout(
			'deployment_version = 1\n\n[apps.hello]\napp = "hello"\npackage = "hello"\n',
			{ hello: nativePackage('hello') }
		);
		await write(paths.root, 'secret.txt', 'hunter2');
		await symlink(join(paths.root, 'secret.txt'), join(paths.root, 'deploy/hello/secret.txt'));
		const written = await write_(paths);
		expect(written.ok && written.warnings.map(({ code }) => code)).toEqual([
			'APP_PACKAGE_LINK_SKIPPED',
		]);
		expect(existsSync(join(paths.out, 'apps/hello/secret.txt'))).toBe(false);
		expect(servedText(paths.out)).not.toContain('hunter2');
	});
});

describe('what must not be served or destroyed', () => {
	const MOUNTED = `deployment_version = 1

[apps.work]
app = "umbel"
package = "umbel"
audience = "person"
url = "${URL_SECRET}"
bearer_file = "keys/http.token"
`;

	const mounted = async (): Promise<Layout> => {
		const paths = await layout(MOUNTED, { umbel: mountedPackage('umbel') });
		await write(paths.root, 'deploy/keys/http.token', `${TOKEN}\n`);
		return paths;
	};

	it('refuses a package holding the deployment file or a credential, in a check and a write', async () => {
		const paths = await layout(
			`deployment_version = 1

[apps.work]
app = "umbel"
package = "."
audience = "person"
url = "${URL_SECRET}"
bearer_file = "http.token"
`
		);
		await write(paths.root, 'deploy/app-manifest.json', JSON.stringify(mountedPackage('umbel')));
		await write(paths.root, 'deploy/http.token', TOKEN);
		const { refusals } = await analyzeDeployment(paths.config);
		expect(refusals.map(({ code, key }) => [code, key])).toEqual([
			['DEPLOYMENT_PATH_INVALID', 'apps.work.package'],
		]);
		const written = await write_(paths);
		expect(written.ok).toBe(false);
		expect(existsSync(paths.out)).toBe(false);
	});

	it('refuses a dist holding a credential', async () => {
		const paths = await layout(MOUNTED.replace('keys/http.token', '../dist/http.token'), {
			umbel: mountedPackage('umbel'),
		});
		await write(paths.root, 'dist/http.token', TOKEN);
		const written = await write_(paths);
		expect(written.ok === false && written.refusals[0]?.key).toBe('--dist');
		expect(existsSync(paths.out)).toBe(false);
	});

	it('refuses an --out holding a credential, and keeps the credential', async () => {
		const paths = await mounted();
		const out = join(paths.root, 'deploy/keys');
		await write(paths.root, 'deploy/keys/.loam-output', 'marked');
		const written = await writeDeployment({ config: paths.config, dist: paths.dist, out });
		expect(written.ok === false && written.refusals[0]?.key).toBe('--out');
		expect(existsSync(join(out, 'http.token'))).toBe(true);
	});

	it('will not let --mounts-out replace the deployment file or a credential', async () => {
		const paths = await mounted();
		for (const mountsOut of [paths.config, join(paths.root, 'deploy/keys/http.token')]) {
			const written = await write_(paths, mountsOut);
			expect(written.ok === false && written.refusals[0]?.key).toBe('--mounts-out');
		}
		expect(readFileSync(join(paths.root, 'deploy/keys/http.token'), 'utf8')).toContain(TOKEN);
	});

	it('refuses --mounts-out through a link in dist, which it would replace in place', async () => {
		const paths = await mounted();
		await mkdir(join(paths.root, 'elsewhere'));
		await symlink(join(paths.root, 'elsewhere/m.json'), join(paths.dist, 'm.json'));
		const written = await write_(paths, join(paths.dist, 'm.json'));
		expect(written.ok === false && written.refusals[0]?.key).toBe('--mounts-out');
	});

	it('does not take a file with a common name as leave to delete a directory', async () => {
		const paths = await mounted();
		const project = join(paths.root, 'project');
		await write(paths.root, 'project/deployment.json', '{}');
		await write(paths.root, 'project/src/important.ts', 'mine');
		const written = await writeDeployment({ config: paths.config, dist: paths.dist, out: project });
		expect(written.ok === false && written.refusals[0]?.key).toBe('--out');
		expect(existsSync(join(project, 'src/important.ts'))).toBe(true);
	});

	it('survives a link loop in a package, skipping it, and only then replaces the output', async () => {
		const paths = await layout(
			'deployment_version = 1\n\n[apps.hello]\napp = "hello"\npackage = "hello"\n',
			{ hello: nativePackage('hello') }
		);
		await symlink('.', join(paths.root, 'deploy/hello/loop'));
		const written = await write_(paths);
		expect(written.ok && written.warnings.map(({ code }) => code)).toEqual([
			'APP_PACKAGE_LINK_SKIPPED',
		]);
		expect(existsSync(join(paths.out, 'apps/hello/app-manifest.json'))).toBe(true);
		expect(existsSync(join(paths.out, 'apps/hello/loop'))).toBe(false);
	});

	it('does not copy what is not a package', async () => {
		const paths = await layout(
			'deployment_version = 1\n\n[apps.hello]\napp = "hello"\npackage = "other"\n'
		);
		await write(paths.root, 'deploy/other/private.txt', 'mine');
		const written = await write_(paths);
		expect(written.ok && written.warnings.map(({ code }) => code)).toEqual([
			'APP_PACKAGE_UNAVAILABLE',
		]);
		expect(existsSync(join(paths.out, 'apps/hello'))).toBe(false);
	});

	it('does not copy a link leaving the host', async () => {
		const paths = await mounted();
		await write(paths.root, 'secret.txt', 'hunter2');
		await symlink(join(paths.root, 'secret.txt'), join(paths.dist, 'leak.txt'));
		const written = await write_(paths);
		expect(written.ok && written.warnings.map(({ key }) => key)).toEqual(['--dist']);
		expect(existsSync(join(paths.out, 'leak.txt'))).toBe(false);
	});
});

describe('the projection refuses what must never reach it (a schema test)', () => {
	const app = { instance: 'home', app: 'umbel', package: 'apps/home/' };
	const base = {
		deployment_version: 2,
		generation: 'test',
		workspace: { id: 'personal', name: 'Personal' },
		sandbox_origin: null,
	};

	it.each(['command', 'cwd', 'url', 'bearer_file', 'bearer_env'])('refuses `%s`', (key) => {
		const checked = checkedProjection({ ...base, apps: [{ ...app, [key]: 'x' }] });
		expect(checked.ok).toBe(false);
		if (!checked.ok) expect(checked.refusals[0]?.code).toBe('DEPLOYMENT_INVALID');
	});

	it('passes a clean one', () => {
		expect(checkedProjection({ ...base, apps: [app] }).ok).toBe(true);
	});
});

describe('deployment write, version 2 (phase 2 specification, 2.2 and 4.2)', () => {
	const HELLO = 'deployment_version = 2\n\n[apps.hello]\napp = "hello"\npackage = "hello"\n';
	const helloWith = (extra: object) => ({
		hello: nativePackage('hello', {
			ui: {
				surfaces: {
					rail: { label: 'Hello there', icon: 'system/document', order: 5 },
					main: { element: 'hello-main' },
					inspector: { element: 'hello-inspector' },
				},
				layout: { inspector: { open: true } },
			},
			app: { scope_levels: ['workspace', 'project'] },
			...extra,
		}),
	});

	it("writes the workspace, and each entry's boot record from its manifest", async () => {
		const paths = await layout(
			`deployment_version = 2\n\n[workspace]\nid = "acme"\n\n[site]\nbase_path = "/loam/"\n\n[apps.hello]\napp = "hello"\npackage = "hello"\n`,
			helloWith({})
		);
		const written = await write_(paths);
		expect(written.ok).toBe(true);
		if (!written.ok) return;
		expect(written.projection.workspace).toEqual({ id: 'acme', name: 'Acme' });
		expect(written.projection.apps[0]?.boot).toEqual({
			title: 'Hello there',
			kind: 'native',
			icon: 'system/document',
			order: 5,
			scope_levels: ['workspace', 'project'],
			rail: true,
			parts: ['inspector'],
			layout: { inspector: { open: true } },
			refusal: null,
		});
	});

	it("P2-E8: writes index.html's asset URLs under base_path, and 404.html as its copy", async () => {
		const page = (assets: string) =>
			`<!doctype html>\n<html><head>\n<meta\n\thttp-equiv="Content-Security-Policy"\n\tcontent="${CSP}"\n/>\n<script type="module" crossorigin src="${assets}index-a1.js"></script>\n<link rel="stylesheet" crossorigin href="${assets}index-b2.css">\n</head><body><a href="./elsewhere">x</a></body></html>`;
		for (const [site, assets] of [
			['', '/assets/'],
			['\n[site]\nbase_path = "/"\n', '/assets/'],
			['\n[site]\nbase_path = "/loam/team-a/"\n', '/loam/team-a/assets/'],
		] as const) {
			const paths = await layout(`${HELLO}${site}`, helloWith({}));
			await write(paths.root, 'dist/index.html', page('./assets/'));
			const written = await write_(paths);
			expect(written.ok).toBe(true);
			const served = readFileSync(join(paths.out, 'index.html'), 'utf8');
			expect(served).toBe(withFrameSrc(page(assets), "'none'"));
			// Only the page's own assets move; every other relative URL stays as it was.
			expect(served).toContain('href="./elsewhere"');
			expect(readFileSync(join(paths.out, '404.html'), 'utf8')).toBe(served);
		}
		// `vite build`'s own `dist` keeps `./`, servable from any directory at its root.
		const paths = await layout(HELLO.replace('= 2', '= 1'), helloWith({}));
		await write(paths.root, 'dist/index.html', page('./assets/'));
		expect((await write_(paths)).ok).toBe(true);
		expect(readFileSync(join(paths.dist, 'index.html'), 'utf8')).toBe(page('./assets/'));
		expect(readFileSync(join(paths.out, 'index.html'), 'utf8')).toBe(
			withFrameSrc(page('/assets/'), "'none'")
		);
	});

	it('P2-E8: refuses a base_path that could leave the origin or climb, before writing', async () => {
		for (const base of [
			'//evil.example/',
			'/loam',
			'loam/',
			'/a/../',
			'/./',
			'/a b/',
			'/%2e%2e/',
			'/a"/',
			'/a\\b/',
			'\\\\evil.example\\',
			'javascript:alert(1)//',
			'/a//b/',
			'/loam//',
		]) {
			const paths = await layout(
				`${HELLO}\n[site]\nbase_path = ${JSON.stringify(base)}\n`,
				helloWith({})
			);
			const written = await write_(paths);
			expect(written.ok, base).toBe(false);
			if (written.ok) continue;
			expect(written.refusals.map((refusal) => refusal.code)).toEqual([
				'DEPLOYMENT_BASE_PATH_INVALID',
			]);
			expect(existsSync(paths.out)).toBe(false);
		}
		expect(withBasePath('<script src="./assets/x.js"></script>', '/loam/')).toBe(
			'<script src="/loam/assets/x.js"></script>'
		);
	});

	it('has a place in the rail for a connected app, as the kernel has (D263, D272)', async () => {
		const boot = async (type: object, surfaces: object = {}, app = 'shelf') => {
			const paths = await layout(
				`deployment_version = 4\n\n[apps.shelf]\napp = "${app}"\npackage = "shelf"\ntransport = "http"\nurl = "https://shelf.example.com/mcp"\naudience = "person"\n`,
				{
					shelf: {
						...mountedPackage('shelf'),
						manifest_version: 5,
						app: { scope_levels: ['project'] },
						ui: {
							documents: [
								{
									id: 'shelf',
									title: 'Clip',
									list: { command: 'clip-list', items: 'clips' },
									...type,
								},
							],
							surfaces,
						},
					},
				}
			);
			const written = await write_(paths);
			expect(written.ok).toBe(true);
			return written.ok ? written.projection.apps[0]?.boot : undefined;
		};
		const create = { create: { command: 'clip-make' } };
		expect(await boot({})).toMatchObject({ kind: 'mounted', refusal: null, rail: true });
		expect(await boot(create)).toMatchObject({ kind: 'mounted', refusal: null, rail: false });
		expect(await boot(create, { rail: { label: 'Shelf' } })).toMatchObject({ rail: true });
		// Refused, its types are in no list, so its place says what is wrong.
		expect(await boot(create, {}, 'other')).toMatchObject({
			refusal: { code: 'DEPLOYMENT_APP_MISMATCH' },
			rail: true,
		});
	});

	it('has one for each instance of a connected app but the one whose types New has a line for (D272)', async () => {
		const rails = async (...entries: string[]) => {
			const paths = await layout(
				`deployment_version = 4\n${['alpha', 'beta']
					.map(
						(instance, at) =>
							`\n[apps.${instance}]\napp = "shelf"\npackage = "shelf"\ntransport = "http"\nurl = "https://shelf.example.com/mcp"\naudience = "person"\n${entries[at] ?? ''}\n`
					)
					.join('')}`,
				{
					shelf: {
						...mountedPackage('shelf'),
						manifest_version: 5,
						app: { scope_levels: ['project'] },
						ui: {
							documents: [
								{
									id: 'shelf',
									title: 'Clip',
									list: { command: 'clip-list', items: 'clips' },
									create: { command: 'clip-make' },
								},
							],
						},
					},
				}
			);
			const written = await write_(paths);
			if (!written.ok) throw new Error(JSON.stringify(written.refusals));
			return written.projection.apps.map(({ instance, boot }) => [instance, boot?.rail]);
		};
		// The first in the rail's order has the type, as in the kernel.
		expect(await rails('prefix = "alpha"', 'prefix = "beta"')).toEqual([
			['alpha', false],
			['beta', true],
		]);
		expect(await rails('prefix = "alpha"', 'prefix = "beta"\norder = 1')).toEqual([
			['alpha', true],
			['beta', false],
		]);
	});

	it("carries a refused package's reason in its boot record, and keeps it listed", async () => {
		const paths = await layout(HELLO, { hello: { manifest_version: 1 } });
		const written = await write_(paths);
		expect(written.ok).toBe(true);
		if (!written.ok) return;
		const boot = written.projection.apps[0]?.boot;
		expect(boot).toMatchObject({ title: 'hello', kind: 'native', rail: true });
		expect(boot?.refusal?.code).toMatch(/^MANIFEST_/);
		expect(Object.keys(boot?.refusal ?? {})).toEqual(['code', 'message', 'suggestion']);
	});

	it("changes the generation with a deployer's entry, and not with a package's display", async () => {
		const generation = async (toml: string, packages: Record<string, object>) => {
			const paths = await layout(toml, packages);
			const written = await write_(paths);
			return written.ok ? written.projection.generation : undefined;
		};
		const first = await generation(HELLO, helloWith({}));
		expect(first).toMatch(/^sha256-[0-9a-f]{64}$/);
		expect(await generation(HELLO, helloWith({}))).toBe(first);
		const relabelled = helloWith({});
		(relabelled.hello as { plugin: { title: string } }).plugin.title = 'Another title';
		expect(await generation(HELLO, relabelled)).toBe(first);
		expect(await generation(`${HELLO}order = 3\n`, helloWith({}))).not.toBe(first);
		expect(
			await generation(HELLO.replace('\n\n', '\n\n[workspace]\nid = "acme"\n\n'), helloWith({}))
		).not.toBe(first);
	});

	it('warns when --out last held another workspace, and writes', async () => {
		const paths = await layout(HELLO, helloWith({}));
		expect((await write_(paths)).warnings).toEqual([]);
		await writeFile(paths.config, HELLO.replace('\n\n', '\n\n[workspace]\nid = "acme"\n\n'));
		const again = await write_(paths);
		expect(again.ok).toBe(true);
		expect(again.warnings.map(({ code, key }) => [code, key])).toEqual([
			['DEPLOYMENT_WORKSPACE_CHANGED', 'workspace.id'],
		]);
		const third = await write_(paths);
		expect(third.warnings).toEqual([]);
	});

	it('refuses a reserved instance and a bad base path, writing nothing', async () => {
		for (const [toml, code] of [
			[HELLO.replaceAll('hello', 'p'), 'DEPLOYMENT_INSTANCE_RESERVED'],
			[`${HELLO}\n[site]\nbase_path = "//evil.example/"\n`, 'DEPLOYMENT_BASE_PATH_INVALID'],
			[HELLO.replace('\n\n', '\n\n[workspace]\nid = "assets"\n\n'), 'DEPLOYMENT_WORKSPACE_INVALID'],
		] as const) {
			const paths = await layout(toml, helloWith({}));
			const written = await write_(paths);
			expect(written.ok === false && written.refusals.map((refusal) => refusal.code)).toEqual([
				code,
			]);
			expect(existsSync(paths.out)).toBe(false);
		}
	});
});

describe('withFrameSrc', () => {
	const page = (policy: string) =>
		`<meta http-equiv="Content-Security-Policy" content="${policy}">`;

	it('replaces an existing directive and changes nothing else', () => {
		expect(
			withFrameSrc(page("default-src 'self'; frame-src 'none'; base-uri 'none'"), 'https://a.b')
		).toBe(page("default-src 'self'; frame-src https://a.b; base-uri 'none'"));
	});

	it('adds the directive where the specification has it, or at the end', () => {
		expect(withFrameSrc(page("connect-src 'self'; object-src 'none'"), "'none'")).toBe(
			page("connect-src 'self'; frame-src 'none'; object-src 'none'")
		);
		expect(withFrameSrc(page("default-src 'self'"), "'none'")).toBe(
			page("default-src 'self'; frame-src 'none'")
		);
	});

	it('finds nothing to change in a page with no policy', () => {
		expect(withFrameSrc('<html></html>', "'none'")).toBeUndefined();
	});
});

describe('readDeployment, the sandbox origin', () => {
	it.each([
		['https://sandbox.example.com', true],
		['http://127.0.0.1:8123', true],
		['https://sandbox.example.com;script-src', false],
		['https://Sandbox.example.com', false],
		['https://a"b', false],
	])('%s: %s', (origin, ok) => {
		expect(readDeployment({ deployment_version: 1, sandbox: { origin }, apps: {} }).ok).toBe(ok);
	});
});

describe('P6-E1: deployment write --host, and the version 4 projection (phase 6 specification, 3.3)', () => {
	const FOUR = 'deployment_version = 4\napps = {}\n\n[workspace]\nid = "acme"\n';
	const withHost = (kind: string) =>
		`deployment_version = 4\n\n[workspace]\nid = "acme"\n\n[host]\nkind = "${kind}"\n\n[apps]\n`;
	const projectionOf = (out: string) =>
		JSON.parse(readFileSync(join(out, 'deployment.json'), 'utf8')) as Record<string, unknown>;

	it('P6-E1: a version 4 file writes `host` and nothing more of it: its kind, and the transport path for the hosted server', async () => {
		const hosted = await layout(withHost('hosted'));
		expect(await write_(hosted)).toMatchObject({ ok: true });
		const projection = projectionOf(hosted.out);
		expect(projection.deployment_version).toBe(4);
		expect(projection.host).toEqual({ kind: 'hosted', kernel: 'api/kernel' });
		const statics = await layout(withHost('static'));
		expect(await write_(statics)).toMatchObject({ ok: true });
		expect(projectionOf(statics.out).host).toEqual({ kind: 'static' });
		expect(readProjection(projectionOf(statics.out)).ok).toBe(true);
	});

	it('P6-E1: `--host` sets the kind when the file names none, and a file before version 4 keeps its projection', async () => {
		const paths = await layout(FOUR);
		expect(await writeDeployment({ ...paths, host: 'hosted' })).toMatchObject({ ok: true });
		expect(projectionOf(paths.out).host).toEqual({ kind: 'hosted', kernel: 'api/kernel' });
		const three = await layout('deployment_version = 3\n\napps = {}\n');
		expect(await writeDeployment({ ...three, host: 'static' })).toMatchObject({ ok: true });
		expect(projectionOf(three.out)).not.toHaveProperty('host');
		expect(projectionOf(three.out).deployment_version).toBe(3);
	});

	it('P6-E1: `--host` against the file is DEPLOYMENT_HOST_MISMATCH, and nothing is written', async () => {
		const declared = await layout(withHost('static'));
		const refused = await writeDeployment({ ...declared, host: 'hosted' });
		expect(refused.ok === false && refused.refusals.map(({ code, key }) => [code, key])).toEqual([
			['DEPLOYMENT_HOST_MISMATCH', 'host.kind'],
		]);
		expect(existsSync(declared.out)).toBe(false);
		// A file before version 4 is for a static host.
		const two = await layout('deployment_version = 2\n\napps = {}\n');
		const older = await writeDeployment({ ...two, host: 'hosted' });
		expect(older.ok === false && older.refusals[0]?.code).toBe('DEPLOYMENT_HOST_MISMATCH');
		expect(older.ok === false && older.refusals[0]?.suggestion).toContain('deployment_version = 4');
	});

	it('P6-E1: a provider deployment for a static host writes, with DEPLOYMENT_PROVIDER_NEEDS_HOST among its warnings', async () => {
		const paths = await layout(
			'deployment_version = 4\n\n[workspace]\nid = "acme"\n\n[identity]\nmode = "provider"\norganization = "acme"\n\n[apps]\n'
		);
		const written = await write_(paths);
		expect(written.ok && written.warnings.map(({ code }) => code)).toContain(
			'DEPLOYMENT_PROVIDER_NEEDS_HOST'
		);
		const hosted = await writeDeployment({ ...paths, host: 'hosted' });
		expect(hosted.ok && hosted.warnings.map(({ code }) => code)).not.toContain(
			'DEPLOYMENT_PROVIDER_NEEDS_HOST'
		);
	});

	it('P6-E1: a provider deployment for the desktop is DEPLOYMENT_DESKTOP_PROVIDER, and nothing is written', async () => {
		const provider = await layout(
			'deployment_version = 4\n\n[workspace]\nid = "acme"\n\n[identity]\nmode = "provider"\norganization = "acme"\n\n[apps]\n'
		);
		const refused = await writeDeployment({ ...provider, host: 'desktop' });
		expect(refused.ok === false && refused.refusals[0]?.code).toBe('DEPLOYMENT_DESKTOP_PROVIDER');
		expect(existsSync(provider.out)).toBe(false);
	});

	const policyOf = (out: string) =>
		/content="([^"]*)"/.exec(readFileSync(join(out, 'index.html'), 'utf8'))?.[1];

	it("P6-E1: --host desktop writes the IPC sources into connect-src and the sandbox scheme's origin into frame-src, and nothing else", async () => {
		const board = () =>
			layout(`${withHost('desktop')}\n[apps.board]\napp = "board"\npackage = "board"\n`, {
				board: viewPackage('board'),
			});
		const linux = await board();
		const linuxWritten = await writeDeployment({ ...linux, platform: 'linux' });
		expect(linuxWritten.ok ? [] : linuxWritten.refusals).toEqual([]);
		const desktopPolicy = (frame: string) =>
			CSP.replace("connect-src 'self'", "connect-src 'self' ipc: http://ipc.localhost").replace(
				"; object-src 'none'",
				`; frame-src ${frame}; object-src 'none'`
			);
		expect(policyOf(linux.out)).toBe(desktopPolicy('loam-sandbox://localhost'));
		const projection = projectionOf(linux.out);
		expect(projection.sandbox_origin).toBe('loam-sandbox://localhost');
		expect(projection.host).toEqual({ kind: 'desktop' });
		expect(readProjection(projection).ok).toBe(true);

		const windows = await board();
		expect(await writeDeployment({ ...windows, platform: 'win32' })).toMatchObject({ ok: true });
		expect(policyOf(windows.out)).toBe(desktopPolicy('http://loam-sandbox.localhost'));

		// No view app, and still the sandbox scheme, which the builder's worker apps are framed from (phase 7, step 6);
		// a static deployment with no sandbox origin frames nothing.
		const bare = await layout(withHost('desktop'));
		expect(await writeDeployment({ ...bare, platform: 'linux' })).toMatchObject({ ok: true });
		expect(policyOf(bare.out)).toBe(desktopPolicy('loam-sandbox://localhost'));
		const statics = await layout(withHost('static'));
		await write_(statics);
		expect(policyOf(statics.out)).toBe(
			CSP.replace("; object-src 'none'", "; frame-src 'none'; object-src 'none'")
		);
	});

	it('P6-E1: the sandbox scheme is a desktop origin only: refused in a static or hosted file', () => {
		for (const kind of ['static', 'hosted'] as const) {
			const read = readDeployment({
				deployment_version: 4,
				host: { kind },
				sandbox: { origin: 'loam-sandbox://localhost' },
				apps: {},
			});
			expect(read.ok, kind).toBe(false);
		}
		expect(
			readDeployment({
				deployment_version: 4,
				host: { kind: 'desktop' },
				sandbox: { origin: 'loam-sandbox://localhost' },
				apps: {},
			}).ok
		).toBe(true);
	});

	it("P6-D2: P6-E1: MountAccess's stdio entries are written to mounts.json for --host desktop only, resolved against the file, and never served", async () => {
		const file = (kind: string) =>
			`${withHost(kind)}\n[apps.home]\napp = "umbel"\npackage = "umbel"\nprefix = "home"\naudience = "person"\ntransport = "stdio"\ncommand = ["./bin/umbel", "--workspace", "${COMMAND_SECRET}"]\ncwd = "work"\n\n[apps.work]\napp = "umbel"\npackage = "umbel"\nprefix = "work"\naudience = "person"\ntransport = "http"\nurl = "${URL_SECRET}"\nbearer_env = "LOAM_TEST_TOKEN"\n`;
		const desktop = await layout(file('desktop'), { umbel: mountedPackage('umbel') });
		const mountsOut = join(desktop.root, 'private/mounts.json');
		const written = await writeDeployment({ ...desktop, mountsOut, platform: process.platform });
		expect(written.ok).toBe(true);
		const { mounts } = JSON.parse(readFileSync(mountsOut, 'utf8'));
		expect(mounts).toEqual([
			{ instance: 'work', url: URL_SECRET, bearer: TOKEN },
			{
				instance: 'home',
				transport: 'stdio',
				command: [join(desktop.root, 'deploy/bin/umbel'), '--workspace', COMMAND_SECRET],
				cwd: join(desktop.root, 'deploy/work'),
			},
		]);
		// In memory, as phase 1's: only what a relay can reach.
		expect(written.ok && written.mounts).toEqual([
			{ instance: 'work', url: URL_SECRET, bearer: TOKEN },
		]);
		// Each mounted instance is discovered by its route, which on the desktop names it and nothing else.
		const apps = projectionOf(desktop.out).apps as { instance: string; route?: string }[];
		expect(apps.map(({ instance, route }) => [instance, route])).toEqual([
			['home', 'mounts/home/mcp'],
			['work', 'mounts/work/mcp'],
		]);
		const served = readdirSync(desktop.out, { recursive: true })
			.map((name) => join(desktop.out, String(name)))
			.filter((path) => statSync(path).isFile())
			.map((path) => readFileSync(path, 'utf8'))
			.join('\n');
		for (const secret of [COMMAND_SECRET, URL_SECRET, TOKEN, 'bin/umbel'])
			expect(served).not.toContain(secret);

		const statics = await layout(file('static'), { umbel: mountedPackage('umbel') });
		const staticMounts = join(statics.root, 'private/mounts.json');
		expect((await write_(statics, staticMounts)).ok).toBe(true);
		expect(JSON.parse(readFileSync(staticMounts, 'utf8')).mounts).toEqual([
			{ instance: 'work', url: URL_SECRET, bearer: TOKEN },
		]);
		expect(
			(projectionOf(statics.out).apps as { instance: string; route?: string }[]).map(
				({ route }) => route
			)
		).toEqual([undefined, 'mounts/work/mcp']);
	});

	it('P6-D6: [host] inbound reaches mounts.json for the desktop alone, on unless false, and never the projection', async () => {
		const written = async (host: string, inbound?: boolean) => {
			const file = withHost(host).replace(
				`kind = "${host}"`,
				`kind = "${host}"${inbound === undefined ? '' : `\ninbound = ${inbound}`}`
			);
			const made = await layout(file);
			const mountsOut = join(made.root, 'private/mounts.json');
			expect((await writeDeployment({ ...made, mountsOut, platform: process.platform })).ok).toBe(
				true
			);
			return {
				mounts: JSON.parse(readFileSync(mountsOut, 'utf8')) as Record<string, unknown>,
				projection: projectionOf(made.out),
			};
		};
		expect((await written('desktop')).mounts).toEqual({ mounts: [], inbound: true });
		expect((await written('desktop', true)).mounts.inbound).toBe(true);
		const off = await written('desktop', false);
		expect(off.mounts).toEqual({ mounts: [], inbound: false });
		expect(off.projection.host).toEqual({ kind: 'desktop' });
		// Another host's file has no switch: no other host serves one.
		expect((await written('static', false)).mounts).toEqual({ mounts: [] });
		expect(
			readDeployment({ deployment_version: 4, host: { kind: 'desktop', inbound: 'no' }, apps: {} })
				.ok
		).toBe(false);
	});

	it("P6-E1: the generation takes a version 4 projection's host, so a change of kind is applied; an earlier one's is unchanged", async () => {
		const statics = await layout(withHost('static'));
		const hosted = await layout(withHost('hosted'));
		await write_(statics);
		await write_(hosted);
		expect(projectionOf(statics.out).generation).not.toBe(projectionOf(hosted.out).generation);
		const analysis = await analyzeDeployment(statics.config);
		expect(analysis.host).toBe('static');
	});

	it('marks boot.gated only for apps gated by a non-graduated experiment (#2111)', async () => {
		const gatedApp = (id: string, stage: 'visible' | 'hidden' | 'graduated') =>
			nativePackage(id, {
				manifest_version: 2,
				app: { requires_experiment: `${id}.beta` },
				ui: {
					experiments: [
						{
							id: 'beta',
							title: `${id} beta`,
							changes: `Shows ${id}.`,
							ends: '2027-03-01',
							stage,
						},
					],
				},
			});
		const paths = await layout(
			`deployment_version = 4

[apps.plain]
app = "plain"
package = "plain"

[apps.vis]
app = "vis"
package = "vis"

[apps.hid]
app = "hid"
package = "hid"

[apps.grad]
app = "grad"
package = "grad"
`,
			{
				plain: nativePackage('plain'),
				vis: gatedApp('vis', 'visible'),
				hid: gatedApp('hid', 'hidden'),
				grad: gatedApp('grad', 'graduated'),
			}
		);
		const written = await write_(paths);
		expect(written).toMatchObject({ ok: true });
		const projection = JSON.parse(readFileSync(join(paths.out, 'deployment.json'), 'utf8'));
		expect(readProjection(projection).ok).toBe(true);
		const byInstance = Object.fromEntries(
			projection.apps.map((entry: { instance: string; boot?: { gated?: boolean } }) => [
				entry.instance,
				entry.boot?.gated,
			])
		);
		expect(byInstance).toEqual({
			plain: undefined,
			vis: true,
			hid: true,
			grad: undefined,
		});
	});
});

describe('deployment check --discover for approvals = "shell" (#3583)', () => {
	const shellApprovalToml = (
		url = 'http://127.0.0.1:1/mcp',
		extraCommands = ''
	) => `deployment_version = 4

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
${extraCommands}`;

	it('refuses held commands lacking a preview via injectable discovery port', async () => {
		const paths = await layout(shellApprovalToml(), { mailfix: mountedPackage('mailfix') });
		const analysis = await analyzeDeployment(paths.config, {
			discover: async () => ({
				ok: true,
				commands: [
					{
						name: 'mailfix-draft-show',
						mutation: false,
						destructive: false,
						inputSchema: { type: 'object', properties: { draft: { type: 'string' } } },
					},
					{
						name: 'mailfix-draft-send',
						mutation: true,
						approval: 'required',
						inputSchema: { type: 'object', properties: { draft: { type: 'string' } } },
					},
					{
						name: 'mailfix-message-delete',
						mutation: true,
						destructive: true,
						approval: 'required',
						inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
					},
				],
			}),
		});
		expect(analysis.refusals).toEqual([]);
		expect(analysis.instanceRefusals).toHaveLength(1);
		expect(analysis.instanceRefusals[0]).toMatchObject({
			code: 'INSTANCE_APPROVAL_UNRELEASED',
			key: 'apps.mail.commands["mailfix-message-delete"]',
		});
		expect(analysis.instanceRefusals[0]?.suggestion).toContain('preview');
	});

	it('refuses previews naming a mutating command or missing input key', async () => {
		const paths = await layout(shellApprovalToml(), { mailfix: mountedPackage('mailfix') });
		const analysis = await analyzeDeployment(paths.config, {
			discover: async () => ({
				ok: true,
				commands: [
					{
						name: 'mailfix-draft-show',
						mutation: true,
						inputSchema: { type: 'object', properties: { draft: { type: 'string' } } },
					},
					{
						name: 'mailfix-draft-send',
						mutation: true,
						approval: 'required',
						inputSchema: { type: 'object', properties: { other: { type: 'string' } } },
					},
				],
			}),
		});
		expect(analysis.instanceRefusals.map((f) => f.code)).toEqual([
			'INSTANCE_PREVIEW_INVALID',
			'INSTANCE_PREVIEW_INVALID',
		]);
	});

	it('passes when every held command has a valid read preview and matching input keys', async () => {
		const paths = await layout(shellApprovalToml(), { mailfix: mountedPackage('mailfix') });
		const analysis = await analyzeDeployment(paths.config, {
			discover: async () => ({
				ok: true,
				commands: [
					{
						name: 'mailfix-draft-show',
						mutation: false,
						destructive: false,
						inputSchema: { type: 'object', properties: { draft: { type: 'string' } } },
					},
					{
						name: 'mailfix-draft-send',
						mutation: true,
						approval: 'required',
						inputSchema: { type: 'object', properties: { draft: { type: 'string' } } },
					},
				],
			}),
		});
		expect(analysis.refusals).toEqual([]);
		expect(analysis.instanceRefusals).toEqual([]);
	});

	it('discovers a live HTTP AFD server on MCP 2026-07-28 and catches unpreviewed held commands without leaking credentials', async () => {
		const server = createServer(async (req, res) => {
			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(chunk as Buffer);
			const msg = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
				id: number;
				method: string;
				params?: { name?: string; arguments?: Record<string, unknown> };
			};
			if (req.headers.authorization !== `Bearer ${TOKEN}`) {
				res.writeHead(401).end();
				return;
			}
			let result: unknown;
			if (msg.method === 'server/discover') {
				result = { supportedVersions: ['2026-07-28'] };
			} else if (msg.method === 'tools/call' && msg.params?.name === 'afd-help') {
				result = {
					structuredContent: {
						success: true,
						data: {
							commands: [{ name: 'draft-show' }, { name: 'draft-send' }, { name: 'account-purge' }],
						},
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
								destructive: false,
								inputSchema: { type: 'object', properties: { draft: { type: 'string' } } },
							},
							{
								name: 'draft-send',
								mutation: true,
								approval: 'required',
								inputSchema: { type: 'object', properties: { draft: { type: 'string' } } },
							},
							{
								name: 'account-purge',
								mutation: true,
								destructive: true,
								approval: 'required',
								inputSchema: { type: 'object', properties: { account: { type: 'string' } } },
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
			const paths = await layout(shellApprovalToml(url), { mailfix: mountedPackage('mailfix') });
			const analysis = await analyzeDeployment(paths.config, { discover: true });
			expect(analysis.instanceRefusals).toHaveLength(1);
			expect(analysis.instanceRefusals[0]).toMatchObject({
				code: 'INSTANCE_APPROVAL_UNRELEASED',
				key: 'apps.mail.commands["mailfix-account-purge"]',
			});
			const serialized = JSON.stringify(analysis.instanceRefusals);
			expect(serialized).not.toContain(TOKEN);
			expect(serialized).not.toContain(url);
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});

	it('never lets entry overrides downgrade a server-mutating or destructive preview target', async () => {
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
						data: { commands: [{ name: 'draft-show' }, { name: 'draft-send' }] },
					},
				};
			} else if (msg.method === 'tools/call' && msg.params?.name === 'afd-detail') {
				result = {
					structuredContent: {
						success: true,
						data: [
							{
								name: 'draft-show',
								mutation: true,
								destructive: false,
								inputSchema: { type: 'object', properties: { draft: { type: 'string' } } },
							},
							{
								name: 'draft-send',
								mutation: true,
								approval: 'required',
								inputSchema: { type: 'object', properties: { draft: { type: 'string' } } },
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
				shellApprovalToml(
					url,
					'\n[apps.mail.commands."mailfix-draft-show"]\neffects = ["inspect"]\ndestructive = false\n'
				),
				{ mailfix: mountedPackage('mailfix') }
			);
			const analysis = await analyzeDeployment(paths.config, { discover: true });
			expect(analysis.refusals).toEqual([]);
			expect(analysis.instanceRefusals).toHaveLength(1);
			expect(analysis.instanceRefusals[0]).toMatchObject({
				code: 'INSTANCE_PREVIEW_INVALID',
				key: 'apps.mail.commands["mailfix-draft-send"].preview.command',
			});
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});

	it('refuses preview.input when the held command omits inputSchema', async () => {
		const paths = await layout(shellApprovalToml(), { mailfix: mountedPackage('mailfix') });
		const analysis = await analyzeDeployment(paths.config, {
			discover: async () => ({
				ok: true,
				commands: [
					{ name: 'mailfix-draft-show', mutation: false, destructive: false },
					{ name: 'mailfix-draft-send', mutation: true, approval: 'required' },
				],
			}),
		});
		expect(analysis.instanceRefusals).toHaveLength(1);
		expect(analysis.instanceRefusals[0]).toMatchObject({
			code: 'INSTANCE_PREVIEW_INVALID',
			key: 'apps.mail.commands["mailfix-draft-send"].preview.input',
		});
	});

	it('stops on 401 MOUNT_UNAUTHORIZED without sending initialize and skips discovery on credential refusal', async () => {
		const methods: string[] = [];
		const server = createServer(async (req, res) => {
			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(chunk as Buffer);
			const msg = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { method: string };
			methods.push(msg.method);
			res.writeHead(401).end();
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		try {
			const address = server.address();
			if (!address || typeof address === 'string') throw new Error('no port');
			const url = `http://127.0.0.1:${address.port}/mcp`;
			const paths = await layout(shellApprovalToml(url), { mailfix: mountedPackage('mailfix') });
			const analysis = await analyzeDeployment(paths.config, { discover: true });
			expect(methods).toEqual(['server/discover']);
			expect(analysis.instanceRefusals).toHaveLength(1);
			expect(analysis.instanceRefusals[0]?.code).toBe('MOUNT_UNAUTHORIZED');
			expect(JSON.stringify(analysis.instanceRefusals)).not.toContain(url);
			expect(JSON.stringify(analysis.instanceRefusals)).not.toContain(TOKEN);

			// Unset bearer_env: credential refusal goes to `refusals` and discovery is skipped.
			delete process.env.LOAM_TEST_TOKEN;
			methods.length = 0;
			const missingCred = await analyzeDeployment(paths.config, { discover: true });
			expect(methods).toEqual([]);
			expect(missingCred.refusals.map((f) => f.code)).toContain('DEPLOYMENT_CREDENTIAL_UNREADABLE');
			expect(missingCred.instanceRefusals).toEqual([]);
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});

	it('falls back to MCP 2025-06-18 initialize with SSE responses and to plain MCP tools/list', async () => {
		let hint = {};
		const server = createServer(async (req, res) => {
			if (req.method === 'DELETE') {
				res.writeHead(200).end();
				return;
			}
			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(chunk as Buffer);
			const msg = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
				id?: number;
				method: string;
				params?: { name?: string };
			};
			if (msg.method === 'notifications/initialized') {
				res.writeHead(202).end();
				return;
			}
			if (msg.method === 'server/discover') {
				res.writeHead(200, { 'Content-Type': 'application/json' });
				res.end(
					JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'nope' } })
				);
				return;
			}
			if (msg.method === 'initialize') {
				const event = JSON.stringify({
					jsonrpc: '2.0',
					id: msg.id,
					result: { protocolVersion: '2025-06-18' },
				});
				res.writeHead(200, {
					'Content-Type': 'text/event-stream',
					'Mcp-Session-Id': 'sess-legacy',
				});
				res.end(`data: ${event}\n\n`);
				return;
			}
			if (msg.method === 'tools/call' && msg.params?.name === 'afd-help') {
				res.writeHead(200, { 'Content-Type': 'application/json' });
				res.end(
					JSON.stringify({
						jsonrpc: '2.0',
						id: msg.id,
						error: { code: -32602, message: 'unknown tool' },
					})
				);
				return;
			}
			if (msg.method === 'tools/list') {
				res.writeHead(200, { 'Content-Type': 'application/json' });
				res.end(
					JSON.stringify({
						jsonrpc: '2.0',
						id: msg.id,
						result: {
							tools: [
								{
									name: 'draft-show',
									annotations: { readOnlyHint: true, ...hint },
									inputSchema: { type: 'object', properties: { draft: { type: 'string' } } },
								},
								{
									name: 'draft-send',
									inputSchema: { type: 'object', properties: { draft: { type: 'string' } } },
								},
							],
						},
					})
				);
				return;
			}
			res.writeHead(404).end();
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		try {
			const address = server.address();
			if (!address || typeof address === 'string') throw new Error('no port');
			const url = `http://127.0.0.1:${address.port}/mcp`;
			// Untrusted plain-MCP `annotations.readOnlyHint: true` alone is refused (T43/D65/D156).
			const untrustedPaths = await layout(shellApprovalToml(url), {
				mailfix: mountedPackage('mailfix'),
			});
			const untrusted = await analyzeDeployment(untrustedPaths.config, { discover: true });
			expect(untrusted.refusals).toEqual([]);
			expect(untrusted.instanceRefusals).toHaveLength(1);
			expect(untrusted.instanceRefusals[0]).toMatchObject({
				code: 'INSTANCE_PREVIEW_INVALID',
				key: 'apps.mail.commands["mailfix-draft-send"].preview.command',
			});

			// With a deployer `effects = ["inspect"]` override, the plain-MCP read preview is accepted.
			const overriddenPaths = await layout(
				shellApprovalToml(
					url,
					'\n[apps.mail.commands."mailfix-draft-show"]\neffects = ["inspect"]\n'
				),
				{ mailfix: mountedPackage('mailfix') }
			);
			const overridden = await analyzeDeployment(overriddenPaths.config, { discover: true });
			expect(overridden.refusals).toEqual([]);
			expect(overridden.instanceRefusals).toEqual([]);

			// The server's word that the tool deletes still counts, as it does in the kernel (#5633).
			hint = { destructiveHint: true };
			const hinted = await analyzeDeployment(overriddenPaths.config, { discover: true });
			expect(hinted.instanceRefusals).toEqual([
				expect.objectContaining({ code: 'INSTANCE_PREVIEW_INVALID' }),
			]);
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});

	it('discovers a live stdio server and handles immediate-exit EPIPE without leaking command line', async () => {
		const stdioServerScript = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  let result;
  if (msg.method === 'server/discover') result = { supportedVersions: ['2026-07-28'] };
  else if (msg.params?.name === 'afd-help') result = { structuredContent: { success: true, data: { commands: [{ name: 'draft-show' }, { name: 'draft-send' }, { name: 'purge' }] } } };
  else if (msg.params?.name === 'afd-detail') result = { structuredContent: { success: true, data: [
    { name: 'draft-show', mutation: false, inputSchema: { type: 'object', properties: { draft: { type: 'string' } } } },
    { name: 'draft-send', mutation: true, approval: 'required', inputSchema: { type: 'object', properties: { draft: { type: 'string' } } } },
    { name: 'purge', mutation: true, approval: 'required', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } },
  ] } };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
});
`;
		const stdioToml = (command: string[]) => `deployment_version = 4

[host]
kind = "desktop"

[apps.mail]
app = "mailfix"
package = "mailfix"
prefix = "mailfix"
audience = "person"
transport = "stdio"
command = ${JSON.stringify(command)}
approvals = "shell"

[apps.mail.commands."mailfix-draft-send"]
expose = { agent = true }
preview = { command = "mailfix-draft-show", input = ["draft"] }
`;
		const livePaths = await layout(stdioToml([process.execPath, '-e', stdioServerScript]), {
			mailfix: mountedPackage('mailfix', 'stdio'),
		});
		const live = await analyzeDeployment(livePaths.config, { desktop: {}, discover: true });
		expect(live.refusals).toEqual([]);
		expect(live.instanceRefusals).toHaveLength(1);
		expect(live.instanceRefusals[0]).toMatchObject({
			code: 'INSTANCE_APPROVAL_UNRELEASED',
			key: 'apps.mail.commands["mailfix-purge"]',
		});

		// Immediate-exit child triggers EPIPE on stdin without crashing and without leaking command args.
		const secretArg = 'secret-stdio-workspace-path-3583';
		const exitPaths = await layout(
			stdioToml([process.execPath, '-e', 'process.exit(0)', secretArg]),
			{ mailfix: mountedPackage('mailfix', 'stdio') }
		);
		const exited = await analyzeDeployment(exitPaths.config, { desktop: {}, discover: true });
		expect(exited.instanceRefusals).toHaveLength(1);
		expect(exited.instanceRefusals[0]?.code).toBe('MOUNT_UNREACHABLE');
		expect(JSON.stringify(exited.instanceRefusals)).not.toContain(secretArg);
	});
});

describe('plain http bearer refusal in deployment write (#3862)', () => {
	it.each(['static', 'hosted', 'desktop'] as const)(
		'refuses a mount bearer over plain http to a non-loopback host for host kind %s',
		async (kind) => {
			const header = `deployment_version = 4\n\n[host]\nkind = "${kind}"\n`;
			for (const badUrl of [
				'http://remote.example/mcp',
				'http://192.0.2.10:7410/mcp',
				'http://[2001:db8::1]:7410/mcp',
				'http://[::ffff:127.0.0.1]:7410/mcp',
				'http://0.0.0.0:7410/mcp',
				'http://foo.localhost:7410/mcp',
				'http://127.0.0.1.evil.example/mcp',
			]) {
				for (const cred of ['bearer_env = "LOAM_TEST_TOKEN"', 'bearer_file = "keys/http.token"']) {
					const toml = `${header}\n[apps.work]\napp = "umbel"\npackage = "umbel"\nprefix = "work"\naudience = "person"\ntransport = "http"\nurl = "${badUrl}"\n${cred}\n`;
					const made = await layout(toml, { umbel: mountedPackage('umbel') });
					const mountsOut = join(made.root, 'private/mounts.json');
					const written = await writeDeployment({
						...made,
						...(kind !== 'hosted' ? { mountsOut } : {}),
						platform: process.platform,
					});
					expect(written.ok, `${kind} ${badUrl} ${cred}`).toBe(false);
					if (!written.ok) {
						expect(written.refusals.map((r) => [r.code, r.key])).toEqual([
							['DEPLOYMENT_URL_INVALID', 'apps.work.url'],
						]);
						expect(JSON.stringify(written.refusals)).not.toContain(TOKEN);
						expect(JSON.stringify(written.refusals)).not.toContain(badUrl);
					}
					expect(existsSync(made.out)).toBe(false);
					expect(existsSync(mountsOut)).toBe(false);
				}
			}

			for (const okUrl of [
				'https://remote.example/mcp',
				'http://127.0.0.1:7410/mcp',
				'http://[::1]:7410/mcp',
				'http://localhost:7410/mcp',
			]) {
				const toml = `${header}\n[apps.work]\napp = "umbel"\npackage = "umbel"\nprefix = "work"\naudience = "person"\ntransport = "http"\nurl = "${okUrl}"\nbearer_env = "LOAM_TEST_TOKEN"\n`;
				const made = await layout(toml, { umbel: mountedPackage('umbel') });
				const mountsOut = join(made.root, 'private/mounts.json');
				const written = await writeDeployment({
					...made,
					...(kind !== 'hosted' ? { mountsOut } : {}),
					platform: process.platform,
				});
				expect(written.ok, `${kind} ${okUrl}`).toBe(true);
				if (written.ok) {
					expect(written.mounts).toEqual([{ instance: 'work', url: okUrl, bearer: TOKEN }]);
				}
			}
		}
	);
});

describe('P7-A4: a deployment admits a worker app as a view app (phase 7, step 6)', () => {
	const worker = {
		manifest_version: 5,
		protocol: 1,
		plugin: { ...PLUGIN, id: 'groceries', kind: 'view', domains: ['groceries'] },
		view: { runtime: 'worker', handlers: 'dist/handlers.js' },
		ui: {
			resources: [{ uri: 'ui://groceries/main', path: 'dist/view.js', title: 'Groceries' }],
			surfaces: { main: { resource: 'ui://groceries/main' } },
		},
		grants: [{ name: 'calls', reason: 'Asks another app.' }],
		calls: [{ app: 'umbel', commands: ['umbel-search'] }],
	};
	const listing = (sandbox: string) =>
		`deployment_version = 4\n\n${sandbox}[apps.groceries]\napp = "groceries"\npackage = "groceries"\n`;
	const bundles = async (root: string) => {
		await write(root, 'deploy/groceries/dist/handlers.js', 'self.x = 1;\n');
		await write(root, 'deploy/groceries/dist/view.js', 'self.y = 1;\n');
	};

	it('P7-A4: a deployment listing only a worker app admits it: no refusal, a view boot record, its .js bundles copied and the sandbox origin framed', async () => {
		const paths = await layout(listing('[sandbox]\norigin = "https://sandbox.example.com"\n\n'), {
			groceries: worker,
		});
		await bundles(paths.root);
		const analysis = await analyzeDeployment(paths.config);
		expect(analysis.refusals).toEqual([]);
		expect(analysis.instanceRefusals).toEqual([]);
		expect(analysis.instances[0]?.manifest?.view?.runtime).toBe('worker');
		expect(analysis.instances[0]?.manifest?.grants).toEqual(worker.grants);
		expect(await write_(paths)).toMatchObject({ ok: true });
		const projection = JSON.parse(readFileSync(join(paths.out, 'deployment.json'), 'utf8'));
		expect(projection.apps[0].boot).toMatchObject({ kind: 'view', refusal: null });
		expect(existsSync(join(paths.out, 'apps/groceries/dist/handlers.js'))).toBe(true);
		expect(existsSync(join(paths.out, 'apps/groceries/dist/view.js'))).toBe(true);
		expect(readFileSync(join(paths.out, 'index.html'), 'utf8')).toContain(
			'frame-src https://sandbox.example.com;'
		);
	});

	it('P7-A4: a worker app with no sandbox origin is refused as any view app is, VIEW_SANDBOX_ORIGIN_INVALID', async () => {
		const paths = await layout(listing(''), { groceries: worker });
		await bundles(paths.root);
		const analysis = await analyzeDeployment(paths.config);
		expect(analysis.instanceRefusals.map(({ code, key }) => [code, key])).toEqual([
			['VIEW_SANDBOX_ORIGIN_INVALID', 'apps.groceries'],
		]);
	});

	it('rechecks credential containment against live package directories even when analysis is supplied', async () => {
		const paths = await layout(listing('[sandbox]\norigin = "https://sandbox.example.com"\n\n'), {
			groceries: worker,
		});
		await bundles(paths.root);
		const analysis = await analyzeDeployment(paths.config);
		expect(analysis.refusals).toEqual([]);
		const mutated = {
			...analysis,
			instances: analysis.instances.map((inst) => ({
				...inst,
				directory: dirname(paths.config),
			})),
		};
		const result = await writeDeployment({
			config: paths.config,
			dist: paths.dist,
			out: paths.out,
			analysis: mutated,
		});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.refusals.some((r) => r.code === 'DEPLOYMENT_PATH_INVALID')).toBe(true);
		}
	});
});

describe('T-D3: tasks and task_state in deployment analysis and projection (Mail F8c)', () => {
	it('refuses tasks = true on a stdio instance (direct or inherited from app manifest)', async () => {
		const directToml = `deployment_version = 4

[apps.mail]
app = "mail"
package = "mail"
prefix = "mail"
audience = "person"
transport = "stdio"
command = ["${COMMAND_SECRET}"]
tasks = true
`;
		const directPaths = await layout(directToml, { mail: mountedPackage('mail', 'stdio') });
		const directAnalysis = await analyzeDeployment(directPaths.config);
		expect(
			directAnalysis.refusals.some(
				(r) => r.code === 'DEPLOYMENT_TASKS_UNAVAILABLE' && r.key === 'apps.mail.tasks'
			) ||
				directAnalysis.instanceRefusals.some(
					(r) => r.code === 'DEPLOYMENT_TASKS_UNAVAILABLE' && r.key === 'apps.mail.tasks'
				)
		).toBe(true);

		const inheritedToml = `deployment_version = 4

[apps.mail]
app = "mail"
package = "mail"
prefix = "mail"
audience = "person"
command = ["${COMMAND_SECRET}"]
tasks = true
`;
		const inheritedPaths = await layout(inheritedToml, { mail: mountedPackage('mail', 'stdio') });
		const inheritedAnalysis = await analyzeDeployment(inheritedPaths.config);
		expect(
			[...inheritedAnalysis.refusals, ...inheritedAnalysis.instanceRefusals].some(
				(r) => r.code === 'DEPLOYMENT_TASKS_UNAVAILABLE' && r.key === 'apps.mail.tasks'
			)
		).toBe(true);
	});

	it('refuses tasks = true on a team instance of a static deployment, allows it on hosted', async () => {
		const staticTeam = `deployment_version = 4

[apps.work]
app = "umbel"
package = "umbel"
prefix = "work"
audience = "team"
transport = "http"
url = "${URL_SECRET}"
bearer_env = "LOAM_TEST_TOKEN"
tasks = true
`;
		const staticPaths = await layout(staticTeam, { umbel: mountedPackage('umbel') });
		const staticAnalysis = await analyzeDeployment(staticPaths.config);
		expect(
			staticAnalysis.refusals.some(
				(r) => r.code === 'DEPLOYMENT_TASKS_UNAVAILABLE' && r.key === 'apps.work.tasks'
			)
		).toBe(true);

		const hostedTeam = `deployment_version = 4

[host]
kind = "hosted"

[identity]
mode = "provider"
organization = "acme"
path = "api/auth"
methods = ["password"]

[apps.work]
app = "umbel"
package = "umbel"
prefix = "work"
audience = "team"
transport = "http"
url = "${URL_SECRET}"
bearer_env = "LOAM_TEST_TOKEN"
tasks = true

[apps.work.commands."work-sync"]
expose = { agent = true, palette = true }
task_state = "work-status"
`;
		const hostedPaths = await layout(hostedTeam, { umbel: mountedPackage('umbel') });
		const hostedAnalysis = await analyzeDeployment(hostedPaths.config);
		expect(hostedAnalysis.refusals).toEqual([]);
		expect(hostedAnalysis.instanceRefusals).toEqual([]);
	});

	it('projects a folder only on the granted instance of a mounted package', async () => {
		const file = `deployment_version = 5
[apps.work]
app = "mail"
package = "mail"
prefix = "work"
audience = "person"
transport = "http"
url = "${URL_SECRET}"
bearer_env = "LOAM_TEST_TOKEN"
workspace_folder = "project/exports"
[apps.other]
app = "mail"
package = "mail"
prefix = "other"
audience = "person"
transport = "http"
url = "${URL_SECRET}"
bearer_env = "LOAM_TEST_TOKEN"
`;
		const manifest = {
			...mountedPackage('mail'),
			manifest_version: 5,
			afd_contract: '1.0',
			mount: {
				prefix: 'mail',
				transport: 'http',
				tools: [{ tool: 'mail-export', effects: ['workspace-write'] }],
			},
		};
		const paths = await layout(file, { mail: manifest });
		const written = await write_(paths, join(paths.root, 'private/mounts.json'));
		expect(written.ok, JSON.stringify(written)).toBe(true);
		if (written.ok)
			expect(written.projection.apps.map((app) => [app.instance, app.workspace_folder])).toEqual([
				['work', 'project/exports'],
				['other', undefined],
			]);
	});

	it('#5633: projects trusted from a version 5 file only when true, and refuses it in an earlier one', async () => {
		const file = (version: number, trusted: string) => `deployment_version = ${version}
[apps.work]
app = "mail"
package = "mail"
prefix = "work"
audience = "person"
transport = "http"
url = "${URL_SECRET}"
bearer_env = "LOAM_TEST_TOKEN"
${trusted}`;
		const project = async (trusted: string) => {
			const paths = await layout(file(5, trusted), { mail: mountedPackage('mail') });
			const written = await write_(paths, join(paths.root, 'private/mounts.json'));
			if (!written.ok) throw new Error(JSON.stringify(written));
			return written.projection;
		};
		const trusted = await project('trusted = true');
		const said = await project('trusted = false');
		const silent = await project('');
		expect(trusted.apps[0]).toMatchObject({ trusted: true });
		// Not trusted is what an entry that says nothing is, so saying so changes nothing.
		expect(said).toEqual(silent);
		expect(silent.apps[0]).not.toHaveProperty('trusted');
		const early = await layout(file(4, 'trusted = true'), { mail: mountedPackage('mail') });
		const analysis = await analyzeDeployment(early.config);
		expect([...analysis.refusals, ...analysis.instanceRefusals].map(({ key }) => key)).toContain(
			'apps.work.trusted'
		);
	});

	it('#5639: projects caller_identity in one order from a version 5 file, and refuses it in an earlier one', async () => {
		const file = (version: number, identity: string) => `deployment_version = ${version}
[apps.work]
app = "mail"
package = "mail"
prefix = "work"
audience = "person"
transport = "http"
url = "${URL_SECRET}"
bearer_env = "LOAM_TEST_TOKEN"
${identity}`;
		const project = async (identity: string) => {
			const paths = await layout(file(5, identity), { mail: mountedPackage('mail') });
			const written = await write_(paths, join(paths.root, 'private/mounts.json'));
			if (!written.ok) throw new Error(JSON.stringify(written));
			return written.projection;
		};
		const one = await project('caller_identity = ["account", "calling-app"]');
		const other = await project('caller_identity = ["calling-app", "account"]');
		expect(one.apps[0]).toMatchObject({ caller_identity: ['account', 'calling-app'] });
		// The order in the file is no change: the same projection, so the same generation.
		expect(other).toEqual(one);
		expect((await project('')).apps[0]).not.toHaveProperty('caller_identity');
		const early = await layout(file(4, 'caller_identity = ["account"]'), {
			mail: mountedPackage('mail'),
		});
		const analysis = await analyzeDeployment(early.config);
		expect([...analysis.refusals, ...analysis.instanceRefusals].map(({ key }) => key)).toContain(
			'apps.work.caller_identity'
		);
	});

	it('projects tasks = true and task_state on an http person instance', async () => {
		const personHttp = `deployment_version = 4

[apps.mail]
app = "mail"
package = "mail"
prefix = "mail"
audience = "person"
transport = "http"
url = "${URL_SECRET}"
bearer_env = "LOAM_TEST_TOKEN"
tasks = true

[apps.mail.commands."mail-sync"]
expose = { agent = true, palette = true }
task_state = "mail-status"
`;
		const paths = await layout(personHttp, { mail: mountedPackage('mail') });
		const mountsOut = join(paths.root, 'private/mounts.json');
		const written = await write_(paths, mountsOut);
		expect(written.ok).toBe(true);
		const projection = JSON.parse(readFileSync(join(paths.out, 'deployment.json'), 'utf8'));
		expect(projection.apps[0].tasks).toBe(true);
		expect(projection.apps[0].commands['mail-sync'].task_state).toBe('mail-status');
	});
});
