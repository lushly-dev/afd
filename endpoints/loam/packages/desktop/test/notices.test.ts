/**
 * #2808: the installers' third-party notices (`scripts/notices.mjs`). A package the app ships must not go out
 * without its notice: the generator finds what ships (crates over normal dependencies, the files a build's module
 * record names), reproduces what each ships, falls back to the standard text of what it declares, and refuses
 * otherwise. Fixtures here; `test/installers/p6-d5.test.ts` checks each real installer carries the file.
 */
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { build } from 'vite';
import { afterAll, describe, expect, it } from 'vitest';
// Both builds' record writer (#3064), so a change to how it writes shows here, not first at `build:notices`.
import { recordModules, writeModuleRecord } from '../../renderer/scripts/module-record.mjs';
import { narrowFastMessages } from '../../web/scripts/narrow-fast-messages.mjs';
import { narrowPreload } from '../../web/scripts/narrow-preload.mjs';
import {
	APPIMAGE_SYSTEM_NOTICES_FILE,
	appImageBundledFiles,
	dedupePackages,
	isFirstPartyLicense,
	LICENSE_TEXTS,
	licenseIds,
	moduleRecordMismatches,
	normalizeText,
	noticeFilesIn,
	npmPackages,
	type Package,
	packageRootOf,
	readModuleRecord,
	referencedCommonLicenses,
	renderAppImageSystemNotices,
	renderNotices,
	resolveDebianAppImagePackages,
	resolveNotices,
	resolveOwnerFromIndex,
	rustCrates,
	SUPPLEMENTS,
} from '../scripts/notices.mjs';

// The real path: macOS's temporary folder is under `/var`, a link to `/private/var`, and `npmPackages` compares a
// record's paths with the repository's real path.
const root = realpathSync(mkdtempSync(join(tmpdir(), 'loam-notices-')));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function write(path: string, text: string): string {
	const file = join(root, path);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, text);
	return file;
}

const labels = (items: { label: string }[] | undefined) => items?.map((item) => item.label);

const LICENSES = join(root, 'licenses');
write('licenses/MIT.txt', 'MIT License\n\nThe standard MIT text.\n');
write('licenses/Apache-2.0.txt', 'Apache License\nVersion 2.0\n');

function crate(name: string, dir: string, extra: Record<string, unknown> = {}) {
	return {
		id: `${name}-id`,
		name,
		version: '1.0.0',
		license: 'MIT',
		manifest_path: join(root, dir, 'Cargo.toml'),
		targets: [{ kind: ['lib'] }],
		...extra,
	};
}

const normal = (pkg: string) => ({ pkg: `${pkg}-id`, dep_kinds: [{ kind: null, target: null }] });

function pkgOf(extra: Partial<Package> = {}): Package {
	return {
		kind: 'npm',
		name: 'pkg',
		version: '1.0.0',
		license: 'MIT',
		authors: [],
		url: null,
		files: [],
		...extra,
	};
}

describe('#2808: third-party notices', () => {
	it("#2808: reads a module record's relative paths back as absolute ones, virtual modules as they are", () => {
		const file = write(
			'record/build-record/modules.json',
			JSON.stringify({
				resolveFrom: '../web',
				modules: ['../web/node_modules/zod/index.js', '\0vite/preload-helper.js'],
			})
		);
		const at = (path: string) => join(root, path).split('\\').join('/');
		expect(readModuleRecord(file)).toEqual({
			resolveFrom: at('record/web'),
			modules: [at('record/web/node_modules/zod/index.js'), '\0vite/preload-helper.js'],
			outputs: {},
		});
		// A record with no modules reads as empty, which `build:notices` then refuses.
		expect(readModuleRecord(write('record/empty.json', '{}')).modules).toEqual([]);
	});

	it("#3064: reads back what the shared writer wrote, as the copilot frame's build writes it", () => {
		// The frame's layout: the record inside `dist/frame/`, beside the files it describes.
		const copilot = join(root, 'roundtrip/copilot');
		const out = join(copilot, 'dist/frame');
		const chunk = write('roundtrip/copilot/dist/frame/bootstrap.js', 'void 0;');
		const html = write('roundtrip/copilot/dist/frame/index.html', '<!doctype html>');
		const source = join(copilot, 'src/frame/bootstrap.ts').split('\\').join('/');
		const tanstack = join(root, 'roundtrip/node_modules/@tanstack/ai/dist/index.js')
			.split('\\')
			.join('/');
		const file = join(out, 'modules.json');
		writeModuleRecord(file, copilot, [source, tanstack, '\0rolldown/runtime.js'], [chunk, html]);
		const at = (path: string) => join(root, path).split('\\').join('/');
		const record = readModuleRecord(file);
		expect(record).toEqual({
			resolveFrom: at('roundtrip/copilot'),
			modules: [source, tanstack, '\0rolldown/runtime.js'],
			outputs: {
				[at('roundtrip/copilot/dist/frame/bootstrap.js')]: expect.stringMatching(/^[0-9a-f]{64}$/),
				[at('roundtrip/copilot/dist/frame/index.html')]: expect.stringMatching(/^[0-9a-f]{64}$/),
			},
		});
		expect(moduleRecordMismatches(record)).toEqual([]);
		// The file itself names no machine's paths, only paths relative to its folder.
		expect(readFileSync(file, 'utf8')).not.toContain(root.split('\\').join('/'));
	});

	it('#3064: refuses a record that no longer describes the built files beside it', () => {
		const dir = join(root, 'stale/dist');
		const chunk = write('stale/dist/main.js', 'one');
		const gone = write('stale/dist/gone.js', 'two');
		const file = join(dir, 'modules.json');
		writeModuleRecord(file, join(root, 'stale'), [], [chunk, gone]);
		writeFileSync(chunk, 'rebuilt');
		rmSync(gone);
		const problems = moduleRecordMismatches(readModuleRecord(file));
		expect(problems).toHaveLength(2);
		expect(problems.find((line) => line.includes('main.js'))).toMatch(/has changed since/);
		expect(problems.find((line) => line.includes('gone.js'))).toMatch(/is missing/);
		// A record from before #3064, with no outputs, cannot show it matches anything.
		expect(
			moduleRecordMismatches(readModuleRecord(write('stale/old.json', '{"modules":[]}')))
		).toEqual([expect.stringMatching(/names no built file/)]);
	});

	it('#2808: takes the crates compiled in, over normal dependencies, without build, dev or proc-macro ones', () => {
		write('crates/a/LICENSE-MIT', 'Copyright (c) A\n');
		write('crates/a/license.rs', '// not a notice');
		write('crates/e/COPYING', 'Copyright (c) E\n');
		const metadata = {
			packages: [
				crate('root', 'crates/root'),
				crate('a', 'crates/a', { license_file: 'LICENSE-MIT' }),
				crate('b', 'crates/b'),
				crate('c', 'crates/c'),
				crate('m', 'crates/m', { targets: [{ kind: ['proc-macro'] }] }),
				crate('d', 'crates/d'),
				crate('e', 'crates/e'),
			],
			resolve: {
				root: 'root-id',
				nodes: [
					{
						id: 'root-id',
						deps: [
							normal('a'),
							{ pkg: 'b-id', dep_kinds: [{ kind: 'build', target: null }] },
							{ pkg: 'c-id', dep_kinds: [{ kind: 'dev', target: null }] },
							normal('m'),
						],
					},
					{ id: 'a-id', deps: [normal('e')] },
					{ id: 'm-id', deps: [normal('d')] },
					{ id: 'e-id', deps: [normal('a')] },
				],
			},
		};
		const crates = rustCrates(metadata);
		expect(crates.map((item) => item.name).sort()).toEqual(['a', 'e']);
		expect(labels(crates.find((item) => item.name === 'a')?.files)).toEqual(['LICENSE-MIT']);
	});

	it('#2808: finds third-party and vendored notices below the top, but none in tests, examples or docs', () => {
		write('scan/LICENSE', 'top');
		write('scan/THIRDPARTYNOTICES', 'vendored from elsewhere');
		write('scan/THIRD-PARTY-LICENSE', 'bundled helpers');
		write('scan/src/polyfill/once_cell/LICENSE-MIT', 'vendored once_cell');
		write('scan/third_party/fiat/LICENSE', 'fiat');
		write('scan/LICENSES/Apache-2.0.txt', 'reuse folder');
		write('scan/tests/fixtures/LICENSE', 'a test fixture');
		write('scan/examples/LICENSE', 'an example');
		write('scan/docs/NOTICE', 'docs');
		write('scan/src/license.rs', 'code');
		write('scan/src/notice.js', 'code');
		expect(labels(noticeFilesIn(join(root, 'scan')))).toEqual([
			'LICENSE',
			'LICENSES/Apache-2.0.txt',
			'THIRD-PARTY-LICENSE',
			'THIRDPARTYNOTICES',
			'src/polyfill/once_cell/LICENSE-MIT',
			'third_party/fiat/LICENSE',
		]);
		expect(labels(noticeFilesIn(join(root, 'scan'), { recursive: false }))).toEqual([
			'LICENSE',
			'LICENSES/Apache-2.0.txt',
			'THIRD-PARTY-LICENSE',
			'THIRDPARTYNOTICES',
		]);
	});

	it('#2808: reproduces what a package ships, else the standard text of each licence it declares', () => {
		const own = pkgOf({
			kind: 'crate',
			name: 'own',
			files: [
				{
					label: 'LICENSE',
					file: write('pkg/own/LICENSE', 'Copyright (c) Own\r\n\r\nText   \r\n'),
				},
			],
		});
		const bare = pkgOf({ kind: 'crate', name: 'bare', license: 'MIT OR Apache-2.0' });
		const [first, second] = resolveNotices([own, bare], {
			licenseTexts: LICENSES,
			supplements: {},
		});
		expect(first?.standard).toBe(false);
		expect(first?.notices).toEqual([{ label: 'LICENSE', text: 'Copyright (c) Own\n\nText' }]);
		expect(second?.standard).toBe(true);
		expect(labels(second?.notices)).toEqual([
			'The standard text of MIT',
			'The standard text of Apache-2.0',
		]);
	});

	it('#2808: refuses a package with no notice, naming every one', () => {
		const unknown = pkgOf({ name: 'unknown-licence', version: '2.0.0', license: 'WTFPL' });
		const undeclared = pkgOf({ name: 'undeclared', version: '2.0.0', license: null });
		const empty = pkgOf({ name: 'empty-expression', version: '2.0.0', license: '()' });
		expect(() =>
			resolveNotices([unknown, undeclared, empty], { licenseTexts: LICENSES, supplements: {} })
		).toThrow(
			/npm unknown-licence@2\.0\.0 ships no licence file, and there is no standard text for WTFPL[\s\S]*npm undeclared@2\.0\.0 ships no licence file and declares no licence[\s\S]*npm empty-expression@2\.0\.0 ships no licence file and declares no licence/
		);
	});

	it('#2808: adds a supplement, and its standard text unless the supplement is its own licence', () => {
		const sdk = write('supplements/sdk.txt', 'Copyright (C) Vendor\n');
		const pkg = pkgOf({ kind: 'crate', name: 'links-a-vendor-lib', authors: ['Someone'] });
		const supplements = { 'crate:links-a-vendor-lib': [{ label: 'vendor.lib', file: sdk }] };
		const [withStandard] = resolveNotices([pkg], { licenseTexts: LICENSES, supplements });
		expect(labels(withStandard?.notices)).toEqual(['The standard text of MIT', 'vendor.lib']);
		const [own] = resolveNotices([pkg], {
			licenseTexts: LICENSES,
			supplements: {
				'crate:links-a-vendor-lib': [{ label: 'its licence', file: sdk, ownLicense: true }],
			},
		});
		expect(labels(own?.notices)).toEqual(['its licence']);
	});

	it('#2808: finds the packages a module record names, the bundler runtime and repository notices among them', () => {
		const repo = join(root, 'repo');
		const store = `${repo}/node_modules/.pnpm`;
		const pkgJson = (dir: string, manifest: object) =>
			write(join(dir, 'package.json').slice(root.length + 1), JSON.stringify(manifest));
		pkgJson(`${store}/zod@4.0.0/node_modules/zod`, {
			name: 'zod',
			version: '4.0.0',
			license: 'MIT',
		});
		write('repo/node_modules/.pnpm/zod@4.0.0/node_modules/zod/LICENSE', 'Copyright (c) Zod\n');
		pkgJson(`${store}/@scope+pkg@1.0.0/node_modules/@scope/pkg`, {
			name: '@scope/pkg',
			version: '1.0.0',
			license: 'Apache-2.0',
		});
		pkgJson(`${repo}/web/node_modules/vite`, { name: 'vite', version: '8.0.0', license: 'MIT' });
		pkgJson(`${repo}/web/node_modules/vite/node_modules/rolldown`, {
			name: 'rolldown',
			version: '1.0.0',
			license: 'MIT',
		});
		pkgJson(`${repo}/web`, { name: 'web', version: '0.1.0' });
		pkgJson(`${repo}/first`, { name: 'first', version: '0.1.0', license: 'MIT' });
		write('repo/first/LICENSE', 'MIT License\n\nCopyright (c) 2026 Lushly\n');
		pkgJson(`${repo}/forked/packages/element`, {
			name: 'element',
			version: '3.0.0',
			license: 'MIT',
		});
		write('repo/forked/NOTICE.md', 'Derived from Upstream, copyright Upstream Corp.\n');
		write('repo/forked/packages/element/LICENSE', 'MIT License\n\nCopyright (c) Upstream Corp.\n');
		write('repo/first/src/a.js', '');
		// Every file the record names exists, as a build's would (#3127).
		write('repo/node_modules/.pnpm/zod@4.0.0/node_modules/zod/v4/classic/index.js', '');
		write('repo/node_modules/.pnpm/@scope+pkg@1.0.0/node_modules/@scope/pkg/dist/index.js', '');
		write('repo/web/src/main.ts', '');
		write('repo/forked/packages/element/dist/index.js', '');
		write('elsewhere/x.js', '');
		const record = {
			resolveFrom: `${repo}/web`,
			modules: [
				`${store}/zod@4.0.0/node_modules/zod/v4/classic/index.js`,
				`${store}/@scope+pkg@1.0.0/node_modules/@scope/pkg/dist/index.js`,
				'\0vite/preload-helper.js',
				'\0rolldown/runtime.js',
				`${repo}/web/src/main.ts`,
				`${repo}/first/src/a.js`,
				`${repo}/forked/packages/element/dist/index.js`,
			],
		};
		const found = npmPackages([record], { repoRoot: repo });
		expect(found.map((pkg) => `${pkg.kind}:${pkg.name}@${pkg.version}`).sort()).toEqual([
			'npm:@scope/pkg@1.0.0',
			'npm:rolldown@1.0.0',
			'npm:vite@8.0.0',
			'npm:zod@4.0.0',
			'workspace:element@3.0.0',
		]);
		expect(labels(found.find((pkg) => pkg.name === 'element')?.files)).toEqual([
			'forked/NOTICE.md',
			'forked/packages/element/LICENSE',
		]);
		// The scoped package ships nothing: the standard text of what it declares.
		const [scoped] = resolveNotices(
			found.filter((pkg) => pkg.name === '@scope/pkg'),
			{ licenseTexts: LICENSES, supplements: {} }
		);
		expect(labels(scoped?.notices)).toEqual(['The standard text of Apache-2.0']);

		expect(() =>
			npmPackages([{ resolveFrom: `${repo}/web`, modules: ['\0commonjs-helpers.js'] }], {
				repoRoot: repo,
			})
		).toThrow(/an unknown virtual module/);
		expect(() =>
			npmPackages([{ resolveFrom: `${repo}/web`, modules: [join(root, 'elsewhere/x.js')] }], {
				repoRoot: repo,
			})
		).toThrow(/outside the repository/);
	});

	it("#2808: finds the packages of a record the web build's own plugins had a part in", async () => {
		const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));
		const web = at('../../web');
		const file = join(root, 'web-record/modules.json');
		// The chrome's notice, as the page loads it: a lazy import, over the library whose error codes are narrowed.
		await build({
			configFile: false,
			logLevel: 'silent',
			root: web,
			base: './',
			publicDir: false,
			plugins: [narrowFastMessages(), narrowPreload(), recordModules(file, web)],
			build: {
				outDir: join(root, 'web-record/dist'),
				modulePreload: false,
				rolldownOptions: {
					input: at('../../chrome/dist/elements/notice-loader.js'),
					preserveEntrySignatures: 'strict',
				},
			},
		});
		const record = readModuleRecord(file);
		expect(moduleRecordMismatches(record)).toEqual([]);
		// Both plugins had something to change, and the library's own file still stands for its codes.
		expect(record.modules).toContain('\0vite/preload-helper.js');
		expect(record.modules.some((id) => /\/fast-element\/dist\/esm\/interfaces\.js$/.test(id))).toBe(
			true
		);
		const found = npmPackages([record], { repoRoot: at('../../../../..') });
		expect(found.map(({ name }) => name)).toEqual(
			expect.arrayContaining(['vite', '@lushly-dev/fast-element'])
		);
	});

	it('#3127: names a recorded module that is missing, with the repository reached through a link', () => {
		const real = join(root, 'linked-real');
		write('linked-real/package.json', JSON.stringify({ name: 'linked', version: '0.1.0' }));
		write('linked-real/src/here.ts', '');
		// macOS's temporary folder is a link (`/var` to `/private/var`); a junction needs no rights on Windows.
		const link = join(root, 'linked');
		symlinkSync(real, link, process.platform === 'win32' ? 'junction' : 'dir');
		const at = (path: string) => join(link, path).split('\\').join('/');
		const record = (...modules: string[]) => [{ resolveFrom: link, modules }];
		expect(npmPackages(record(at('src/here.ts')), { repoRoot: link })).toEqual([]);
		const missing = [at('src/gone.ts'), at('node_modules/zod/index.js')];
		let message = '';
		try {
			npmPackages(record(at('src/here.ts'), ...missing), { repoRoot: link });
		} catch (error) {
			message = (error as Error).message;
		}
		// Each missing file named as missing, not as outside the repository or in no package.
		expect(message.split('\n- ').slice(1)).toEqual(
			missing.map((id) => `a recorded module that is missing: ${id}`)
		);
	});

	it('#2808: keeps one entry for two pnpm copies of one version, labelled within each copy, in any order', () => {
		const copy = (peer: string, files: string[]) =>
			pkgOf({
				files: files.map((name) => ({
					label: name,
					file: write(`store/pkg@1.0.0_${peer}/node_modules/pkg/${name}`, `${name} of pkg\n`),
				})),
			});
		const a = copy('peerA', ['LICENSE']);
		const b = copy('peerB', ['LICENSE', 'NOTICE']);
		const one = dedupePackages([a, b, pkgOf({ version: '2.0.0' })]);
		expect(one.map((pkg) => `${pkg.name}@${pkg.version}`)).toEqual(['pkg@1.0.0', 'pkg@2.0.0']);
		expect(labels(one[0]?.files)).toEqual(['LICENSE', 'NOTICE']);
		expect(labels(dedupePackages([b, a])[0]?.files)).toEqual(['LICENSE', 'NOTICE']);
	});

	it('#2808: renders the same bytes for the same packages in any order, each distinct text once', () => {
		const make = (name: string, text: string) => ({
			...pkgOf({ name }),
			standard: false,
			notices: [{ label: 'LICENSE', text }],
		});
		const packages = [make('b', 'shared'), make('a', 'only a'), make('c', 'shared')];
		const render = (list: typeof packages) =>
			renderNotices({
				product: 'Loam',
				version: '0.1.0',
				sections: [{ title: 'npm', packages: list }],
			});
		const text = render(packages);
		expect(render([...packages].reverse())).toBe(text);
		expect(text.match(/^-------- \[\d+\]/gm)).toHaveLength(2);
		expect(text).toMatch(/^a 1\.0\.0\n {2}Licence: MIT\n {2}\[1\] LICENSE$/m);
		expect(text).toMatch(/^b 1\.0\.0\n {2}Licence: MIT\n {2}\[2\] LICENSE$/m);
		expect(text).toMatch(/^c 1\.0\.0\n {2}Licence: MIT\n {2}\[2\] LICENSE$/m);
		expect(text.endsWith('shared\n')).toBe(true);
	});

	it('#2808: reads licence expressions, package roots and Lushly-only licences', () => {
		expect(licenseIds('(MIT OR Apache-2.0) AND Unicode-3.0')).toEqual([
			'MIT',
			'Apache-2.0',
			'Unicode-3.0',
		]);
		expect(licenseIds('MIT/Apache-2.0')).toEqual(['MIT', 'Apache-2.0']);
		expect(licenseIds('Apache-2.0 WITH LLVM-exception OR MIT')).toEqual([
			'Apache-2.0',
			'LLVM-exception',
			'MIT',
		]);
		expect(packageRootOf('/r/node_modules/.pnpm/a@1/node_modules/@s/p/dist/x.js')).toBe(
			'/r/node_modules/.pnpm/a@1/node_modules/@s/p'
		);
		expect(packageRootOf('/r/packages/core/dist/x.js')).toBeNull();
		expect(isFirstPartyLicense('MIT License\n\nCopyright (c) 2026 Lushly Dev\n')).toBe(true);
		expect(isFirstPartyLicense('MIT License\n\nCopyright (c) Microsoft Corporation.\n')).toBe(
			false
		);
		expect(
			isFirstPartyLicense('MIT License\n\nCopyright (c) 2026 Lushly\nCopyright 2024 Upstream\n')
		).toBe(false);
		expect(isFirstPartyLicense('MIT License\n\nCopyright (c) 2026 Lushly\n© 2024 Upstream\n')).toBe(
			false
		);
		expect(isFirstPartyLicense('Some notice')).toBe(false);
		expect(normalizeText('﻿\n\na  \r\nb\n\n')).toBe('a\nb');
	});

	it('#2808: the committed standard texts and supplements are real files', () => {
		for (const id of ['MIT', 'Apache-2.0', 'BSD-3-Clause', 'MPL-2.0', 'Zlib']) {
			expect(readFileSync(join(LICENSE_TEXTS, `${id}.txt`), 'utf8').length).toBeGreaterThan(500);
		}
		const all = Object.values(SUPPLEMENTS).flat();
		expect(all.length).toBeGreaterThan(0);
		for (const supplement of all) {
			expect(readFileSync(supplement.file, 'utf8')).toMatch(/Copyright \([cC]\)/);
		}
	});

	it('#3838: scans bundled AppImage shared libraries, ELF helpers, AppRun and hooks, excluding Loam binaries, resources, and symlinks', () => {
		const appDir = join(root, 'appimage-scan');
		const linkedDir = join(root, 'appimage-linked-outside');
		const elf = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]);
		const writeBin = (rel: string, content: Buffer | string) => {
			const full = join(appDir, rel);
			mkdirSync(dirname(full), { recursive: true });
			writeFileSync(full, content);
		};
		mkdirSync(linkedDir, { recursive: true });
		writeFileSync(join(linkedDir, 'liboutside.so.1'), elf);
		writeBin('AppRun', '#!/bin/sh\n');
		writeBin('AppRun.wrapped', elf);
		writeBin('usr/bin/loam-desktop', elf);
		writeBin('usr/bin/xdg-dbus-proxy', elf);
		writeBin('usr/lib/libgtk-3.so.0', elf);
		writeBin('usr/lib/webkit2gtk-4.1/injected-bundle/libwebkit2gtkinjectedbundle.so', elf);
		writeBin('usr/libexec/webkit2gtk-4.1/WebKitWebProcess', elf);
		writeBin('usr/lib/Loam/THIRD_PARTY_NOTICES.txt', 'notices');
		writeBin('usr/lib/Loam/not-a-system-lib.so', elf);
		writeBin('apprun-hooks/linuxdeploy-plugin-gtk.sh', '#!/bin/sh\n');
		writeBin('usr/share/glib-2.0/schemas/gschemas.compiled', 'data');
		// Use a directory junction on Windows (requires no elevated symlink privilege) and a file symlink on POSIX.
		symlinkSync(
			linkedDir,
			join(appDir, 'usr/lib/linked-dir'),
			process.platform === 'win32' ? 'junction' : 'dir'
		);
		if (process.platform !== 'win32') {
			symlinkSync('libgtk-3.so.0', join(appDir, 'usr/lib/libgtk-3.so'));
		}

		expect(
			appImageBundledFiles(appDir, {
				ownBinaries: ['loam-desktop'],
				excludeDirs: ['usr/lib/Loam'],
			})
		).toEqual([
			'AppRun',
			'AppRun.wrapped',
			'apprun-hooks/linuxdeploy-plugin-gtk.sh',
			'usr/bin/xdg-dbus-proxy',
			'usr/lib/libgtk-3.so.0',
			'usr/lib/webkit2gtk-4.1/injected-bundle/libwebkit2gtkinjectedbundle.so',
			'usr/libexec/webkit2gtk-4.1/WebKitWebProcess',
		]);
		expect(APPIMAGE_SYSTEM_NOTICES_FILE).toBe('APPIMAGE_SYSTEM_NOTICES.txt');
		// Unreadable / missing scan root propagates instead of returning an empty list.
		expect(() => appImageBundledFiles(join(root, 'does-not-exist'))).toThrow();
	});

	it('#3838: resolves Debian packages, bundler helpers, and referenced common-licenses, failing closed on ambiguity or gaps', () => {
		const index = {
			byPath: new Map<string, string | Set<string>>([
				['/usr/lib/x86_64-linux-gnu/libgtk-3.so.0.2409.32', 'libgtk-3-0t64:amd64'],
				['/lib/x86_64-linux-gnu/libglib-2.0.so.0', 'libglib2.0-0t64:amd64'],
				['/usr/libexec/webkit2gtk-4.1/WebKitWebProcess', 'libwebkit2gtk-4.1-0:amd64'],
			]),
			byBasename: new Map([
				[
					'libgtk-3.so.0.2409.32',
					[{ path: '/usr/lib/x86_64-linux-gnu/libgtk-3.so.0.2409.32', pkg: 'libgtk-3-0t64:amd64' }],
				],
				[
					'plugin.so',
					[
						{ path: '/usr/lib/pkg-a/plugin.so', pkg: 'pkg-a:amd64' },
						{ path: '/usr/lib/pkg-b/plugin.so', pkg: 'pkg-b:amd64' },
					],
				],
			]),
		};
		expect(
			resolveOwnerFromIndex('usr/lib/libgtk-3.so.0', index, {
				multiarch: 'x86_64-linux-gnu',
				exists: (p) => p === '/usr/lib/x86_64-linux-gnu/libgtk-3.so.0',
				realpath: () => '/usr/lib/x86_64-linux-gnu/libgtk-3.so.0.2409.32',
			})
		).toBe('libgtk-3-0t64:amd64');
		expect(
			resolveOwnerFromIndex('usr/lib/libglib-2.0.so.0', index, {
				multiarch: 'x86_64-linux-gnu',
				exists: () => false,
			})
		).toBe('libglib2.0-0t64:amd64');
		expect(
			resolveOwnerFromIndex('usr/libexec/webkit2gtk-4.1/WebKitWebProcess', index, {
				multiarch: 'x86_64-linux-gnu',
				exists: () => false,
			})
		).toBe('libwebkit2gtk-4.1-0:amd64');
		expect(
			resolveOwnerFromIndex('usr/lib/libmystery.so.9', index, {
				multiarch: 'x86_64-linux-gnu',
				exists: () => false,
			})
		).toBeNull();
		// Equally plausible competing owners must fail closed instead of picking lexicographically first.
		expect(() =>
			resolveOwnerFromIndex('usr/lib/plugin.so', index, {
				multiarch: 'x86_64-linux-gnu',
				exists: () => false,
			})
		).toThrow(/ambiguous Debian package ownership.*pkg-a:amd64, pkg-b:amd64/);

		const sharedLgpl =
			'Format: https://www.debian.org/doc/packaging-manuals/copyright-format/1.0/\nSee /usr/share/common-licenses/LGPL-2.1 and /usr/share/common-licenses/GPL-2.\n';
		expect(referencedCommonLicenses(sharedLgpl)).toEqual(['GPL-2', 'LGPL-2.1']);

		const resolved = resolveDebianAppImagePackages(
			[
				'AppRun',
				'AppRun.wrapped',
				'apprun-hooks/linuxdeploy-plugin-gtk.sh',
				'usr/lib/libgtk-3.so.0',
				'usr/lib/libgdk-3.so.0',
				'usr/lib/libglib-2.0.so.0',
			],
			{
				queryOwner: (file) =>
					file.includes('glib') ? 'libglib2.0-0t64:amd64' : 'libgtk-3-0t64:amd64',
				queryMeta: (pkgId) =>
					pkgId.startsWith('libglib')
						? {
								name: 'libglib2.0-0t64',
								arch: 'amd64',
								version: '2.80.0-6ubuntu3',
								sourceName: 'glib2.0',
								sourceVersion: '2.80.0-6ubuntu3',
								homepage: 'https://www.gtk.org/',
							}
						: {
								name: 'libgtk-3-0t64',
								arch: 'amd64',
								version: '3.24.41-4ubuntu1',
								sourceName: 'gtk+3.0',
								sourceVersion: '3.24.41-4ubuntu1',
								homepage: 'https://www.gtk.org/',
							},
				readCopyright: (name) => ({ path: `/usr/share/doc/${name}/copyright`, text: sharedLgpl }),
				readCommonLicense: (name) => ({
					path: `/usr/share/common-licenses/${name}`,
					text: `Full text of ${name}`,
				}),
			}
		);
		expect(resolved.map((p) => p.name)).toEqual([
			'appimagekit-apprun',
			'libglib2.0-0t64',
			'libgtk-3-0t64',
			'linuxdeploy-plugin-gtk',
		]);
		expect(resolved.find((p) => p.name === 'appimagekit-apprun')?.files).toEqual([
			'AppRun',
			'AppRun.wrapped',
		]);
		expect(resolved.find((p) => p.name === 'libgtk-3-0t64')?.files).toEqual([
			'usr/lib/libgdk-3.so.0',
			'usr/lib/libgtk-3.so.0',
		]);

		const rendered = renderAppImageSystemNotices({
			product: 'Loam',
			version: '0.1.0',
			osRelease: 'Ubuntu 24.04 LTS',
			arch: 'x64',
			packages: resolved,
		});
		const renderedAgain = renderAppImageSystemNotices({
			product: 'Loam',
			version: '0.1.0',
			osRelease: 'Ubuntu 24.04 LTS',
			arch: 'x64',
			packages: [...resolved].reverse(),
		});
		expect(rendered).toBe(renderedAgain);
		expect(rendered).toContain('LGPL / GPL Corresponding Source and Library Replacement Notice');
		expect(rendered).toContain('--appimage-extract');
		expect(rendered).toContain('apt-get source');
		expect(rendered).toContain('Source package: gtk+3.0 (3.24.41-4ubuntu1)');
		expect(rendered).toContain('Bundled files: AppRun, AppRun.wrapped');
		expect(rendered).toContain('Bundled files: apprun-hooks/linuxdeploy-plugin-gtk.sh');
		expect(rendered).toContain('Full text of LGPL-2.1');
		expect(rendered).toContain('Full text of GPL-2');
		// Deduplicated texts: MIT (AppRun + gtk hook share [1]), sharedLgpl ([2]), GPL-2 ([3]), LGPL-2.1 ([4]).
		expect(rendered).toContain('Notice texts (4)');
		expect(rendered).toMatch(/\/usr\/share\/common-licenses\/LGPL-2\.1/);

		// Unattributed bundled library or unknown hook fails closed.
		expect(() =>
			resolveDebianAppImagePackages(['usr/lib/libunknown.so.1', 'apprun-hooks/unknown.sh'], {
				queryOwner: () => null,
			})
		).toThrow(/unattributed bundled file: usr\/lib\/libunknown\.so\.1/);

		// Ambiguous ownership fails closed through resolveDebianAppImagePackages as well.
		expect(() =>
			resolveDebianAppImagePackages(['usr/lib/plugin.so'], {
				queryOwner: (file) =>
					resolveOwnerFromIndex(file, index, {
						multiarch: 'x86_64-linux-gnu',
						exists: () => false,
					}),
			})
		).toThrow(/ambiguous Debian package ownership.*pkg-a:amd64, pkg-b:amd64/);

		// Missing Debian copyright file fails closed.
		expect(() =>
			resolveDebianAppImagePackages(['usr/lib/libnocopy.so.1'], {
				queryOwner: () => 'libnocopy:amd64',
				queryMeta: () => ({
					name: 'libnocopy',
					arch: 'amd64',
					version: '1.0',
					sourceName: 'nocopy',
					sourceVersion: '1.0',
					homepage: null,
				}),
				readCopyright: () => null,
			})
		).toThrow(/missing Debian copyright file for package: libnocopy/);

		// Missing referenced /usr/share/common-licenses/* text fails closed.
		expect(() =>
			resolveDebianAppImagePackages(['usr/lib/libmissingcommon.so.1'], {
				queryOwner: () => 'libmissingcommon:amd64',
				queryMeta: () => ({
					name: 'libmissingcommon',
					arch: 'amd64',
					version: '1.0',
					sourceName: 'missingcommon',
					sourceVersion: '1.0',
					homepage: null,
				}),
				readCopyright: () => ({
					path: '/usr/share/doc/libmissingcommon/copyright',
					text: 'Licensed under /usr/share/common-licenses/LGPL-9.9.',
				}),
				readCommonLicense: () => null,
			})
		).toThrow(/libmissingcommon references missing \/usr\/share\/common-licenses\/LGPL-9\.9/);
	});

	it('#3838: in-app notices viewer fetches meta and notices, filters text, and loads Rust std HTML in an empty-sandbox iframe', async () => {
		const viewerDir = fileURLToPath(new URL('../src-tauri/notices-viewer', import.meta.url));
		const html = readFileSync(join(viewerDir, 'index.html'), 'utf8');
		const js = readFileSync(join(viewerDir, 'notices.js'), 'utf8');

		// Verify the HTML pins a strict empty sandbox token list on the Rust std iframe and strict CSP meta.
		expect(html).toMatch(/<iframe[^>]*id="frame-rust-std"[^>]*\bsandbox=""/);
		expect(html).toContain("connect-src 'self'");
		expect(html).not.toContain('ipc:');

		// Build a minimal DOM from the exact ids declared in index.html and execute notices.js against mocked fetch.
		type StubEl = {
			id: string;
			hidden: boolean;
			textContent: string;
			value: string;
			src: string;
			tabIndex: number;
			attrs: Map<string, string>;
			listeners: Map<string, ((event?: unknown) => void)[]>;
			addEventListener(type: string, fn: (event?: unknown) => void): void;
			setAttribute(k: string, v: string): void;
			getAttribute(k: string): string | undefined;
			focus(): void;
			dispatch(type: string, event?: unknown): void;
		};
		const makeEl = (id: string, hidden = false): StubEl => ({
			id,
			hidden,
			textContent: '',
			value: '',
			src: '',
			tabIndex: 0,
			attrs: new Map(),
			listeners: new Map(),
			addEventListener(type, fn) {
				const list = this.listeners.get(type) ?? [];
				list.push(fn);
				this.listeners.set(type, list);
			},
			setAttribute(k, v) {
				this.attrs.set(k, v);
			},
			getAttribute(k) {
				return this.attrs.get(k);
			},
			focus() {},
			dispatch(type, event) {
				for (const fn of this.listeners.get(type) ?? []) fn(event);
			},
		});

		const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1] as string);
		const elements = new Map<string, StubEl>(
			ids.map((id) => [
				id,
				makeEl(
					id,
					html.includes(`id="${id}"`) && new RegExp(`id="${id}"[^>]*\\bhidden\\b`).test(html)
				),
			])
		);
		const documentStub = {
			documentElement: { dataset: { theme: 'system' } },
			getElementById: (id: string) => elements.get(id) ?? null,
		};
		const fetchStub = async (url: string) => {
			if (url === '/meta.json') {
				return {
					ok: true,
					json: async () => ({
						product: 'Loam',
						version: '0.1.0',
						files: { thirdParty: true, rustStd: true, appImage: true },
					}),
				};
			}
			if (url === '/notices/third-party.txt') {
				return {
					ok: true,
					text: async () => 'Third-party notices for Loam 0.1.0\ntauri 2.12.7\nzod 4.0.0\n',
				};
			}
			if (url === '/notices/appimage-system.txt') {
				return {
					ok: true,
					text: async () => 'Bundled system library notices\nlibgtk-3-0t64\n',
				};
			}
			return { ok: false, text: async () => '' };
		};

		const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
		runInNewContext(js, { document: documentStub, fetch: fetchStub });
		await flush();

		expect(elements.get('product-heading')?.textContent).toBe('Loam 0.1.0');
		expect(elements.get('tab-appimage')?.hidden).toBe(false);
		expect(elements.get('content-third-party')?.textContent).toContain('tauri 2.12.7');

		// Filtering narrows visible lines and updates match status.
		const searchInput = elements.get('search-input') as StubEl;
		searchInput.value = 'zod';
		searchInput.dispatch('input');
		expect(elements.get('content-third-party')?.textContent).toBe('zod 4.0.0');
		expect(elements.get('search-status')?.textContent).toBe('1 matching line');

		// Switching to Rust Standard Library hides the text search bar and points the sandboxed iframe at /notices/rust-std.html.
		elements.get('tab-rust-std')?.dispatch('click');
		await flush();
		expect(elements.get('search-bar')?.hidden).toBe(true);
		expect(elements.get('frame-rust-std')?.hidden).toBe(false);
		expect(elements.get('frame-rust-std')?.src).toBe('/notices/rust-std.html');

		// Switching to Bundled System Libraries loads APPIMAGE_SYSTEM_NOTICES.txt.
		searchInput.value = '';
		elements.get('tab-appimage')?.dispatch('click');
		await flush();
		expect(elements.get('content-appimage')?.textContent).toContain('libgtk-3-0t64');
	});
});
