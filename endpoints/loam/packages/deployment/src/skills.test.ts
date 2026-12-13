import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { analyzeDeployment, writeDeployment } from './deployment.js';
import { SKILL_FILE_MAX_BYTES, SKILL_MAX_FILES, validateAppSkillsOnDisk } from './skills.js';

const temps: string[] = [];
afterEach(async () => {
	await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix = 'loam-skills-test-'): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	temps.push(dir);
	return dir;
}

function writeFile(root: string, rel: string, content: string | Uint8Array): string {
	const full = join(root, rel);
	mkdirSync(dirname(full), { recursive: true });
	writeFileSync(full, content);
	return full;
}

function makePackagedApp(
	root: string,
	pluginId: string,
	skills: Array<{ name: string; path: string; files: Record<string, string | Uint8Array> }>,
	extraFiles: Record<string, string> = {}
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
		...(skills.length > 0 ? { skills: skills.map(({ name, path }) => ({ name, path })) } : {}),
	};
	writeFile(root, 'app-manifest.json', JSON.stringify(manifest, null, 2));
	writeFile(root, 'dist/index.js', 'export default { commands: {} };\n');
	for (const skill of skills) {
		for (const [rel, body] of Object.entries(skill.files)) {
			writeFile(root, `${skill.path}/${rel}`, body);
		}
	}
	for (const [rel, body] of Object.entries(extraFiles)) {
		writeFile(root, rel, body);
	}
	return root;
}

const manifestWithSkills = (skills: Array<{ name: string; path: string }>) => ({ skills }) as never;

function makeMountedApp(
	root: string,
	pluginId: string,
	skills: Array<{ name: string; path: string; files: Record<string, string | Uint8Array> }>
): string {
	const manifest = {
		manifest_version: 5,
		protocol: 1,
		afd_contract: '1.0',
		plugin: {
			id: pluginId,
			title: pluginId,
			version: '0.1.0',
			description: `${pluginId} mounted app.`,
			kind: 'mounted',
			domains: [pluginId],
		},
		mount: { prefix: pluginId, transport: 'http' },
		skills: skills.map(({ name, path }) => ({ name, path })),
	};
	writeFile(root, 'app-manifest.json', JSON.stringify(manifest, null, 2));
	for (const skill of skills) {
		for (const [rel, body] of Object.entries(skill.files)) {
			writeFile(root, `${skill.path}/${rel}`, body);
		}
	}
	return root;
}

const VALID_SKILL_MD = (name: string, body = '# Guide\n') =>
	`---\nname: ${name}\ndescription: Guide for ${name}.\n---\n\n${body}`;

describe('P8-S2 / P8-S3: pre-copy skill validation, hosted private output and desktop skills-index.json', () => {
	it('P8-S2: refuses internal and escaping symlinks inside skill trees with SKILL_SYMLINK_REFUSED', async () => {
		const root = await makeTempDir();
		writeFile(root, 'notes.md', '# shared\n');
		const pkg = makePackagedApp(root, 'demo', [
			{
				name: 'demo-guide',
				path: 'skills/demo-guide',
				files: { 'SKILL.md': VALID_SKILL_MD('demo-guide') },
			},
		]);
		symlinkSync('../../notes.md', join(pkg, 'skills/demo-guide/linked.md'));
		const result = await validateAppSkillsOnDisk(
			pkg,
			manifestWithSkills([{ name: 'demo-guide', path: 'skills/demo-guide' }])
		);
		expect(result.findings.map((r) => r.code)).toContain('SKILL_SYMLINK_REFUSED');

		// Also refuses a symlinked skill directory itself.
		const root2 = await makeTempDir();
		writeFile(root2, 'real-skill/SKILL.md', VALID_SKILL_MD('demo-guide'));
		mkdirSync(join(root2, 'skills'), { recursive: true });
		symlinkSync('../real-skill', join(root2, 'skills/demo-guide'));
		const result2 = await validateAppSkillsOnDisk(
			root2,
			manifestWithSkills([{ name: 'demo-guide', path: 'skills/demo-guide' }])
		);
		expect(result2.findings.map((r) => r.code)).toContain('SKILL_SYMLINK_REFUSED');
	});

	it('P8-S2: enforces strict UTF-8, frontmatter validity, UTF-8 byteLength 64 KiB cap, 16 files/skill and 8 skills/app', async () => {
		const root = await makeTempDir();
		// Invalid UTF-8 bytes.
		writeFile(root, 'skills/bad-utf8/SKILL.md', new Uint8Array([0xff, 0xfe, 0x00]));
		expect(
			(
				await validateAppSkillsOnDisk(
					root,
					manifestWithSkills([{ name: 'bad-utf8', path: 'skills/bad-utf8' }])
				)
			).findings.map((r) => r.code)
		).toContain('SKILL_INVALID_UTF8');

		// Missing / invalid frontmatter.
		writeFile(root, 'skills/bad-fm/SKILL.md', '# No frontmatter\n');
		expect(
			(
				await validateAppSkillsOnDisk(
					root,
					manifestWithSkills([{ name: 'bad-fm', path: 'skills/bad-fm' }])
				)
			).findings.map((r) => r.code)
		).toContain('SKILL_FRONTMATTER_INVALID');

		// Mismatched frontmatter name.
		writeFile(root, 'skills/wrong-name/SKILL.md', VALID_SKILL_MD('other-name'));
		expect(
			(
				await validateAppSkillsOnDisk(
					root,
					manifestWithSkills([{ name: 'wrong-name', path: 'skills/wrong-name' }])
				)
			).findings.map((r) => r.code)
		).toContain('SKILL_FRONTMATTER_INVALID');

		// Multi-byte UTF-8 > 64 KiB while string.length < 65,536.
		const multiByte = 'é'.repeat(33_000); // 33,000 chars, 66,000 UTF-8 bytes > 65,536
		expect(multiByte.length).toBeLessThan(SKILL_FILE_MAX_BYTES);
		writeFile(root, 'skills/big-utf8/SKILL.md', VALID_SKILL_MD('big-utf8', multiByte));
		expect(
			(
				await validateAppSkillsOnDisk(
					root,
					manifestWithSkills([{ name: 'big-utf8', path: 'skills/big-utf8' }])
				)
			).findings.map((r) => r.code)
		).toContain('SKILL_LIMIT_EXCEEDED');

		// > 16 files in one skill.
		writeFile(root, 'skills/many-files/SKILL.md', VALID_SKILL_MD('many-files'));
		for (let i = 0; i < SKILL_MAX_FILES; i += 1) {
			writeFile(root, `skills/many-files/ref-${i}.md`, `ref ${i}\n`);
		}
		expect(
			(
				await validateAppSkillsOnDisk(
					root,
					manifestWithSkills([{ name: 'many-files', path: 'skills/many-files' }])
				)
			).findings.map((r) => r.code)
		).toContain('SKILL_LIMIT_EXCEEDED');

		// > 8 skills per app.
		const nine = Array.from({ length: 9 }, (_, i) => {
			const name = `s-${i}`;
			writeFile(root, `skills/${name}/SKILL.md`, VALID_SKILL_MD(name));
			return { name, path: `skills/${name}` };
		});
		expect(
			(await validateAppSkillsOnDisk(root, manifestWithSkills(nine))).findings.map((r) => r.code)
		).toContain('SKILL_LIMIT_EXCEEDED');
	});

	it('P8-S2: deduplicates identical multi-instance skills and refuses differing copies with DEPLOYMENT_SKILL_CONFLICT', async () => {
		const root = await makeTempDir();
		const pkgA = makeMountedApp(join(root, 'pkg-a'), 'hello', [
			{
				name: 'hello-guide',
				path: 'skills/hello-guide',
				files: { 'SKILL.md': VALID_SKILL_MD('hello-guide', 'same body\n') },
			},
		]);
		const pkgSame = makeMountedApp(join(root, 'pkg-same'), 'hello', [
			{
				name: 'hello-guide',
				path: 'skills/hello-guide',
				files: { 'SKILL.md': VALID_SKILL_MD('hello-guide', 'same body\n') },
			},
		]);
		const pkgDiff = makeMountedApp(join(root, 'pkg-diff'), 'hello', [
			{
				name: 'hello-guide',
				path: 'skills/hello-guide',
				files: { 'SKILL.md': VALID_SKILL_MD('hello-guide', 'DIFFERENT body\n') },
			},
		]);

		const sameToml = writeFile(
			root,
			'same.toml',
			`deployment_version = 4
[workspace]
id = "acme"
[host]
kind = "desktop"
[apps.helloa]
app = "hello"
package = "${pkgA.replace(/\\/g, '/')}"
audience = "person"
transport = "http"
url = "http://127.0.0.1:4101/mcp"
[apps.hellob]
app = "hello"
package = "${pkgSame.replace(/\\/g, '/')}"
prefix = "hellob"
audience = "person"
transport = "http"
url = "http://127.0.0.1:4102/mcp"
`
		);
		const sameCheck = await analyzeDeployment(sameToml);
		expect(sameCheck.refusals, JSON.stringify(sameCheck.refusals)).toEqual([]);
		expect(sameCheck.instanceRefusals, JSON.stringify(sameCheck.instanceRefusals)).toEqual([]);

		const diffToml = writeFile(
			root,
			'diff.toml',
			`deployment_version = 4
[workspace]
id = "acme"
[host]
kind = "desktop"
[apps.helloa]
app = "hello"
package = "${pkgA.replace(/\\/g, '/')}"
audience = "person"
transport = "http"
url = "http://127.0.0.1:4101/mcp"
[apps.hellob]
app = "hello"
package = "${pkgDiff.replace(/\\/g, '/')}"
prefix = "hellob"
audience = "person"
transport = "http"
url = "http://127.0.0.1:4102/mcp"
`
		);
		const diffCheck = await analyzeDeployment(diffToml);
		expect(diffCheck.instanceRefusals.map((r) => r.code)).toContain('DEPLOYMENT_SKILL_CONFLICT');
	});

	it('P8-S2 / P8-S3: hosted writeDeployment moves skills to private skillsOut (0700/0600) and omits them from public site; desktop generates skills-index.json ignoring package copy', async () => {
		const root = await makeTempDir();
		const shell = join(root, 'shell');
		writeFile(
			shell,
			'index.html',
			`<!doctype html><head><meta http-equiv="Content-Security-Policy" content="default-src 'self'; connect-src 'self'; frame-src 'none'"></head><title>Loam</title>`
		);
		const pkg = makePackagedApp(
			join(root, 'pkg'),
			'hello',
			[
				{
					name: 'hello-guide',
					path: 'skills/hello-guide',
					files: {
						'SKILL.md': VALID_SKILL_MD('hello-guide'),
						'references/usage.md': '# Usage\n',
					},
				},
			],
			{
				// Malicious package-supplied skills-index.json must be ignored/overwritten.
				'skills-index.json': JSON.stringify({
					version: 1,
					skills: [{ name: 'use-loam', path: '../escape', files: ['SKILL.md'] }],
				}),
			}
		);

		// 1. Hosted write: skills excluded from public site, written to private skillsOut.
		const hostedToml = writeFile(
			root,
			'hosted.toml',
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
package = "${pkg.replace(/\\/g, '/')}"
`
		);
		const hostedOut = join(root, 'hosted-public');
		const skillsOut = join(root, 'hosted-private-skills');
		const hosted = await writeDeployment({
			config: hostedToml,
			dist: shell,
			out: hostedOut,
			skillsOut,
		});
		expect(hosted.ok, hosted.ok ? '' : JSON.stringify(hosted.refusals)).toBe(true);
		expect(existsSync(join(hostedOut, 'apps/hello/skills/hello-guide/SKILL.md'))).toBe(false);
		expect(existsSync(join(hostedOut, 'apps/hello/skills-index.json'))).toBe(false);
		expect(existsSync(join(skillsOut, 'hello/skills/hello-guide/SKILL.md'))).toBe(true);
		expect(existsSync(join(skillsOut, 'hello/skills/hello-guide/references/usage.md'))).toBe(true);
		if (process.platform !== 'win32') {
			expect(statSync(skillsOut).mode & 0o777).toBe(0o700);
			expect(statSync(join(skillsOut, 'hello/skills/hello-guide/SKILL.md')).mode & 0o777).toBe(
				0o600
			);
		}
		// Default host.skills omitted from projection to keep golden parity.
		if (hosted.ok) expect(hosted.projection.host).not.toHaveProperty('skills');

		// 2. Desktop write with [host] skills = false emits host.skills: false and generates host skills-index.json.
		const desktopToml = writeFile(
			root,
			'desktop.toml',
			`deployment_version = 4
[workspace]
id = "acme"
[host]
kind = "desktop"
skills = false
[apps.hello]
app = "hello"
package = "${pkg.replace(/\\/g, '/')}"
`
		);
		const desktopOut = join(root, 'desktop-out');
		const desktop = await writeDeployment({
			config: desktopToml,
			dist: shell,
			out: desktopOut,
		});
		expect(desktop.ok, desktop.ok ? '' : JSON.stringify(desktop.refusals)).toBe(true);
		if (desktop.ok) expect(desktop.projection.host).toEqual({ kind: 'desktop', skills: false });
		const indexPath = join(desktopOut, 'apps/hello/skills-index.json');
		expect(existsSync(indexPath)).toBe(true);
		const index = JSON.parse(readFileSync(indexPath, 'utf8'));
		expect(index).toEqual({
			version: 1,
			skills: [
				{
					name: 'hello-guide',
					path: 'skills/hello-guide',
					files: ['SKILL.md', 'references/usage.md'],
				},
			],
		});
	});

	it('P8-S2: excludes internal symlinks outside skills/ that resolve into a declared skill directory', async () => {
		const root = await makeTempDir();
		const shell = join(root, 'shell');
		writeFile(
			shell,
			'index.html',
			`<!doctype html><head><meta http-equiv="Content-Security-Policy" content="default-src 'self'; connect-src 'self'; frame-src 'none'"></head><title>Loam</title>`
		);
		const pkg = makePackagedApp(join(root, 'pkg'), 'hello', [
			{
				name: 'hello-guide',
				path: 'skills/hello-guide',
				files: {
					'SKILL.md': VALID_SKILL_MD('hello-guide', '# Secret Hosted Skill\n'),
					'references/secret.md': '# Top Secret\n',
				},
			},
		]);
		// Internal symlink outside `skills/` pointing into the excluded skill file and directory.
		symlinkSync('skills/hello-guide/SKILL.md', join(pkg, 'public-leak.md'));
		symlinkSync('skills/hello-guide', join(pkg, 'public-dir-leak'));

		const hostedToml = writeFile(
			root,
			'hosted.toml',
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
package = "${pkg.replace(/\\/g, '/')}"
`
		);
		const hostedOut = join(root, 'hosted-public');
		const skillsOut = join(root, 'hosted-private-skills');
		const hosted = await writeDeployment({
			config: hostedToml,
			dist: shell,
			out: hostedOut,
			skillsOut,
		});
		expect(hosted.ok, hosted.ok ? '' : JSON.stringify(hosted.refusals)).toBe(true);
		expect(existsSync(join(hostedOut, 'apps/hello/public-leak.md'))).toBe(false);
		expect(existsSync(join(hostedOut, 'apps/hello/public-dir-leak/SKILL.md'))).toBe(false);
		expect(existsSync(join(hostedOut, 'apps/hello/public-dir-leak/references/secret.md'))).toBe(
			false
		);
		expect(existsSync(join(skillsOut, 'hello/skills/hello-guide/SKILL.md'))).toBe(true);
	});

	it('P8-S2: omits refused packaged apps and their skill directories from the hosted public copy', async () => {
		const root = await makeTempDir();
		const shell = join(root, 'shell');
		writeFile(
			shell,
			'index.html',
			`<!doctype html><head><meta http-equiv="Content-Security-Policy" content="default-src 'self'; connect-src 'self'; frame-src 'none'"></head><title>Loam</title>`
		);
		// Refused manifest: declares reserved skill name `use-loam`.
		const refusedPkg = makePackagedApp(join(root, 'pkg-refused'), 'badapp', [
			{
				name: 'use-loam',
				path: 'skills/private-guide',
				files: { 'SKILL.md': VALID_SKILL_MD('use-loam', '# Private Refused Skill\n') },
			},
		]);
		const hostedToml = writeFile(
			root,
			'hosted-refused.toml',
			`deployment_version = 4
[workspace]
id = "acme"
[host]
kind = "hosted"
[identity]
mode = "provider"
organization = "acme"
[apps.badapp]
app = "badapp"
package = "${refusedPkg.replace(/\\/g, '/')}"
`
		);
		const hostedOut = join(root, 'hosted-public');
		const skillsOut = join(root, 'hosted-private-skills');
		const hosted = await writeDeployment({
			config: hostedToml,
			dist: shell,
			out: hostedOut,
			skillsOut,
		});
		expect(hosted.ok, hosted.ok ? '' : JSON.stringify(hosted.refusals)).toBe(true);
		expect(existsSync(join(hostedOut, 'apps/badapp/skills/private-guide/SKILL.md'))).toBe(false);
		expect(existsSync(join(hostedOut, 'apps/badapp'))).toBe(false);
		expect(existsSync(join(skillsOut, 'badapp/skills/private-guide/SKILL.md'))).toBe(false);
	});

	it('P8-S2: suppresses conflicting multi-instance skills across every instance while preserving unrelated skills', async () => {
		const root = await makeTempDir();
		const shell = join(root, 'shell');
		writeFile(
			shell,
			'index.html',
			`<!doctype html><head><meta http-equiv="Content-Security-Policy" content="default-src 'self'; connect-src 'self'; frame-src 'none'"></head><title>Loam</title>`
		);
		const pkgA = makeMountedApp(join(root, 'pkg-a'), 'hello', [
			{
				name: 'hello-conflict',
				path: 'skills/hello-conflict',
				files: { 'SKILL.md': VALID_SKILL_MD('hello-conflict', 'version one\n') },
			},
			{
				name: 'hello-clean',
				path: 'skills/hello-clean',
				files: { 'SKILL.md': VALID_SKILL_MD('hello-clean', 'same everywhere\n') },
			},
		]);
		const pkgB = makeMountedApp(join(root, 'pkg-b'), 'hello', [
			{
				name: 'hello-conflict',
				path: 'skills/hello-conflict',
				files: { 'SKILL.md': VALID_SKILL_MD('hello-conflict', 'version two\n') },
			},
			{
				name: 'hello-clean',
				path: 'skills/hello-clean',
				files: { 'SKILL.md': VALID_SKILL_MD('hello-clean', 'same everywhere\n') },
			},
		]);

		const hostedToml = writeFile(
			root,
			'conflict-hosted.toml',
			`deployment_version = 4
[workspace]
id = "acme"
[host]
kind = "hosted"
[identity]
mode = "provider"
organization = "acme"
[apps.helloa]
app = "hello"
package = "${pkgA.replace(/\\/g, '/')}"
audience = "person"
transport = "http"
url = "http://127.0.0.1:4101/mcp"
[apps.hellob]
app = "hello"
package = "${pkgB.replace(/\\/g, '/')}"
prefix = "hellob"
audience = "person"
transport = "http"
url = "http://127.0.0.1:4102/mcp"
`
		);
		const hostedOut = join(root, 'conflict-public');
		const skillsOut = join(root, 'conflict-skills');
		const written = await writeDeployment({
			config: hostedToml,
			dist: shell,
			out: hostedOut,
			skillsOut,
		});
		expect(written.ok, written.ok ? '' : JSON.stringify(written.refusals)).toBe(true);
		// Conflicting skill is suppressed from EVERY instance (both helloa and hellob).
		expect(existsSync(join(skillsOut, 'helloa/skills/hello-conflict/SKILL.md'))).toBe(false);
		expect(existsSync(join(skillsOut, 'hellob/skills/hello-conflict/SKILL.md'))).toBe(false);
		// Unrelated skill on the surviving instance is preserved.
		expect(existsSync(join(skillsOut, 'helloa/skills/hello-clean/SKILL.md'))).toBe(true);
	});

	it('P8-S2: refuses hosted writeDeployment with app skills when skillsOut is omitted', async () => {
		const root = await makeTempDir();
		const shell = join(root, 'shell');
		writeFile(
			shell,
			'index.html',
			`<!doctype html><head><meta http-equiv="Content-Security-Policy" content="default-src 'self'; connect-src 'self'; frame-src 'none'"></head><title>Loam</title>`
		);
		const pkg = makePackagedApp(join(root, 'pkg'), 'hello', [
			{
				name: 'hello-guide',
				path: 'skills/hello-guide',
				files: { 'SKILL.md': VALID_SKILL_MD('hello-guide') },
			},
		]);
		const hostedToml = writeFile(
			root,
			'hosted-no-skills-out.toml',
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
package = "${pkg.replace(/\\/g, '/')}"
`
		);
		const out = join(root, 'hosted-out');
		const written = await writeDeployment({
			config: hostedToml,
			dist: shell,
			out,
		});
		expect(written.ok).toBe(false);
		expect(written.ok ? [] : written.refusals.map((r) => r.code)).toContain(
			'DEPLOYMENT_PATH_INVALID'
		);
		expect(existsSync(out)).toBe(false);
	});

	it('P8-S2: returns immediately on > 8 declared skills without scanning excess entries and drops bytes past 256 KiB', async () => {
		const root = await makeTempDir();
		// 9 declared skills where skill 9 has invalid UTF-8 and skill 10 is missing:
		// immediate refusal must report ONLY SKILL_LIMIT_EXCEEDED without scanning the directories.
		const nine = Array.from({ length: 9 }, (_, i) => {
			const name = `s-${i}`;
			if (i === 8) {
				writeFile(root, `skills/${name}/SKILL.md`, new Uint8Array([0xff, 0xfe]));
			} else {
				writeFile(root, `skills/${name}/SKILL.md`, VALID_SKILL_MD(name));
			}
			return { name, path: `skills/${name}` };
		});
		const overCount = await validateAppSkillsOnDisk(root, manifestWithSkills(nine));
		expect(overCount.findings.map((f) => f.code)).toEqual(['SKILL_LIMIT_EXCEEDED']);
		expect(overCount.skills).toEqual([]);

		// 5 skills * 60 KiB = 300 KiB > 256 KiB aggregate cap:
		// must stop retaining bytes once aggregate exceeds 256 KiB and return empty skills.
		const rootBig = await makeTempDir();
		const chunk = 'a'.repeat(60_000);
		const five = Array.from({ length: 5 }, (_, i) => {
			const name = `big-${i}`;
			writeFile(rootBig, `skills/${name}/SKILL.md`, VALID_SKILL_MD(name, chunk));
			return { name, path: `skills/${name}` };
		});
		const overBytes = await validateAppSkillsOnDisk(rootBig, manifestWithSkills(five));
		expect(overBytes.findings.map((f) => f.code)).toEqual(['SKILL_LIMIT_EXCEEDED']);
		expect(overBytes.skills).toEqual([]);
	});
});
