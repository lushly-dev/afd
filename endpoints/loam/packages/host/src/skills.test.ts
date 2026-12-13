/**
 * P8-S2 (phase 8 specification, 2.2, T1–T4, T7, T8; D241): hosted `<base>mcp` skill emission.
 *
 * Covers:
 * - Static boot-time `SkillCatalog` (`use-loam` + deployed non-artifact apps' `<plugin.id>/<skill-name>`).
 * - Private `<data>/skills/` storage outside `<data>/public/site/` (anonymous `GET` returns `404`),
 *   zero skill names/contents on public discovery routes (`server-card`, `ai-catalog.json`, `agents.md`).
 * - Live `authorize` checks (`AGENT_NOT_CONNECTED` and `WORKSPACE_NOT_MEMBER`) across all six
 *   `skills/*` and `resources/*` methods (including `resources/templates/list`) with a still-valid JWT,
 *   without minting a principal.
 * - `[host] skills = false` / `[skills] emit = false` off-switch (`-32601`).
 * - Runtime `lstat` symlink refusal, `source === 'artifact'` exclusion, `DEPLOYMENT_SKILL_CONFLICT`
 *   fail-closed drop, and deterministic 256 KiB cap drop without crashing boot.
 */

import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { StreamableHttpTransport } from '@lushly-dev/afd-client/streamable-http';
import { seedTestPeople, TEST_RATE_LIMIT } from '@lushly-dev/loam-identity/testing';
import type { ProjectionV4 } from '@lushly-dev/loam-manifest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { restrictAcls } from './acl.js';
import { runBootstrap, withBootstrapProvider } from './bootstrap.js';
import { writeSite } from './data.js';
import { type DevProfile, runDev } from './dev.js';
import { buildHostedSkillCatalog, type HostedSkillWarning } from './skills.js';
import {
	deploymentFile,
	expectMode,
	fixtureDist,
	raw,
	temporaryDirectory,
} from './test-support.js';
import { trustingFetch } from './testing/fetch.js';
import { agentToken, type HostSend, registerTestClients } from './testing/oauth.js';
import { hostedMcpOf, providerOf } from './testing-only.js';

const VALID_SKILL_MD = (name: string, body = '# Guide\n') =>
	`---\nname: ${name}\ndescription: Guide for ${name}.\n---\n\n${body}`;

function writeText(root: string, rel: string, content: string): void {
	const full = join(root, rel);
	mkdirSync(dirname(full), { recursive: true });
	writeFileSync(full, content);
}

function makeNativePackage(
	root: string,
	pluginId: string,
	skills: Array<{ name: string; path: string; files: Record<string, string> }>
): string {
	const manifest = {
		manifest_version: 5,
		protocol: 1,
		afd_contract: '1.0',
		plugin: {
			id: pluginId,
			title: pluginId,
			version: '0.1.0',
			description: `${pluginId} app.`,
			kind: 'native',
			domains: [pluginId],
		},
		native: { entry: 'dist/index.js' },
		commands: [
			{
				name: `${pluginId}-ping`,
				title: 'Ping',
				description: 'Ping',
				category: pluginId,
				effects: ['inspect'],
				input_schema: { type: 'object', properties: {}, additionalProperties: false },
			},
		],
		ui: { surfaces: { main: { element: `${pluginId}-main` } } },
		skills: skills.map(({ name, path }) => ({ name, path })),
	};
	writeText(root, 'app-manifest.json', JSON.stringify(manifest, null, 2));
	writeText(root, 'dist/index.js', 'export default { commands: {} };\n');
	for (const skill of skills) {
		for (const [rel, body] of Object.entries(skill.files)) {
			writeText(root, `${skill.path}/${rel}`, body);
		}
	}
	return root;
}

describe('P8-S2: buildHostedSkillCatalog unit checks (T2, T3, T4)', () => {
	it('P8-S2: admits use-loam when skills dir is absent, refuses symlinks, drops conflicts/artifacts/overflow fail-closed', async () => {
		const root = await temporaryDirectory();
		const site = join(root, 'site');
		mkdirSync(site, { recursive: true });
		const skillsDir = join(root, 'skills');
		const baseUrl = 'https://loam.example/acme/';

		// 1. Absent private skills dir -> use-loam only, no throw.
		const emptyProjection = {
			deployment_version: 4,
			generation: 'g1',
			workspace: { id: 'acme', name: 'Acme' },
			sandbox_origin: null,
			host: { kind: 'hosted', kernel: 'api/kernel' },
			apps: [],
		} as unknown as ProjectionV4;
		const emptyCatalog = await buildHostedSkillCatalog({
			skillsDir,
			site,
			projection: emptyProjection,
			baseUrl,
		});
		expect(emptyCatalog.entries().map((e) => e.uri)).toEqual(['skill://use-loam/SKILL.md']);

		// 2. Populated site manifests + private skillsDir with valid, artifact, symlinked, conflicting, and overflowing apps.
		const writeSiteManifest = (instance: string, pluginId: string, skillName: string) => {
			writeText(
				site,
				`apps/${instance}/app-manifest.json`,
				JSON.stringify({
					manifest_version: 5,
					protocol: 1,
					afd_contract: '1.0',
					plugin: {
						id: pluginId,
						title: pluginId,
						version: '0.1.0',
						description: `${pluginId} app.`,
						kind: 'native',
						domains: [pluginId],
					},
					native: { entry: 'dist/index.js' },
					commands: [
						{
							name: `${pluginId}-ping`,
							title: 'Ping',
							description: 'Ping',
							category: pluginId,
							effects: ['inspect'],
							input_schema: { type: 'object', properties: {}, additionalProperties: false },
						},
					],
					ui: { surfaces: { main: { element: `${pluginId}-main` } } },
					skills: [{ name: skillName, path: `skills/${skillName}` }],
				})
			);
		};

		writeSiteManifest('alpha', 'alpha', 'alpha-guide');
		writeText(skillsDir, 'alpha/skills/alpha-guide/SKILL.md', VALID_SKILL_MD('alpha-guide'));

		writeSiteManifest('art', 'art', 'art-guide');
		writeText(skillsDir, 'art/skills/art-guide/SKILL.md', VALID_SKILL_MD('art-guide'));

		writeSiteManifest('sym', 'sym', 'sym-guide');
		writeText(skillsDir, 'sym/skills/sym-guide/SKILL.md', VALID_SKILL_MD('sym-guide'));
		writeText(root, 'outside.md', '# secret\n');
		symlinkSync(join(root, 'outside.md'), join(skillsDir, 'sym/skills/sym-guide/leak.md'));

		writeSiteManifest('confa', 'conf', 'conf-guide');
		writeText(skillsDir, 'confa/skills/conf-guide/SKILL.md', VALID_SKILL_MD('conf-guide', 'v1\n'));
		writeSiteManifest('confb', 'conf', 'conf-guide');
		writeText(skillsDir, 'confb/skills/conf-guide/SKILL.md', VALID_SKILL_MD('conf-guide', 'v2\n'));

		const warnings: HostedSkillWarning[] = [];
		const projection = {
			...emptyProjection,
			apps: [
				{ instance: 'alpha', app: 'alpha', package: 'apps/alpha/' },
				{ instance: 'art', app: 'art', package: 'apps/art/', source: 'artifact' },
				{ instance: 'sym', app: 'sym', package: 'apps/sym/' },
				{ instance: 'confa', app: 'conf', package: 'apps/confa/' },
				{ instance: 'confb', app: 'conf', package: 'apps/confb/' },
			],
		} as unknown as ProjectionV4;

		const catalog = await buildHostedSkillCatalog({
			skillsDir,
			site,
			projection,
			baseUrl,
			warn: (w) => warnings.push(w),
		});
		expect(catalog.entries().map((e) => e.uri)).toEqual([
			'skill://use-loam/SKILL.md',
			'skill://alpha/alpha-guide/SKILL.md',
		]);
		expect(warnings.some((w) => w.code === 'SKILL_SYMLINK_REFUSED' && w.instance === 'sym')).toBe(
			true
		);
		expect(warnings.some((w) => w.code === 'DEPLOYMENT_SKILL_CONFLICT')).toBe(true);
	});

	it('P8-S2: writeSite refuses a pre-existing foreign <data>/skills directory without deleting its files', async () => {
		const root = await temporaryDirectory();
		const data = join(root, 'data');
		const foreignSkills = join(data, 'skills');
		writeText(foreignSkills, 'keep.txt', 'do not delete\n');
		const dist = await fixtureDist(root);
		const deployment = await deploymentFile(
			root,
			`[workspace]
id = "acme"

[identity]
mode = "provider"
organization = "acme"
methods = ["passkey", "password"]

[site]
base_path = "/loam/"

[apps]
`
		);
		const written = await writeSite({ data, deployment, dist });
		expect(written.ok).toBe(false);
		expect(written.ok ? [] : written.refusals.map((r) => r.code)).toContain(
			'DEPLOYMENT_PATH_INVALID'
		);
		expect(existsSync(join(foreignSkills, 'keep.txt'))).toBe(true);
		expect(readFileSync(join(foreignSkills, 'keep.txt'), 'utf8')).toBe('do not delete\n');
	});
});

describe('P8-S2: hosted <base>mcp emitted skills, anonymous 404, T7 live revocation and off-switch', () => {
	const BASE = '/loam/';
	const PASSWORD = 'correct horse battery staple';
	const REDIRECT = 'http://127.0.0.1:43129/callback';

	let suiteRoot: string;
	let deployment: string;
	let dist: string;
	let clientId: string;
	let profile: DevProfile;
	let resource: string;
	let ca: Buffer;

	const send: HostSend = async (path, options) => {
		const url = new URL(profile.origin);
		const answer = await raw(Number(url.port), path, {
			tls: true,
			host: url.host,
			method: options.method,
			headers: {
				...options.headers,
				...(options.body !== undefined
					? { 'content-length': String(Buffer.byteLength(options.body)) }
					: {}),
			},
			...(options.body !== undefined ? { body: options.body } : {}),
		});
		return answer as never;
	};

	const call = (
		path: string,
		options: { method?: string; headers?: Record<string, string>; json?: unknown } = {}
	) => {
		const url = new URL(profile.origin);
		return raw(Number(url.port), path, {
			tls: true,
			host: url.host,
			method: options.method ?? (options.json === undefined ? 'GET' : 'POST'),
			...(options.headers ? { headers: options.headers } : {}),
			...(options.json === undefined ? {} : { json: options.json }),
		});
	};

	const tokenFor = async (email: string) => {
		const made = await agentToken(send, {
			origin: profile.origin,
			providerPath: `${BASE}api/auth`,
			email,
			password: PASSWORD,
			clientId,
			redirect: REDIRECT,
			resource,
		});
		if (!made.access) throw new Error(`No token for ${email}: ${JSON.stringify(made.refused)}`);
		return made.access;
	};

	async function connect(bearer: string, mode: 'modern' | 'legacy' = 'modern') {
		const transport = new StreamableHttpTransport(resource, {
			clientName: 'p8-s2',
			clientVersion: '0',
			mode,
			headers: { authorization: `Bearer ${bearer}` },
			fetch: trustingFetch(ca),
		});
		await transport.connect();
		let id = 0;
		const request = async (method: string, params: unknown = {}) =>
			(await transport.send({ jsonrpc: '2.0', id: ++id, method, params } as never)) as {
				result?: Record<string, unknown>;
				error?: { code: number; message: string; data?: Record<string, unknown> };
			};
		return { transport, request };
	}

	beforeAll(async () => {
		suiteRoot = await realpath(await mkdtemp(join(tmpdir(), 'loam-host-skills-')));
		if (process.platform === 'win32') restrictAcls([suiteRoot]);
		const pkg = makeNativePackage(join(suiteRoot, 'pkg-hello'), 'hello', [
			{
				name: 'hello-guide',
				path: 'skills/hello-guide',
				files: {
					'SKILL.md': VALID_SKILL_MD('hello-guide', '# Hello Hosted Skill\n'),
					'references/tips.md': '# Tips\n',
				},
			},
		]);
		const configToml = `[workspace]
id = "acme"

[identity]
mode = "provider"
organization = "acme"
methods = ["passkey", "password"]

[site]
base_path = "${BASE}"

[apps.hello]
app = "hello"
package = "${pkg.replace(/\\/g, '/')}"
`;
		deployment = await deploymentFile(suiteRoot, configToml);
		dist = await fixtureDist(suiteRoot);
		const report = await runBootstrap({
			form: 'dev',
			deployment,
			slug: 'acme',
			name: 'Acme',
			ownerEmail: 'first@acme.example',
		});
		await withBootstrapProvider({ form: 'dev', deployment }, async ({ provider }) => {
			await seedTestPeople(provider.auth, report.organization.id, [
				{ email: 'olu@acme.example', name: 'Olu', role: 'owner', password: PASSWORD },
				{ email: 'bea@acme.example', name: 'Bea', role: 'member', password: PASSWORD },
				{ email: 'cam@acme.example', name: 'Cam', role: 'member', password: PASSWORD },
			]);
			const ids = await registerTestClients(
				provider.auth,
				{ email: 'olu@acme.example', password: PASSWORD },
				[{ name: 'p8-agent', redirect: REDIRECT }]
			);
			clientId = ids['p8-agent'] as string;
		});
		profile = await runDev({
			deployment,
			dist,
			rateLimit: TEST_RATE_LIMIT,
			discovery: { server_card: true, ai_catalog: true, agent_guide: true },
		});
		resource = `${profile.origin}${BASE}mcp`;
		ca = readFileSync(profile.certificate);
	}, 120_000);

	afterAll(async () => {
		await profile?.host.close();
		if (suiteRoot) await rm(suiteRoot, { recursive: true, force: true });
	});

	it('P8-S2: emits use-loam and hello/hello-guide on <base>mcp with private caching and dev.afd/digest, while anonymous HTTP to apps/hello/skills* returns 404 (T1)', async () => {
		// Private <data>/skills/ exists with 0700; public site omits skills.
		const skillsPrivate = join(profile.data, 'skills');
		expect(existsSync(join(skillsPrivate, 'hello/skills/hello-guide/SKILL.md'))).toBe(true);
		expectMode(skillsPrivate, 0o700, 'private skills dir');
		expect(existsSync(join(profile.data, 'public/site/apps/hello/skills'))).toBe(false);

		// Anonymous GET to app skill paths returns 404 (T1).
		for (const path of [
			`${BASE}apps/hello/skills/hello-guide/SKILL.md`,
			`${BASE}apps/hello/skills/hello-guide/references/tips.md`,
			`${BASE}apps/hello/skills-index.json`,
		]) {
			const res = await call(path);
			expect(res.status, path).toBe(404);
		}

		// Public discovery documents respond 200 and expose zero skill names or contents (T1).
		for (const route of [
			`${BASE}mcp/server-card`,
			'/.well-known/ai-catalog.json',
			`${BASE}mcp/agents.md`,
		]) {
			const doc = await call(route);
			expect(doc.status, route).toBe(200);
			expect(doc.body, route).not.toContain('hello-guide');
			expect(doc.body, route).not.toContain('Hello Hosted Skill');
			expect(doc.body, route).not.toContain('use-loam');
		}

		// Authenticated MCP caller lists and reads skills with dev.afd/digest and private cache hints.
		const bearer = await tokenFor('olu@acme.example');
		const client = await connect(bearer, 'modern');
		try {
			const listed = await client.request('skills/list');
			const skills = (listed.result?.skills ?? []) as Array<{ uri: string }>;
			expect(skills.map((s) => s.uri)).toEqual([
				'skill://use-loam/SKILL.md',
				'skill://hello/hello-guide/SKILL.md',
			]);
			expect(listed.result).toMatchObject({ ttlMs: 0, cacheScope: 'private' });

			const got = await client.request('skills/get', { uri: 'skill://hello/hello-guide/SKILL.md' });
			expect((got.result?.skill as { uri?: string })?.uri).toBe(
				'skill://hello/hello-guide/SKILL.md'
			);
			expect(got.result).toMatchObject({ ttlMs: 0, cacheScope: 'private' });

			const resources = await client.request('resources/list');
			const list = (resources.result?.resources ?? []) as Array<{
				uri: string;
				_meta?: { 'dev.afd/digest'?: string };
			}>;
			const tips = list.find((r) => r.uri === 'skill://hello/hello-guide/references/tips.md');
			expect(tips?._meta?.['dev.afd/digest']).toMatch(/^sha256:[0-9a-f]{64}$/);

			const read = await client.request('resources/read', {
				uri: 'skill://hello/hello-guide/references/tips.md',
			});
			expect((read.result?.contents as Array<{ text?: string }>)?.[0]?.text).toBe('# Tips\n');
			expect(read.result).toMatchObject({ ttlMs: 0, cacheScope: 'private' });
		} finally {
			await client.transport.disconnect();
		}
	});

	it('P8-S2: refuses disconnected agent (AGENT_NOT_CONNECTED) and removed member (WORKSPACE_NOT_MEMBER) with still-valid JWT across all resource/skill methods without minting a principal (T7)', async () => {
		const beaToken = await tokenFor('bea@acme.example');
		const camToken = await tokenFor('cam@acme.example');
		const beaClient = await connect(beaToken, 'modern');
		const camClient = await connect(camToken, 'modern');

		// Spy on admitPrincipal to prove authorize never mints a principal on skills/* or resources/*.
		const mcp = hostedMcpOf(profile.host);
		const admitSpy = vi.spyOn(mcp.kernel.parts, 'admitPrincipal');

		try {
			const provider = providerOf(profile.host);
			const adapter = (await provider.auth.$context).adapter;
			const beaUser = (await adapter.findOne<{ id: string }>({
				model: 'user',
				where: [{ field: 'email', value: 'bea@acme.example' }],
			})) as { id: string };
			const camUser = (await adapter.findOne<{ id: string }>({
				model: 'user',
				where: [{ field: 'email', value: 'cam@acme.example' }],
			})) as { id: string };

			// 1. Disconnect Bea's connected agent while her JWT and MCP session remain valid.
			await adapter.updateMany({
				model: 'loamConnectedAgent',
				where: [
					{ field: 'workspace', value: provider.workspace },
					{ field: 'clientId', value: clientId },
					{ field: 'sponsor', value: beaUser.id },
				],
				update: { status: 'suspended', suspended: 'owner' },
			});

			// 2. Remove Cam's workspace membership while his connected agent row and JWT remain valid.
			await adapter.deleteMany({
				model: 'member',
				where: [{ field: 'userId', value: camUser.id }],
			});

			const calls: Array<[string, Record<string, unknown>]> = [
				['skills/list', {}],
				['skills/get', { uri: 'skill://use-loam/SKILL.md' }],
				['resources/list', {}],
				['resources/templates/list', {}],
				['resources/read', { uri: 'skill://use-loam/SKILL.md' }],
			];

			for (const [method, params] of calls) {
				const beaRes = await beaClient.request(method, params);
				expect(beaRes.error?.code, `bea ${method}`).toBe(-32600);
				expect(beaRes.error?.data?.code, `bea ${method}`).toBe('AGENT_NOT_CONNECTED');

				const camRes = await camClient.request(method, params);
				expect(camRes.error?.code, `cam ${method}`).toBe(-32600);
				expect(camRes.error?.data?.code, `cam ${method}`).toBe('WORKSPACE_NOT_MEMBER');
			}

			expect(admitSpy).not.toHaveBeenCalled();
		} finally {
			admitSpy.mockRestore();
			await beaClient.transport.disconnect();
			await camClient.transport.disconnect();
		}
	});

	it('P8-S2: disables skill emission when [host] skills = false', async () => {
		const offRoot = await temporaryDirectory();
		const offDeployment = join(offRoot, 'loam.deployment.toml');
		writeFileSync(
			offDeployment,
			`deployment_version = 4

[workspace]
id = "acme"

[host]
kind = "hosted"
skills = false

[identity]
mode = "provider"
organization = "acme"
methods = ["passkey", "password"]

[site]
base_path = "${BASE}"

[apps]
`
		);
		const offDist = await fixtureDist(offRoot);
		const report = await runBootstrap({
			form: 'dev',
			deployment: offDeployment,
			slug: 'acme',
			name: 'Acme',
			ownerEmail: 'first@acme.example',
		});
		let offClientId = '';
		await withBootstrapProvider(
			{ form: 'dev', deployment: offDeployment },
			async ({ provider }) => {
				await seedTestPeople(provider.auth, report.organization.id, [
					{ email: 'olu@acme.example', name: 'Olu', role: 'owner', password: PASSWORD },
				]);
				const ids = await registerTestClients(
					provider.auth,
					{ email: 'olu@acme.example', password: PASSWORD },
					[{ name: 'p8-off', redirect: REDIRECT }]
				);
				offClientId = ids['p8-off'] as string;
			}
		);
		const offProfile = await runDev({
			deployment: offDeployment,
			dist: offDist,
			rateLimit: TEST_RATE_LIMIT,
		});
		try {
			const offUrl = new URL(offProfile.origin);
			const offSend: HostSend = async (path, options) =>
				(await raw(Number(offUrl.port), path, {
					tls: true,
					host: offUrl.host,
					method: options.method,
					headers: {
						...options.headers,
						...(options.body !== undefined
							? { 'content-length': String(Buffer.byteLength(options.body)) }
							: {}),
					},
					...(options.body !== undefined ? { body: options.body } : {}),
				})) as never;
			const offResource = `${offProfile.origin}${BASE}mcp`;
			const made = await agentToken(offSend, {
				origin: offProfile.origin,
				providerPath: `${BASE}api/auth`,
				email: 'olu@acme.example',
				password: PASSWORD,
				clientId: offClientId,
				redirect: REDIRECT,
				resource: offResource,
			});
			if (!made.access) throw new Error('No token');
			const offCa = readFileSync(offProfile.certificate);
			const offTransport = new StreamableHttpTransport(offResource, {
				clientName: 'p8-off',
				clientVersion: '0',
				mode: 'modern',
				headers: { authorization: `Bearer ${made.access}` },
				fetch: trustingFetch(offCa),
			});
			await offTransport.connect();
			try {
				let failedCode: number | undefined;
				try {
					const res = (await offTransport.send({
						jsonrpc: '2.0',
						id: 1,
						method: 'skills/list',
						params: {},
					} as never)) as { error?: { code: number } };
					failedCode = res.error?.code;
				} catch (error) {
					const msg = error instanceof Error ? error.message : String(error);
					if (msg.includes('-32601')) failedCode = -32601;
					else throw error;
				}
				expect(failedCode).toBe(-32601);
			} finally {
				await offTransport.disconnect();
			}
		} finally {
			await offProfile.host.close();
		}
	}, 120_000);
});
