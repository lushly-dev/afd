/**
 * What the packed-artifact consumers need from pnpm 12.
 *
 * Overrides: pnpm 11 and later read them only from `pnpm-workspace.yaml`, and ignore the `pnpm`
 * field of `package.json` with a warning, so a consumer that wrote that field resolved the published
 * packages instead of the packed ones and still installed. JSON is YAML, so the file is written as
 * JSON and needs no quoting rules.
 *
 * Version: a temporary consumer sits outside the repository, so whichever pnpm is on `PATH` would
 * install it: pnpm 12 in CI, possibly an older one locally, which words peer issues differently.
 * Each consumer therefore pins the repository's `packageManager`, and the pin is checked.
 *
 * Peer issues: pnpm 12 reports each one as a block, `✕ missing peer <name>` or
 * `✕ unmet peer <name>`, then `Installed: <specifier>` for an unmet one, then `Wanted:` with each
 * range and the packages that want it.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, relative } from 'node:path';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { gunzipSync, gzipSync } from 'node:zlib';
import semver from 'semver';
import { spawnTool } from '../../scripts/release/exec-tool.mjs';

const { packageManager } = JSON.parse(
	readFileSync(new URL('../../package.json', import.meta.url), 'utf8')
);

/**
 * Writes a consumer's `manifest` and its `overrides` (selector to specifier) where pnpm reads them,
 * then checks that the repository's pinned pnpm is the one that will run.
 *
 * Only writes `packageManager` into the consumer's `package.json` when the ambient `pnpm` does not
 * already match: pnpm 12 resolves `packageManager` as a config dependency from the registry when
 * no lockfile pins it, which fails offline (`ERR_PNPM_BAD_CONFIG_DEP`).
 */
export async function writeConsumer(root, manifest, overrides = {}) {
	if (Object.keys(overrides).length > 0)
		await writeFile(
			join(root, 'pnpm-workspace.yaml'),
			`${JSON.stringify({ overrides }, null, 2)}\n`
		);
	const ambient = spawnTool('pnpm', ['--version'], { cwd: root, encoding: 'utf8' });
	const ambientMatches = ambient.status === 0 && `pnpm@${ambient.stdout.trim()}` === packageManager;
	const consumerManifest = ambientMatches ? manifest : { ...manifest, packageManager };
	await writeFile(join(root, 'package.json'), `${JSON.stringify(consumerManifest, null, 2)}\n`);
	const version = ambientMatches
		? ambient
		: spawnTool('pnpm', ['--version'], { cwd: root, encoding: 'utf8' });
	assert.equal(
		`pnpm@${version.stdout.trim()}`,
		packageManager,
		`the consumer at ${root} runs pnpm ${version.stdout.trim()}, not the pinned ${packageManager}:\n${version.stderr}`
	);
}

/** The package a selector part names: `b@<range>` names `b`. */
const bareName = (part) => {
	const at = part.indexOf('@', 1);
	return at === -1 ? part : part.slice(0, at);
};
/** The same name as pnpm spells it in `node_modules/.pnpm`. */
const packageName = (part) => bareName(part).replace('/', '+');

/** The lockfile text outside its `overrides:` section, which names every overridden package. */
const resolvedText = (root) =>
	readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8').replace(
		/^overrides:\n(?:[ \t]+.*\n|\n)*/m,
		''
	);

/** Whether `text` names `name` whole, not as the start of a longer name. */
const mentions = (text, name) =>
	text
		.split(name)
		.slice(1)
		.some((after) => !/^[\w.-]/.test(after));

const unquoteYaml = (value) => value.trim().replace(/^(['"])(.*)\1$/, '$2');

const isRealDirectory = (path) => {
	if (!existsSync(path)) return false;
	const stat = lstatSync(path);
	return !stat.isSymbolicLink() && stat.isDirectory();
};

/**
 * Every resolved specifier for `bare` in top-level `packages:` blocks of `pnpm-lock.yaml`.
 * Multi-document lockfiles (pnpm 12) can contain more than one `packages:` block.
 */
function lockedPackageSpecs(lockText, bare) {
	const specs = [];
	let inPackages = false;
	const prefix = `${bare}@`;
	for (const line of lockText.split(/\r?\n/)) {
		if (line === '---' || (/^\S/.test(line) && !line.startsWith('#'))) {
			inPackages = line.trim() === 'packages:';
			continue;
		}
		if (!inPackages) continue;
		const match = line.match(/^ {2}(\S.*):$/);
		if (!match) continue;
		const key = unquoteYaml(match[1]);
		if (key.startsWith(prefix)) specs.push(key.slice(prefix.length));
	}
	return specs;
}

/**
 * Every resolved dependency specifier for `depBare` listed under snapshots of `parentBare`.
 */
function snapshotDependencySpecs(lockText, parentBare, depBare) {
	const specs = [];
	let inSnapshots = false;
	let inParent = false;
	let inDeps = false;
	const parentPrefix = `${parentBare}@`;
	for (const line of lockText.split(/\r?\n/)) {
		if (line === '---' || (/^\S/.test(line) && !line.startsWith('#'))) {
			inSnapshots = line.trim() === 'snapshots:';
			inParent = false;
			inDeps = false;
			continue;
		}
		if (!inSnapshots) continue;
		const snap = line.match(/^ {2}(\S.*):$/);
		if (snap) {
			const key = unquoteYaml(snap[1]);
			inParent = key.startsWith(parentPrefix);
			inDeps = false;
			continue;
		}
		if (!inParent) continue;
		const section = line.match(/^ {4}(\S+):$/);
		if (section) {
			inDeps = section[1] === 'dependencies' || section[1] === 'optionalDependencies';
			continue;
		}
		if (!inDeps) continue;
		const dep = line.match(/^ {6}([^:]+):\s*(.+)$/);
		if (dep && unquoteYaml(dep[1]) === depBare) specs.push(unquoteYaml(dep[2]));
	}
	return specs;
}

/**
 * Fails unless the install at `root` applied `overrides`. A package overridden with a `file:`
 * tarball has no copy from anywhere else; an `a>b` override reaches only the `b` that `a` requires,
 * so each installed `a` must link a packed `b`. A package removed with `-` is absent from the
 * lockfile. A consumer need not install every overridden package.
 */
export function assertOverridesApplied(root, overrides) {
	const store = join(root, 'node_modules/.pnpm');
	const installed = readdirSync(store);
	const lockText = existsSync(join(root, 'pnpm-lock.yaml')) ? resolvedText(root) : null;
	const copiesOf = (part) => {
		const bare = bareName(part);
		const name = packageName(part);
		return installed.filter((entry) => {
			if (entry.startsWith(`${name}@`)) return true;
			// On Windows pnpm truncates `.pnpm/` entries over 60 characters and appends `_<md5>`,
			// which can clip inside the package name before `@`.
			if (!/_[0-9a-f]{32}$/.test(entry)) return false;
			const stem = entry.slice(0, -33);
			return (
				stem.length > 0 &&
				`${name}@`.startsWith(stem) &&
				isRealDirectory(join(store, entry, 'node_modules', bare))
			);
		});
	};
	const fail = (selector, found) =>
		`${selector} should resolve to the packed tarball, but the install has ${found}: the override was not applied`;
	const storeDirName = (entryOrPath) => {
		const normalized = entryOrPath.replaceAll('\\', '/');
		const marker = '/.pnpm/';
		const index = normalized.lastIndexOf(marker);
		const rest = index === -1 ? normalized : normalized.slice(index + marker.length);
		return rest.split('/', 1)[0];
	};
	const isFileStoreEntry = (entryOrPath, targetPart, parentPart = null) => {
		const bare = bareName(targetPart);
		const name = packageName(targetPart);
		const dir = storeDirName(entryOrPath);
		const expected = `${name}@file+`;
		if (dir.startsWith(expected)) return true;
		// On Windows pnpm truncates `.pnpm/` entries over 60 characters and appends `_<md5>`.
		// A stem cut right after `@file` still names a `file:` entry, since a registry copy's
		// version starts with a digit (#2333). A shorter stem is ambiguous with a registry copy,
		// so it only passes when `pnpm-lock.yaml` confirms the resolved entry is a `file:` tarball.
		if (!/_[0-9a-f]{32}$/.test(dir)) return false;
		const stem = dir.slice(0, -33);
		if (stem === `${name}@file`) return true;
		if (stem.length === 0 || !expected.startsWith(stem)) return false;
		if (lockText === null) return false;
		const specs = lockedPackageSpecs(lockText, bare);
		if (specs.length === 0 || !specs.some((spec) => spec.startsWith('file:'))) return false;
		if (specs.every((spec) => spec.startsWith('file:'))) return true;
		if (parentPart === null) return false;
		const depSpecs = snapshotDependencySpecs(lockText, bareName(parentPart), bare);
		return depSpecs.length > 0 && depSpecs.every((spec) => spec.startsWith('file:'));
	};
	for (const [selector, specifier] of Object.entries(overrides)) {
		const parts = selector.split('>');
		const target = parts.at(-1);
		if (specifier === '-') {
			assert.ok(
				!mentions(resolvedText(root), bareName(target)),
				`${selector} was removed by an override but is locked`
			);
			continue;
		}
		if (!specifier.startsWith('file:')) continue;
		if (parts.length === 1) {
			if (lockText !== null) {
				const nonFile = lockedPackageSpecs(lockText, bareName(target)).filter(
					(spec) => !spec.startsWith('file:')
				);
				assert.deepEqual(nonFile, [], fail(selector, nonFile.join(', ')));
			}
			const copies = copiesOf(target);
			const stray = copies.filter((copy) => !isFileStoreEntry(copy, target));
			assert.deepEqual(stray, [], fail(selector, copies.join(', ')));
			continue;
		}
		const parent = parts.at(-2);
		const dependency = bareName(target);
		for (const copy of copiesOf(parent)) {
			const link = join(store, copy, 'node_modules', dependency);
			if (!existsSync(link)) continue;
			const resolved = realpathSync(link);
			assert.ok(
				isFileStoreEntry(resolved, target, parent),
				fail(`${selector} (in ${copy})`, resolved)
			);
		}
	}
}

/**
 * The peer issue that a failed strict install at `log` reports for `name`, as
 * `{ installed, wanted: { <range>: [<package@version>, ...] } }`, or null when it reports none.
 * `kind` is `missing` or `unmet`.
 */
export function peerIssue(log, kind, name) {
	const lines = log.split(/\r?\n/);
	const start = lines.findIndex((line) => line.trim() === `✕ ${kind} peer ${name}`);
	if (start === -1) return null;
	const issue = { installed: null, wanted: {} };
	let range = null;
	for (const line of lines.slice(start + 1)) {
		if (!/^\s/.test(line)) break;
		const text = line.trim();
		if (text.startsWith('Installed: ')) issue.installed = text.slice('Installed: '.length);
		else if (text === 'Wanted:') continue;
		else if (text.endsWith(':')) {
			range = text.slice(0, -1).replace(/^"(.*)"$/, '$1');
			issue.wanted[range] = [];
		} else if (range) issue.wanted[range].push(text);
	}
	return issue;
}

const TAR_BLOCK = 512;

function tarHeader(name, size, mode, typeflag = '0') {
	const header = Buffer.alloc(TAR_BLOCK);
	const octal = (value, width) => value.toString(8).padStart(width - 1, '0');
	header.write(name.slice(0, 99), 0, 100, 'utf8');
	header.write(`${octal(mode, 8)}\0`, 100, 8, 'ascii');
	header.write('0000000\0', 108, 8, 'ascii');
	header.write('0000000\0', 116, 8, 'ascii');
	header.write(`${octal(size, 12)}\0`, 124, 12, 'ascii');
	header.write('00000000000\0', 136, 12, 'ascii');
	header.fill(0x20, 148, 156);
	header.write(typeflag, 156, 1, 'ascii');
	header.write('ustar\0', 257, 6, 'ascii');
	header.write('00', 263, 2, 'ascii');
	let checksum = 0;
	for (let i = 0; i < TAR_BLOCK; i++) checksum += header[i];
	header.write(`${octal(checksum, 7)}\0 `, 148, 8, 'ascii');
	return header;
}

function tarPadding(length) {
	const remainder = length % TAR_BLOCK;
	return remainder === 0 ? Buffer.alloc(0) : Buffer.alloc(TAR_BLOCK - remainder);
}

function paxPathRecord(entryPath) {
	const tail = ` path=${entryPath}\n`;
	let total = Buffer.byteLength(tail) + 2;
	while (Buffer.byteLength(`${total}${tail}`) !== total) {
		total = Buffer.byteLength(`${total}${tail}`);
	}
	return Buffer.from(`${total}${tail}`, 'utf8');
}

function binPaths(manifest) {
	const paths = new Set();
	const add = (value) => {
		if (typeof value === 'string') paths.add(value.replace(/^\.\//, '').replaceAll('\\', '/'));
	};
	if (typeof manifest.bin === 'string') add(manifest.bin);
	else if (manifest.bin && typeof manifest.bin === 'object') {
		for (const value of Object.values(manifest.bin)) add(value);
	}
	return paths;
}

/** Packs an installed package directory into a deterministic npm-compatible `.tgz` buffer. */
function packDirectoryToTgz(packageDir, manifest) {
	const executables = binPaths(manifest);
	const chunks = [];
	const walk = (dir) => {
		const relDir = relative(packageDir, dir).replaceAll('\\', '/');
		for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
			a.name.localeCompare(b.name)
		)) {
			// On Windows pnpm writes real `.bin` shim files under `node_modules/.bin` that
			// embed hardcoded repository paths; skip them so synthetic tarballs stay isolated.
			if (entry.name === '.bin' && (relDir === 'node_modules' || relDir.endsWith('/node_modules')))
				continue;
			const full = join(dir, entry.name);
			const stat = lstatSync(full);
			if (stat.isSymbolicLink()) continue;
			if (stat.isDirectory()) {
				walk(full);
				continue;
			}
			if (!stat.isFile()) continue;
			const rel = relative(packageDir, full).replaceAll('\\', '/');
			const archivePath = `package/${rel}`;
			const data = readFileSync(full);
			const mode = executables.has(rel) || (stat.mode & 0o111) !== 0 ? 0o755 : 0o644;
			const needsPax =
				Buffer.byteLength(archivePath, 'utf8') > 99 || /[^\x20-\x7e]/.test(archivePath);
			if (needsPax) {
				const pax = paxPathRecord(archivePath);
				chunks.push(
					tarHeader('PaxHeaders/entry', pax.length, 0o644, 'x'),
					pax,
					tarPadding(pax.length)
				);
			}
			const safeName = needsPax
				? `package/${createHash('sha1').update(archivePath).digest('hex')}`
				: archivePath;
			chunks.push(tarHeader(safeName, data.length, mode, '0'), data, tarPadding(data.length));
		}
	};
	walk(packageDir);
	chunks.push(Buffer.alloc(TAR_BLOCK * 2));
	return gzipSync(Buffer.concat(chunks));
}

function parseInlineYamlList(text) {
	const trimmed = text.trim();
	if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return null;
	const inner = trimmed.slice(1, -1).trim();
	if (!inner) return [];
	return inner.split(',').map((item) => unquoteYaml(item));
}

/**
 * Reads platform-filtered optional packages (`os`, `cpu`, `libc`) from root `pnpm-lock.yaml`
 * so the offline registry can advertise foreign-platform optional packages that pnpm did not
 * install on this host; pnpm reads the metadata and skips them without requesting their tarballs.
 */
function indexLockfilePlatformStubs(repository, packages) {
	const lockPath = join(repository, 'pnpm-lock.yaml');
	if (!existsSync(lockPath)) return;
	const lockText = readFileSync(lockPath, 'utf8');
	let inPackages = false;
	let current = null;
	const commit = () => {
		if (!current || (!current.os && !current.cpu && !current.libc)) return;
		let versions = packages.get(current.name);
		if (!versions) {
			versions = new Map();
			packages.set(current.name, versions);
		}
		if (!versions.has(current.version)) {
			versions.set(current.version, {
				manifest: {
					name: current.name,
					version: current.version,
					...(current.os ? { os: current.os } : {}),
					...(current.cpu ? { cpu: current.cpu } : {}),
					...(current.libc ? { libc: current.libc } : {}),
				},
				stub: true,
			});
		}
	};
	for (const line of lockText.split(/\r?\n/)) {
		if (line === '---' || (/^\S/.test(line) && !line.startsWith('#'))) {
			commit();
			current = null;
			inPackages = line.trim() === 'packages:';
			continue;
		}
		if (!inPackages) continue;
		const entry = line.match(/^ {2}(\S.*):$/);
		if (entry) {
			commit();
			current = null;
			const key = unquoteYaml(entry[1]);
			const at = key.lastIndexOf('@');
			if (at > 0) {
				const name = key.slice(0, at);
				const version = key.slice(at + 1);
				if (!version.startsWith('file:') && !version.startsWith('link:')) {
					current = { name, version };
				}
			}
			continue;
		}
		if (!current) continue;
		const field = line.match(/^ {4}(os|cpu|libc):\s*(.+)$/);
		if (field) {
			const list = parseInlineYamlList(field[2]);
			if (list) current[field[1]] = list;
		}
	}
	commit();
}

/** Reads `package/package.json` from a `.tgz` buffer without spawning an external `tar` process. */
function readPackageJsonFromTgz(tgzBuffer) {
	const tar = gunzipSync(tgzBuffer);
	let offset = 0;
	let nextPath = null;
	const trimNull = (buf) => {
		const end = buf.indexOf(0);
		return (end === -1 ? buf : buf.subarray(0, end)).toString('utf8');
	};
	while (offset + TAR_BLOCK <= tar.length) {
		const header = tar.subarray(offset, offset + TAR_BLOCK);
		offset += TAR_BLOCK;
		if (header.every((byte) => byte === 0)) break;
		const sizeText = trimNull(header.subarray(124, 136)).trim();
		const size = sizeText ? Number.parseInt(sizeText, 8) : 0;
		const typeflag = String.fromCharCode(header[156]);
		const content = tar.subarray(offset, offset + size);
		offset += Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;
		if (typeflag === 'x') {
			for (const line of content.toString('utf8').split('\n')) {
				const space = line.indexOf(' ');
				if (space !== -1 && line.slice(space + 1).startsWith('path=')) {
					nextPath = line.slice(space + 6);
				}
			}
			continue;
		}
		if (typeflag === 'L') {
			nextPath = trimNull(content).replace(/\n$/, '');
			continue;
		}
		const rawName = trimNull(header.subarray(0, 100));
		const rawPrefix = trimNull(header.subarray(345, 500));
		const entryPath = (nextPath ?? (rawPrefix ? `${rawPrefix}/${rawName}` : rawName)).replace(
			/^\.\//,
			''
		);
		nextPath = null;
		if ((typeflag === '0' || typeflag === '\0') && entryPath === 'package/package.json') {
			return JSON.parse(content.toString('utf8'));
		}
	}
	throw new Error('package/package.json not found in tarball');
}

function indexInstalledPackages(repository, tarballs) {
	const packages = new Map();
	const addEntry = (manifest, source) => {
		if (!manifest?.name || !manifest?.version) return;
		let versions = packages.get(manifest.name);
		if (!versions) {
			versions = new Map();
			packages.set(manifest.name, versions);
		}
		if (!versions.has(manifest.version)) versions.set(manifest.version, { manifest, ...source });
	};
	// Index caller-supplied tarballs first so freshly packed local artifacts always win over
	// any same-version entry that may exist transitively in `node_modules/.pnpm`.
	for (const tgzPath of Object.values(tarballs)) {
		const buffer = readFileSync(tgzPath);
		const manifest = readPackageJsonFromTgz(buffer);
		addEntry(manifest, { buffer });
	}
	const pnpmDir = join(repository, 'node_modules', '.pnpm');
	if (existsSync(pnpmDir)) {
		for (const entry of readdirSync(pnpmDir)) {
			if (entry === 'node_modules') continue;
			const nm = join(pnpmDir, entry, 'node_modules');
			if (!isRealDirectory(nm)) continue;
			for (const child of readdirSync(nm)) {
				const childPath = join(nm, child);
				if (child.startsWith('@')) {
					if (!isRealDirectory(childPath)) continue;
					for (const scoped of readdirSync(childPath)) {
						const pkgDir = join(childPath, scoped);
						const manifestPath = join(pkgDir, 'package.json');
						if (isRealDirectory(pkgDir) && existsSync(manifestPath)) {
							addEntry(JSON.parse(readFileSync(manifestPath, 'utf8')), { dir: pkgDir });
						}
					}
				} else {
					const manifestPath = join(childPath, 'package.json');
					if (isRealDirectory(childPath) && existsSync(manifestPath)) {
						addEntry(JSON.parse(readFileSync(manifestPath, 'utf8')), { dir: childPath });
					}
				}
			}
		}
	}
	indexLockfilePlatformStubs(repository, packages);
	return packages;
}

const PACKUMENT_FIELDS = [
	'name',
	'version',
	'dependencies',
	'optionalDependencies',
	'peerDependencies',
	'peerDependenciesMeta',
	'bundleDependencies',
	'bundledDependencies',
	'bin',
	'os',
	'cpu',
	'libc',
	'engines',
	'deprecated',
];

async function runOfflineRegistryServer(repository, tarballs) {
	const packages = indexInstalledPackages(repository, tarballs);
	const packedCache = new Map();
	const packEntry = (key, entry) => {
		let cached = packedCache.get(key);
		if (cached) return cached;
		const buffer = entry.buffer ?? packDirectoryToTgz(entry.dir, entry.manifest);
		cached = {
			buffer,
			shasum: createHash('sha1').update(buffer).digest('hex'),
			integrity: `sha512-${createHash('sha512').update(buffer).digest('base64')}`,
		};
		packedCache.set(key, cached);
		return cached;
	};
	let origin = '';
	const server = createServer((req, res) => {
		// Every response closes its connection. A caller that fetches, then blocks its thread
		// on a synchronous `pnpm install` longer than the keep-alive timeout, would otherwise
		// reuse a socket this worker has since closed and read "other side closed" (#4178).
		res.setHeader('connection', 'close');
		try {
			const pathname = new URL(req.url, origin).pathname;
			if (pathname.startsWith('/-/tarball/') && pathname.endsWith('.tgz')) {
				const key = decodeURIComponent(pathname.slice('/-/tarball/'.length, -'.tgz'.length));
				let cached = packedCache.get(key);
				if (!cached) {
					const at = key.lastIndexOf('@');
					const entry = at > 0 ? packages.get(key.slice(0, at))?.get(key.slice(at + 1)) : undefined;
					if (entry && !entry.stub) cached = packEntry(key, entry);
				}
				if (!cached) {
					res.writeHead(404).end();
					return;
				}
				res.writeHead(200, { 'content-type': 'application/octet-stream' });
				res.end(cached.buffer);
				return;
			}
			const pkgName = decodeURIComponent(pathname.slice(1));
			const versions = packages.get(pkgName);
			if (!versions || versions.size === 0) {
				res.writeHead(404, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ error: `Not found in offline workspace registry: ${pkgName}` }));
				return;
			}
			const versionMap = {};
			const time = {};
			const sortedVersions = [...versions.entries()].sort(([a], [b]) =>
				semver.valid(a) && semver.valid(b) ? semver.compare(a, b) : a.localeCompare(b)
			);
			let latest = null;
			for (const [version, entry] of sortedVersions) {
				const key = `${pkgName}@${version}`;
				const dist = entry.stub
					? {
							tarball: `${origin}/-/tarball/${encodeURIComponent(key)}.tgz`,
							shasum: '0'.repeat(40),
							integrity: `sha512-${'A'.repeat(86)}==`,
						}
					: (() => {
							const { shasum, integrity } = packEntry(key, entry);
							return {
								tarball: `${origin}/-/tarball/${encodeURIComponent(key)}.tgz`,
								shasum,
								integrity,
							};
						})();
				const metadata = { dist };
				for (const field of PACKUMENT_FIELDS) {
					if (entry.manifest[field] !== undefined) metadata[field] = entry.manifest[field];
				}
				versionMap[version] = metadata;
				time[version] = '2020-01-01T00:00:00.000Z';
				latest = version;
			}
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(
				JSON.stringify({
					name: pkgName,
					'dist-tags': { latest },
					versions: versionMap,
					time,
				})
			);
		} catch (error) {
			console.error('offline registry error for %s:', req.url, error);
			if (!res.headersSent) {
				res.writeHead(500, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ error: error.message }));
			}
		}
	});
	await new Promise((done) => server.listen(0, '127.0.0.1', done));
	origin = `http://127.0.0.1:${server.address().port}`;
	return {
		url: origin,
		close() {
			server.closeAllConnections?.();
			return new Promise((done) => server.close(() => done()));
		},
	};
}

if (!isMainThread && workerData?.__offlineRegistry) {
	runOfflineRegistryServer(workerData.repository, workerData.tarballs)
		.then((server) => {
			parentPort.on('message', async (message) => {
				if (message === 'close') {
					await server.close();
					parentPort.postMessage({ closed: true });
					parentPort.close();
				}
			});
			parentPort.postMessage({ url: server.url });
		})
		.catch((error) => {
			parentPort.postMessage({ error: error.stack || error.message });
			parentPort.close();
		});
}

/**
 * Starts a loopback npm registry in a worker thread backed by `<repository>/node_modules/.pnpm`
 * (plus any packed local `tarballs` and platform-filtered optional stubs from `pnpm-lock.yaml`).
 *
 * Running on a worker thread keeps the server responsive while callers invoke `spawnTool`
 * synchronously. Lets packed-artifact consumer scripts run real `pnpm install` resolution, peer
 * checks and override checks without reaching any external package registry.
 */
export async function startOfflineRegistry(repository, { tarballs = {} } = {}) {
	const worker = new Worker(new URL(import.meta.url), {
		workerData: { __offlineRegistry: true, repository, tarballs },
	});
	let exited = false;
	worker.once('exit', () => {
		exited = true;
	});
	const origin = await new Promise((resolveUrl, rejectUrl) => {
		worker.once('message', (message) => {
			if (message?.error) rejectUrl(new Error(message.error));
			else resolveUrl(message.url);
		});
		worker.once('error', rejectUrl);
		worker.once('exit', (code) => {
			if (code !== 0) rejectUrl(new Error(`Offline registry worker exited with code ${code}`));
		});
	});
	worker.unref();
	let closed = false;
	return {
		url: origin,
		env(extra = {}) {
			const existing = process.env.NO_PROXY ?? process.env.no_proxy ?? '';
			const hosts = existing
				.split(',')
				.map((item) => item.trim())
				.filter(Boolean);
			for (const host of ['127.0.0.1', 'localhost', '::1']) {
				if (!hosts.includes(host)) hosts.push(host);
			}
			const noProxy = hosts.join(',');
			return {
				...process.env,
				NO_PROXY: noProxy,
				no_proxy: noProxy,
				pnpm_config_registry: origin,
				pnpm_config_fetch_retries: '2',
				pnpm_config_minimum_release_age: '0',
				...extra,
			};
		},
		async close() {
			if (closed || exited) return;
			closed = true;
			worker.ref();
			await new Promise((done) => {
				if (exited) {
					done();
					return;
				}
				worker.once('exit', () => done());
				worker.postMessage('close');
			});
		},
	};
}
