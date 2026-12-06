/**
 * The desktop app's third-party notices (#2808): which third-party code the installers carry, and the notice
 * text each piece needs, rendered as one deterministic `THIRD_PARTY_NOTICES.txt`. `build-notices.mjs` feeds it
 * the real inputs; `test/notices.test.ts` feeds it fixtures.
 *
 * - Rust: the crates `cargo metadata` resolves from the desktop crate over normal dependencies, for every desktop
 *   target at once, so one file serves every installer and lists some crates a given platform does not build.
 *   Build dependencies, dev dependencies and proc macros run at build time and ship nothing.
 * - npm: the packages whose files the web shell's and copilot frame's builds put into their output (each build's
 *   module record), the bundler's own runtime helpers among them, and the scoped-registry polyfill the binary
 *   embeds (#2793). A file of this repository counts when a licence or notice beside it, or in a folder above it,
 *   is anything but Lushly's own MIT licence, as FAST-AF's Microsoft notice is.
 *
 * Each package's notices are the licence, copying, notice and third-party files anywhere in its source (but its
 * tests, benches, examples, fuzz targets and docs), plus any supplement below. A package that ships none gets the
 * standard text of each licence its manifest declares; one with no declared licence, or a licence with no standard
 * text here, stops the build, so nothing ships without its notice.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
	closeSync,
	existsSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	realpathSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SUPPLEMENT_DIR = join(HERE, 'notices', 'supplements');

/** The standard licence texts (SPDX license-list-data), for a package that ships no licence file. */
export const LICENSE_TEXTS = join(HERE, 'notices', 'licenses');

/**
 * Notices a package's source does not carry. The WebView2 SDK's static loader, which `webview2-com-sys` links into
 * the Windows binary, under the licence of the SDK's NuGet package (`Microsoft.Web.WebView2`); and the polyfill's
 * copyright header and the licence the header links (polymer.github.io/LICENSE.txt). `ownLicense` marks a supplement
 * that is the package's own licence text, so the standard text of what it declares is not added beside it.
 */
export const SUPPLEMENTS = {
	'crate:webview2-com-sys': [
		{
			label:
				'WebView2LoaderStatic.lib, from the Microsoft WebView2 SDK (NuGet Microsoft.Web.WebView2): LICENSE.txt',
			file: join(SUPPLEMENT_DIR, 'microsoft-webview2-sdk-LICENSE.txt'),
		},
	],
	'npm:@webcomponents/scoped-custom-element-registry': [
		{
			label: 'The copyright header of scoped-custom-element-registry.min.js',
			file: join(SUPPLEMENT_DIR, 'scoped-custom-element-registry-header.txt'),
			ownLicense: true,
		},
		{
			label: 'The licence its header links: http://polymer.github.io/LICENSE.txt',
			file: join(SUPPLEMENT_DIR, 'polymer-LICENSE.txt'),
			ownLicense: true,
		},
	],
};

/** The bundler's virtual modules: each names the package whose code it is, found from the one before it. */
const VIRTUAL = [
	{ prefix: '\0vite/', chain: ['vite'] },
	{ prefix: '\0rolldown/', chain: ['vite', 'rolldown'] },
];

/** The desktop targets the notices cover, so one file serves every installer. */
export const DESKTOP_TARGETS = [
	'x86_64-unknown-linux-gnu',
	'aarch64-unknown-linux-gnu',
	'x86_64-pc-windows-msvc',
	'aarch64-pc-windows-msvc',
	'x86_64-apple-darwin',
	'aarch64-apple-darwin',
];

const NOTICE_NAME = /^(licen[cs]e|copying|copyright|notice|unlicense|ofl|third[-_ ]?party)/i;
const CODE_EXTENSION =
	/\.(c|cc|cjs|cpp|cts|css|d\.ts|go|h|hpp|html|java|js|json|map|mjs|mts|py|rs|sh|toml|ts|yaml|yml)$/i;
/** Folders whose files a package does not ship: a notice there is no notice for what it ships. */
const UNSHIPPED_DIR = /^(\.git|\.github|benches|docs?|examples?|fuzz|node_modules|target|tests?)$/i;

const BOM = 0xfeff;

/** A notice text as it is compared and printed: no BOM, LF line ends, no trailing spaces or edge blank lines. */
export function normalizeText(text) {
	return (text.charCodeAt(0) === BOM ? text.slice(1) : text)
		.replace(/\r\n?/g, '\n')
		.split('\n')
		.map((line) => line.trimEnd())
		.join('\n')
		.replace(/^\n+|\n+$/g, '');
}

function isNoticeName(name) {
	return NOTICE_NAME.test(name) && !CODE_EXTENSION.test(name);
}

function posix(path) {
	return path.split(sep).join('/');
}

function byLabel(a, b) {
	return a.label < b.label ? -1 : a.label > b.label ? 1 : 0;
}

/**
 * The notice files under `dir` as `{ label, file }`, `label` the path from `base` with forward slashes, sorted by
 * label so every platform orders them alike. `recursive` also reads every folder below but the unshipped ones;
 * a REUSE `LICENSES/` folder's files all count.
 */
export function noticeFilesIn(dir, { base = dir, recursive = true } = {}) {
	const out = [];
	const visit = (current, all) => {
		let entries;
		try {
			entries = readdirSync(current, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const path = join(current, entry.name);
			if (entry.isFile() && (all || isNoticeName(entry.name))) {
				out.push({ label: posix(relative(base, path)), file: path });
			} else if (entry.isDirectory()) {
				if (/^licen[cs]es$/i.test(entry.name)) visit(path, true);
				else if (recursive && !UNSHIPPED_DIR.test(entry.name)) visit(path, all);
			}
		}
	};
	visit(dir, false);
	return out.sort(byLabel);
}

/** The SPDX identifiers an expression names: `MIT OR Apache-2.0`, `(MIT AND Zlib)`, `MIT/Apache-2.0`. */
export function licenseIds(expression) {
	return [
		...new Set(
			expression
				.split(/\s+(?:AND|OR)\s+|\s+WITH\s+|[()/]/)
				.map((part) => part.trim())
				.filter(Boolean)
		),
	];
}

function standardTexts(expression, licenseTexts) {
	const files = [];
	const missing = [];
	for (const id of licenseIds(expression)) {
		const file = join(licenseTexts, `${id}.txt`);
		if (existsSync(file)) files.push({ label: `The standard text of ${id}`, file });
		else missing.push(id);
	}
	return { files, missing };
}

/**
 * Each package's notice texts: its own files and supplements, else the standard text of each licence it declares.
 * Throws one error naming every package left without a notice.
 */
export function resolveNotices(
	packages,
	{ licenseTexts = LICENSE_TEXTS, supplements = SUPPLEMENTS } = {}
) {
	const problems = [];
	const resolved = packages.map((pkg) => {
		const id = `${pkg.kind} ${pkg.name}@${pkg.version}`;
		const extra = supplements[`${pkg.kind}:${pkg.name}`] ?? [];
		let notices = [...pkg.files, ...extra];
		let standard = false;
		if (pkg.files.length === 0 && !extra.some((item) => item.ownLicense)) {
			standard = true;
			if (!pkg.license || licenseIds(pkg.license).length === 0) {
				problems.push(`${id} ships no licence file and declares no licence`);
			} else {
				const { files, missing } = standardTexts(pkg.license, licenseTexts);
				if (missing.length > 0)
					problems.push(
						`${id} ships no licence file, and there is no standard text for ${missing.join(', ')} in ${licenseTexts}`
					);
				notices = [...files, ...extra];
			}
		}
		return {
			...pkg,
			standard,
			notices: notices.map(({ label, file }) => ({
				label,
				text: normalizeText(readFileSync(file, 'utf8')),
			})),
		};
	});
	if (problems.length > 0) {
		throw new Error(`Third-party notices are missing (#2808):\n- ${problems.join('\n- ')}`);
	}
	return resolved;
}

/** The crates compiled into the app: from the root over normal dependencies, without proc macros or the root. */
export function rustCrates(metadata) {
	const packages = new Map(metadata.packages.map((pkg) => [pkg.id, pkg]));
	const nodes = new Map(metadata.resolve.nodes.map((node) => [node.id, node]));
	const root = metadata.resolve.root;
	const seen = new Set([root]);
	const stack = [root];
	while (stack.length > 0) {
		const node = nodes.get(stack.pop());
		for (const dep of node?.deps ?? []) {
			if (seen.has(dep.pkg) || !dep.dep_kinds.some((kind) => kind.kind === null)) continue;
			const pkg = packages.get(dep.pkg);
			if (pkg.targets.some((target) => target.kind.includes('proc-macro'))) continue;
			seen.add(dep.pkg);
			stack.push(dep.pkg);
		}
	}
	seen.delete(root);
	return [...seen].map((id) => {
		const pkg = packages.get(id);
		const dir = dirname(pkg.manifest_path);
		const files = noticeFilesIn(dir);
		if (pkg.license_file) {
			const file = resolve(dir, pkg.license_file);
			const label = posix(relative(dir, file));
			if (!files.some((item) => item.label === label)) files.push({ label, file });
			files.sort(byLabel);
		}
		return {
			kind: 'crate',
			name: pkg.name,
			version: pkg.version,
			license: pkg.license ?? null,
			authors: pkg.authors ?? [],
			url: pkg.repository ?? pkg.homepage ?? null,
			files,
		};
	});
}

function readJson(file) {
	return JSON.parse(readFileSync(file, 'utf8'));
}

function npmLicense(manifest) {
	if (typeof manifest.license === 'string') return manifest.license;
	if (manifest.license?.type) return manifest.license.type;
	if (Array.isArray(manifest.licenses))
		return manifest.licenses.map((item) => item.type ?? item).join(' OR ');
	return null;
}

function npmAuthors(manifest) {
	const name = (person) => (typeof person === 'string' ? person : person?.name);
	return [manifest.author, ...(manifest.contributors ?? [])].map(name).filter(Boolean);
}

function npmUrl(manifest) {
	const repo =
		typeof manifest.repository === 'string' ? manifest.repository : manifest.repository?.url;
	return repo ?? manifest.homepage ?? null;
}

/** `name`'s directory as Node would find it from `from`, through each `node_modules` above it. */
export function findPackage(name, from) {
	for (let dir = from; ; dir = dirname(dir)) {
		const candidate = join(dir, 'node_modules', ...name.split('/'));
		if (existsSync(join(candidate, 'package.json'))) return realpathSync(candidate);
		if (dirname(dir) === dir)
			throw new Error(`${name} is not installed where ${from} would find it`);
	}
}

/** The package directory (`node_modules/<name>` or `node_modules/@scope/<name>`) a module path is in, or null. */
export function packageRootOf(path) {
	const marker = '/node_modules/';
	const at = path.lastIndexOf(marker);
	if (at < 0) return null;
	const rest = path.slice(at + marker.length).split('/');
	const segments = rest[0].startsWith('@') ? 2 : 1;
	return path.slice(0, at + marker.length) + rest.slice(0, segments).join('/');
}

function nearestManifest(dir, repoRoot) {
	for (let current = dir; ; current = dirname(current)) {
		if (existsSync(join(current, 'package.json'))) return current;
		if (current === repoRoot || dirname(current) === current) return null;
	}
}

/**
 * Lushly's own MIT licence (as the repository's root `LICENSE` is): every line that states a copyright (one that
 * starts with `Copyright`, or holds `©`) names Lushly.
 */
export function isFirstPartyLicense(text) {
	const normalized = normalizeText(text);
	if (!/^MIT License\b/.test(normalized)) return false;
	const copyrights = normalized.split('\n').filter((line) => /^\s*copyright\b|©/i.test(line));
	return copyrights.length > 0 && copyrights.every((line) => /Lushly/.test(line));
}

/**
 * A build's module record as `npmPackages` reads it. Its paths are written relative to the record's own folder
 * (`renderer/scripts/module-record.mjs`, which writes the shell's, the copilot frame's and the renderer frame's), so
 * it names no machine's paths; here they are made absolute again, with forward slashes, and `outputs` keyed by those
 * absolute paths. A virtual module (`\0...`) stays as it is. Pass a record through this, never `JSON.parse` of the
 * file: its relative paths would resolve against the working directory (#3064).
 */
export function readModuleRecord(file) {
	const base = dirname(resolve(file));
	const absolute = (path) => (path.startsWith('\0') ? path : posix(resolve(base, path)));
	const record = JSON.parse(readFileSync(file, 'utf8'));
	const outputs =
		record.outputs && typeof record.outputs === 'object' && !Array.isArray(record.outputs)
			? Object.entries(record.outputs).map(([path, digest]) => [absolute(path), String(digest)])
			: [];
	return {
		resolveFrom: absolute(String(record.resolveFrom ?? '.')),
		modules: Array.isArray(record.modules) ? record.modules.map((id) => absolute(String(id))) : [],
		outputs: Object.fromEntries(outputs),
	};
}

/**
 * Why a module record, as `readModuleRecord` returns it, does not describe the build beside it (#3064): it names no
 * built file, or a file it names is gone or no longer has the digest the build recorded (a later build, or a hand
 * edit, changed the output without rewriting the record). Empty when it matches.
 */
export function moduleRecordMismatches(record) {
	const outputs = Object.entries(record.outputs ?? {});
	if (outputs.length === 0)
		return ['it names no built file, so nothing shows it matches the build'];
	const problems = [];
	for (const [file, digest] of outputs) {
		if (!existsSync(file)) problems.push(`${file} is missing`);
		else if (createHash('sha256').update(readFileSync(file)).digest('hex') !== digest)
			problems.push(`${file} has changed since the record was written`);
	}
	return problems;
}

/**
 * The npm packages and repository folders the given module records' files come from. `records` are
 * `{ resolveFrom, modules }`; `extra` are package directories shipped outside a bundle. Throws, naming each, when a
 * recorded file is missing, outside the repository and any `node_modules`, or in no package.
 */
export function npmPackages(records, { repoRoot, extra = [] }) {
	const root = realpathSync(resolve(repoRoot));
	const external = new Set(extra.map((dir) => realpathSync(dir)));
	const workspace = new Map();
	const problems = [];
	for (const record of records) {
		for (const id of record.modules) {
			if (id.startsWith('\0')) {
				const virtual = VIRTUAL.find((item) => id.startsWith(item.prefix));
				if (!virtual) {
					problems.push(`an unknown virtual module ${JSON.stringify(id)}`);
					continue;
				}
				let from = resolve(record.resolveFrom);
				for (const name of virtual.chain) from = findPackage(name, from);
				external.add(from);
				continue;
			}
			// A record is written from the files a build read, so a file it names that is gone means the record is stale;
			// and a missing path cannot be made real to compare with the repository's real path (#3127).
			if (!existsSync(id)) {
				problems.push(`a recorded module that is missing: ${id}`);
				continue;
			}
			const pkg = packageRootOf(posix(resolve(id)));
			if (pkg) {
				external.add(realpathSync(pkg));
				continue;
			}
			const path = realpathSync(id);
			if (path !== root && !path.startsWith(root + sep)) {
				problems.push(`a module outside the repository and any node_modules: ${id}`);
				continue;
			}
			const manifest = nearestManifest(dirname(path), root);
			if (!manifest) {
				problems.push(`a repository module in no package: ${id}`);
				continue;
			}
			const entry = workspace.get(manifest) ?? new Map();
			for (let dir = dirname(path); dir !== root && dirname(dir) !== dir; dir = dirname(dir)) {
				for (const item of noticeFilesIn(dir, { base: root, recursive: false }))
					entry.set(item.label, item);
			}
			workspace.set(manifest, entry);
		}
	}
	if (problems.length > 0) {
		throw new Error(
			`The module records name files that are missing or in no package (#2808, #3127):\n- ${problems.join('\n- ')}`
		);
	}
	const out = [];
	for (const dir of external) {
		const manifest = readJson(join(dir, 'package.json'));
		out.push({
			kind: 'npm',
			name: manifest.name,
			version: manifest.version,
			license: npmLicense(manifest),
			authors: npmAuthors(manifest),
			url: npmUrl(manifest),
			files: noticeFilesIn(dir),
		});
	}
	for (const [dir, files] of workspace) {
		const own = [...files.values()].sort(byLabel);
		if (own.every((item) => isFirstPartyLicense(readFileSync(item.file, 'utf8')))) continue;
		const manifest = readJson(join(dir, 'package.json'));
		out.push({
			kind: 'workspace',
			name: manifest.name,
			version: manifest.version ?? '0.0.0',
			license: npmLicense(manifest),
			authors: [],
			url: `this repository, ${posix(relative(root, dir))}`,
			files: own,
		});
	}
	return out;
}

function byNameAndVersion(a, b) {
	const key = (pkg) => `${pkg.name}\u0000${pkg.version}`;
	return key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0;
}

/**
 * One package per kind, name and version (pnpm keeps a copy per peer set): every notice file any copy ships, by
 * its path within the copy, so the result is the same whichever copy came first.
 */
export function dedupePackages(packages) {
	const out = new Map();
	for (const pkg of packages) {
		const key = `${pkg.kind}\u0000${pkg.name}\u0000${pkg.version}`;
		const seen = out.get(key);
		if (seen) {
			for (const item of pkg.files)
				if (!seen.files.some((known) => known.label === item.label)) seen.files.push(item);
			seen.files.sort(byLabel);
		} else out.set(key, { ...pkg, files: [...pkg.files] });
	}
	return [...out.values()];
}

/**
 * The notice file: a header, one list per section (each entry pointing at its texts by number), then every
 * distinct text once, numbered in the order the lists first use it. Byte-identical for the same inputs.
 */
export function renderNotices({ product, version, preamble = [], sections }) {
	const texts = new Map();
	const textNumber = (text) => {
		if (!texts.has(text)) texts.set(text, texts.size + 1);
		return texts.get(text);
	};
	const rule = '='.repeat(78);
	const lines = [`Third-party notices for ${product} ${version}`, ''];
	for (const paragraph of preamble) lines.push(paragraph, '');
	for (const section of sections) {
		const entries = [...section.packages].sort(byNameAndVersion);
		lines.push(rule, `${section.title} (${entries.length})`, rule, '');
		for (const pkg of entries) {
			lines.push(`${pkg.name} ${pkg.version}`);
			lines.push(`  Licence: ${pkg.license ?? '(not declared)'}`);
			if (pkg.url) lines.push(`  Source: ${pkg.url}`);
			if (pkg.standard && pkg.authors.length > 0)
				lines.push(`  Authors: ${pkg.authors.join(', ')}`);
			if (pkg.standard)
				lines.push('  It ships no licence file: the standard text of each licence it declares.');
			for (const notice of pkg.notices)
				lines.push(`  [${textNumber(notice.text)}] ${notice.label}`);
			lines.push('');
		}
	}
	lines.push(rule, `Notice texts (${texts.size})`, rule, '');
	for (const [text, number] of texts) {
		lines.push(`-------- [${number}] ${'-'.repeat(60)}`, '', text, '');
	}
	return `${lines.join('\n').replace(/\n+$/, '')}\n`;
}

/** Notice file placed beside `THIRD_PARTY_NOTICES.txt` inside the Linux AppImage (#3838). */
export const APPIMAGE_SYSTEM_NOTICES_FILE = 'APPIMAGE_SYSTEM_NOTICES.txt';

/**
 * Third-party AppImage bundler helpers placed into the AppDir by Tauri's pinned `linuxdeploy` /
 * `linuxdeploy-plugin-gtk` pipeline rather than a host Debian package (#3838). Any other helper or
 * binary in the AppImage must map unambiguously to an installed Debian/Ubuntu package.
 */
const APPIMAGEKIT_APPRUN_HELPER = {
	name: 'appimagekit-apprun',
	version: 'bundled',
	sourceName: 'AppImageKit / linuxdeploy',
	sourceVersion: 'tauri-bundler pinned',
	homepage: 'https://github.com/AppImage/AppImageKit',
	licenseFile: 'MIT.txt',
	copyrightPath: 'The standard text of MIT (AppImageKit / linuxdeploy AppRun)',
};

export const APPIMAGE_BUNDLER_HELPERS = {
	AppRun: APPIMAGEKIT_APPRUN_HELPER,
	'AppRun.wrapped': APPIMAGEKIT_APPRUN_HELPER,
	'apprun-hooks/linuxdeploy-plugin-gtk.sh': {
		name: 'linuxdeploy-plugin-gtk',
		version: 'bundled',
		sourceName: 'linuxdeploy-plugin-gtk / tauri-bundler',
		sourceVersion: 'tauri-bundler pinned',
		homepage: 'https://github.com/linuxdeploy/linuxdeploy-plugin-gtk',
		licenseFile: 'MIT.txt',
		copyrightPath: 'The standard text of MIT (linuxdeploy-plugin-gtk)',
	},
	'apprun-hooks/linuxdeploy-plugin-gstreamer.sh': {
		name: 'linuxdeploy-plugin-gstreamer',
		version: 'bundled',
		sourceName: 'linuxdeploy-plugin-gstreamer / tauri-bundler',
		sourceVersion: 'tauri-bundler pinned',
		homepage: 'https://github.com/linuxdeploy/linuxdeploy-plugin-gstreamer',
		licenseFile: 'MIT.txt',
		copyrightPath: 'The standard text of MIT (linuxdeploy-plugin-gstreamer)',
	},
};

function readMagicHeader(filePath) {
	const fd = openSync(filePath, 'r');
	try {
		const header = Buffer.alloc(4);
		const read = readSync(fd, header, 0, 4, 0);
		return header.subarray(0, read);
	} finally {
		closeSync(fd);
	}
}

function isElfHeader(header) {
	return (
		header.length >= 4 &&
		header[0] === 0x7f &&
		header[1] === 0x45 &&
		header[2] === 0x4c &&
		header[3] === 0x46
	);
}

function isShebangHeader(header) {
	return header.length >= 2 && header[0] === 0x23 && header[1] === 0x21;
}

/**
 * Bundled system shared libraries (`*.so`, `*.so.*`), ELF executables/helpers, executable scripts under
 * `usr/bin`/`usr/lib*`/`usr/libexec`, and AppImage runtime/hook helpers (`AppRun`, `apprun-hooks/*`)
 * inside an extracted Linux AppImage directory (`squashfs-root`), excluding Loam's own binaries,
 * resource folder, and symlinks (#3838). Propagates inspection errors rather than skipping unreadable paths.
 */
export function appImageBundledFiles(
	appDir,
	{ ownBinaries = ['loam-desktop'], excludeDirs = [] } = {}
) {
	const excluded = new Set(
		excludeDirs.map((dir) => posix(dir).replace(/^\/+|\/+$/g, '')).filter(Boolean)
	);
	const own = new Set(ownBinaries.map((name) => `usr/bin/${name}`));
	const found = [];
	const visit = (current) => {
		const entries = readdirSync(current, { withFileTypes: true });
		for (const entry of entries) {
			if (entry.isSymbolicLink()) continue;
			const full = join(current, entry.name);
			const rel = posix(relative(appDir, full));
			if (entry.isDirectory()) {
				if (excluded.has(rel)) continue;
				visit(full);
				continue;
			}
			if (!entry.isFile()) continue;
			if (own.has(rel)) continue;
			if (rel === 'AppRun' || rel === 'AppRun.wrapped' || rel.startsWith('apprun-hooks/')) {
				found.push(rel);
				continue;
			}
			if (/\.so(?:\.|$)/.test(entry.name)) {
				found.push(rel);
				continue;
			}
			const header = readMagicHeader(full);
			if (isElfHeader(header)) {
				found.push(rel);
				continue;
			}
			if (/^usr\/(bin|lib|lib64|libexec)\//.test(rel) && isShebangHeader(header)) {
				found.push(rel);
			}
		}
	};
	visit(appDir);
	return found.sort();
}

/**
 * Builds an ownership index from installed Debian/Ubuntu packages (`dpkg-query` + `/var/lib/dpkg/info/*.list`),
 * mapping exact host paths (preserving all owners so ambiguity is detectable) and basenames to their owning packages.
 */
export function buildDpkgOwnershipIndex({ dpkgInfoDir = '/var/lib/dpkg/info' } = {}) {
	const installed = spawnSync('dpkg-query', ['-W', '-f=${Package}\t${Architecture}\t${Status}\n'], {
		encoding: 'utf8',
		maxBuffer: 64 * 1024 * 1024,
	});
	if (installed.error || installed.status !== 0) {
		throw new Error(
			`dpkg-query failed: ${installed.error?.message ?? installed.stderr ?? `exit ${installed.status}`}`
		);
	}
	const byPath = new Map();
	const byBasename = new Map();
	for (const line of installed.stdout.split('\n')) {
		if (!line.trim()) continue;
		const [pkg, arch, status] = line.split('\t');
		if (!pkg || status !== 'install ok installed') continue;
		const key = arch && arch !== 'all' ? `${pkg}:${arch}` : pkg;
		const listCandidates = [join(dpkgInfoDir, `${key}.list`), join(dpkgInfoDir, `${pkg}.list`)];
		const listFile = listCandidates.find((candidate) => existsSync(candidate));
		if (!listFile) continue;
		for (const entry of readFileSync(listFile, 'utf8').split('\n')) {
			const trimmed = entry.trim();
			if (!trimmed.startsWith('/')) continue;
			let owners = byPath.get(trimmed);
			if (!owners) {
				owners = new Set();
				byPath.set(trimmed, owners);
			}
			owners.add(key);
			const base = basename(trimmed);
			let bucket = byBasename.get(base);
			if (!bucket) {
				bucket = [];
				byBasename.set(base, bucket);
			}
			bucket.push({ path: trimmed, pkg: key });
		}
	}
	return { byPath, byBasename };
}

/**
 * Resolves a bundled AppImage relative path (e.g. `usr/lib/libgtk-3.so.0` or
 * `usr/libexec/webkit2gtk-4.1/WebKitWebProcess`) to its owning Debian package using `index`, handling Ubuntu
 * usrmerge (`/lib` <-> `/usr/lib`), multiarch flattening (`usr/lib/<multiarch>/...`), and host symlinks.
 * Throws when multiple packages tie as competing owners so the build never guesses a copyright or source version.
 */
export function resolveOwnerFromIndex(
	relPath,
	index,
	{
		multiarch = process.arch === 'arm64' ? 'aarch64-linux-gnu' : 'x86_64-linux-gnu',
		exists = existsSync,
		realpath = realpathSync,
	} = {}
) {
	const rel = posix(relPath).replace(/^\/+/, '');
	const candidates = [`/${rel}`];
	if (rel.startsWith('usr/')) candidates.push(`/${rel.slice(4)}`);
	if (rel.startsWith('usr/lib/') && !rel.startsWith(`usr/lib/${multiarch}/`)) {
		const rest = rel.slice('usr/lib/'.length);
		candidates.push(`/usr/lib/${multiarch}/${rest}`, `/lib/${multiarch}/${rest}`);
	}
	if (rel.startsWith('usr/libexec/')) {
		const rest = rel.slice('usr/libexec/'.length);
		candidates.push(`/usr/lib/${multiarch}/${rest}`, `/usr/lib/${rest}`);
	}
	const expanded = [];
	const seen = new Set();
	const pushCandidate = (path) => {
		if (!seen.has(path)) {
			seen.add(path);
			expanded.push(path);
		}
	};
	for (const candidate of candidates) {
		pushCandidate(candidate);
		if (exists(candidate)) {
			const resolved = posix(realpath(candidate));
			pushCandidate(resolved);
			if (resolved.startsWith('/usr/')) pushCandidate(resolved.slice(4));
			else if (resolved.startsWith('/lib/')) pushCandidate(`/usr${resolved}`);
		}
	}
	for (const candidate of expanded) {
		const raw = index.byPath.get(candidate);
		if (!raw) continue;
		const owners = typeof raw === 'string' ? [raw] : [...new Set(raw)].sort();
		if (owners.length === 1) return owners[0];
		if (owners.length > 1) {
			throw new Error(
				`ambiguous Debian package ownership for ${relPath} at ${candidate}: ${owners.join(', ')}`
			);
		}
	}
	const base = basename(rel);
	const matches = index.byBasename.get(base);
	if (!matches || matches.length === 0) return null;
	// Prefer entries with the longest matching trailing path segments (or multiarch library path),
	// but fail closed whenever multiple distinct packages tie for the best match.
	const relParts = rel.split('/');
	const score = (entryPath) => {
		const parts = entryPath.replace(/^\/+/, '').split('/');
		let common = 0;
		while (
			common < relParts.length &&
			common < parts.length &&
			relParts[relParts.length - 1 - common] === parts[parts.length - 1 - common]
		) {
			common += 1;
		}
		const multiarchBonus = entryPath.includes(`/${multiarch}/`) ? 1 : 0;
		return common * 10 + multiarchBonus;
	};
	let bestScore = -1;
	const bestPackages = new Set();
	for (const match of matches) {
		const s = score(match.path);
		if (s > bestScore) {
			bestScore = s;
			bestPackages.clear();
			bestPackages.add(match.pkg);
		} else if (s === bestScore) {
			bestPackages.add(match.pkg);
		}
	}
	if (bestPackages.size === 1) return [...bestPackages][0];
	throw new Error(
		`ambiguous Debian package ownership for ${relPath}: competing candidates ${[...bestPackages].sort().join(', ')}`
	);
}

/** Unique `/usr/share/common-licenses/<name>` entries referenced by a Debian copyright file. */
export function referencedCommonLicenses(copyrightText) {
	const found = new Set();
	const pattern = /\/usr\/share\/common-licenses\/([A-Za-z0-9+-]+(?:\.[A-Za-z0-9+-]+)*)/g;
	for (const match of copyrightText.matchAll(pattern)) {
		if (match[1]) found.add(match[1]);
	}
	return [...found].sort();
}

function defaultQueryDpkgMeta(pkgId) {
	const result = spawnSync(
		'dpkg-query',
		[
			'-W',
			'-f=${Package}\t${Architecture}\t${Version}\t${source:Package}\t${source:Version}\t${Homepage}\n',
			pkgId,
		],
		{ encoding: 'utf8' }
	);
	if (result.error || result.status !== 0) return null;
	const line = result.stdout.split('\n').find((each) => each.trim().length > 0);
	if (!line) return null;
	const [name, arch, version, sourceName, sourceVersion, homepage] = line.split('\t');
	return {
		name: name || pkgId.split(':')[0],
		arch: arch || '',
		version: version || '',
		sourceName: sourceName || name || pkgId.split(':')[0],
		sourceVersion: sourceVersion || version || '',
		homepage: homepage || null,
	};
}

function defaultReadDpkgCopyright(name, arch) {
	const candidates = [
		`/usr/share/doc/${name}/copyright`,
		...(arch ? [`/usr/share/doc/${name}:${arch}/copyright`] : []),
	];
	for (const path of candidates) {
		if (existsSync(path)) {
			return { path, text: readFileSync(path, 'utf8') };
		}
	}
	return null;
}

function defaultReadCommonLicense(name) {
	const path = `/usr/share/common-licenses/${name}`;
	if (!existsSync(path)) return null;
	return { path, text: readFileSync(path, 'utf8') };
}

/**
 * Maps every bundled AppImage file to its Debian/Ubuntu package (or pinned AppImage bundler helper),
 * metadata, `/usr/share/doc/<pkg>/copyright`, and every `/usr/share/common-licenses/*` text referenced
 * by that copyright. Fails closed, naming every unattributed, ambiguous, or incomplete entry (#3838).
 */
export function resolveDebianAppImagePackages(
	files,
	{
		queryOwner,
		queryMeta = defaultQueryDpkgMeta,
		readCopyright = defaultReadDpkgCopyright,
		readCommonLicense = defaultReadCommonLicense,
		bundlerHelpers = APPIMAGE_BUNDLER_HELPERS,
		licenseTexts = LICENSE_TEXTS,
	} = {}
) {
	let ownerLookup = queryOwner;
	if (!ownerLookup) {
		const index = buildDpkgOwnershipIndex();
		ownerLookup = (relPath) => resolveOwnerFromIndex(relPath, index);
	}
	const unattributed = [];
	const ambiguous = [];
	const missingMeta = [];
	const missingCopyright = [];
	const missingCommonLicenses = [];
	const byPkg = new Map();
	const byHelper = new Map();
	const resolved = [];

	for (const file of files) {
		const helper = Object.hasOwn(bundlerHelpers, file) ? bundlerHelpers[file] : undefined;
		if (helper) {
			const existing = byHelper.get(helper.name);
			if (existing) {
				existing.files.push(file);
				continue;
			}
			const licensePath = join(licenseTexts, helper.licenseFile);
			if (!existsSync(licensePath)) {
				missingCopyright.push(`${helper.name} (${file}): missing ${licensePath}`);
				continue;
			}
			const entry = {
				name: helper.name,
				arch: 'appimage-helper',
				version: helper.version,
				sourceName: helper.sourceName,
				sourceVersion: helper.sourceVersion,
				homepage: helper.homepage ?? null,
				files: [file],
				copyrightPath: helper.copyrightPath,
				copyrightText: normalizeText(readFileSync(licensePath, 'utf8')),
				commonLicenses: [],
			};
			byHelper.set(helper.name, entry);
			resolved.push(entry);
			continue;
		}
		let pkgId;
		try {
			pkgId = ownerLookup(file);
		} catch (error) {
			ambiguous.push(error instanceof Error ? error.message : String(error));
			continue;
		}
		if (!pkgId) {
			unattributed.push(file);
			continue;
		}
		let list = byPkg.get(pkgId);
		if (!list) {
			list = [];
			byPkg.set(pkgId, list);
		}
		list.push(file);
	}
	for (const entry of byHelper.values()) {
		entry.files = [...new Set(entry.files)].sort();
	}

	const commonLicenseCache = new Map();
	for (const [pkgId, pkgFiles] of byPkg) {
		const meta = queryMeta(pkgId);
		if (!meta) {
			missingMeta.push(pkgId);
			continue;
		}
		const copyright = readCopyright(meta.name, meta.arch);
		const normalizedCopyright = copyright ? normalizeText(copyright.text) : '';
		if (!copyright || !normalizedCopyright) {
			missingCopyright.push(`${meta.name} (${pkgFiles.join(', ')})`);
			continue;
		}
		const commonLicenses = [];
		for (const licenseName of referencedCommonLicenses(normalizedCopyright)) {
			if (!commonLicenseCache.has(licenseName)) {
				commonLicenseCache.set(licenseName, readCommonLicense(licenseName));
			}
			const loaded = commonLicenseCache.get(licenseName);
			const normalizedLicense = loaded ? normalizeText(loaded.text) : '';
			if (!loaded || !normalizedLicense) {
				missingCommonLicenses.push(
					`${meta.name} references missing /usr/share/common-licenses/${licenseName}`
				);
				continue;
			}
			commonLicenses.push({ path: loaded.path, text: normalizedLicense });
		}
		resolved.push({
			...meta,
			files: [...new Set(pkgFiles)].sort(),
			copyrightPath: copyright.path,
			copyrightText: normalizedCopyright,
			commonLicenses,
		});
	}
	const problems = [
		...unattributed.map((file) => `unattributed bundled file: ${file}`),
		...ambiguous,
		...missingMeta.map((pkg) => `missing dpkg metadata for package: ${pkg}`),
		...missingCopyright.map((pkg) => `missing Debian copyright file for package: ${pkg}`),
		...missingCommonLicenses,
	];
	if (problems.length > 0) {
		throw new Error(
			`AppImage bundled system library notices are incomplete (#3838):\n- ${problems.join('\n- ')}`
		);
	}
	return resolved.sort(byNameAndVersion);
}

/**
 * Renders `APPIMAGE_SYSTEM_NOTICES.txt`: preamble with LGPL/GPL corresponding-source and library-replacement
 * instructions, every bundled Debian/Ubuntu package and AppImage helper with exact source version and bundled
 * files, and each distinct Debian copyright and referenced `/usr/share/common-licenses/*` text once (#3838).
 * Byte-identical for the same inputs.
 */
export function renderAppImageSystemNotices({
	product,
	version,
	osRelease = 'Ubuntu Linux',
	arch = process.arch,
	packages,
}) {
	const texts = new Map();
	const textNumber = (text) => {
		if (!texts.has(text)) texts.set(text, texts.size + 1);
		return texts.get(text);
	};
	const rule = '='.repeat(78);
	const entries = [...packages].sort(byNameAndVersion);
	const lines = [
		`Bundled system library notices for ${product} ${version} (Linux AppImage, ${arch})`,
		'',
		`The Linux AppImage for ${product} ${version} bundles the ${osRelease} shared libraries, helper executables, and AppImage runtime hooks listed below so the application runs across Linux distributions. The application's own Rust crates, bundled npm packages, and Rust standard library notices are in THIRD_PARTY_NOTICES.txt and RUST_STANDARD_LIBRARY_NOTICES.html beside this file.`,
		'',
		'LGPL / GPL Corresponding Source and Library Replacement Notice:',
		'Several bundled system libraries (including WebKitGTK, GTK, GLib, Pango, Cairo, and GDK-Pixbuf) are licensed under the GNU Lesser General Public License (LGPL) or GNU General Public License (GPL).',
		'- Corresponding source: each entry below lists the exact Debian/Ubuntu source package name and version used to build this AppImage. You can retrieve the corresponding source packages from the Ubuntu/Debian package archive (for example, via `apt-get source <source-package>=<source-version>` on the matching distribution release), or obtain a copy of the corresponding source from Lushly upon written request for at least three years following distribution.',
		'- Relinking / replacing LGPL libraries: you may extract this AppImage with `--appimage-extract`, replace any LGPL-licensed shared library inside `squashfs-root/usr/lib/` with a compatible version, and run `squashfs-root/AppRun` (or repack with `appimagetool`).',
		'',
		rule,
		`Bundled system packages and AppImage helpers (${entries.length})`,
		rule,
		'',
	];
	for (const pkg of entries) {
		const archSuffix = pkg.arch ? ` (${pkg.arch})` : '';
		lines.push(`${pkg.name} ${pkg.version}${archSuffix}`);
		lines.push(`  Source package: ${pkg.sourceName} (${pkg.sourceVersion})`);
		if (pkg.homepage) lines.push(`  Homepage: ${pkg.homepage}`);
		lines.push(`  Bundled files: ${pkg.files.join(', ')}`);
		lines.push(`  [${textNumber(pkg.copyrightText)}] ${pkg.copyrightPath}`);
		for (const license of pkg.commonLicenses ?? []) {
			lines.push(`  [${textNumber(license.text)}] ${license.path}`);
		}
		lines.push('');
	}
	lines.push(rule, `Notice texts (${texts.size})`, rule, '');
	for (const [text, number] of texts) {
		lines.push(`-------- [${number}] ${'-'.repeat(60)}`, '', text, '');
	}
	return `${lines.join('\n').replace(/\n+$/, '')}\n`;
}
