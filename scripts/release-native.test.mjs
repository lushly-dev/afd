import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { python3 } from './release/exec-tool.mjs';

function runAsync(command, args, options = {}) {
	return new Promise((resolveRun) => {
		execFile(command, args, { encoding: 'utf8', ...options }, (error, stdout, stderr) => {
			resolveRun({
				status: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
				stdout,
				stderr,
			});
		});
	});
}

const guard = resolve('scripts/release-native.py');
const packer = resolve('scripts/pack-umbel-release.py');
const inventory = JSON.parse(readFileSync('scripts/release/inventory.json', 'utf8'));
const archiveWriter = `
import base64, io, json, sys, tarfile, zipfile
spec = json.load(sys.stdin)
mode = spec.get('mode', 'w:gz')
if spec['file'].endswith('.whl'):
    with zipfile.ZipFile(spec['file'], 'w') as archive:
        for entry in spec['entries']:
            archive.writestr(entry['name'], entry['text'])
else:
    with tarfile.open(spec['file'], mode) as archive:
        for entry in spec['entries']:
            member = tarfile.TarInfo(entry['name'])
            if entry.get('linkname'):
                member.type = tarfile.SYMTYPE
                member.linkname = entry['linkname']
                archive.addfile(member)
            else:
                data = base64.b64decode(entry['b64']) if 'b64' in entry else entry['text'].encode()
                member.size = len(data)
                if 'mode' in entry:
                    member.mode = entry['mode']
                archive.addfile(member, io.BytesIO(data))
`;

function fakeElf(machine = 62) {
	const buf = Buffer.alloc(64);
	buf[0] = 0x7f;
	buf[1] = 0x45;
	buf[2] = 0x4c;
	buf[3] = 0x46;
	buf[4] = 2; // 64-bit
	buf[5] = 1; // little-endian
	buf[6] = 1; // ELF version
	buf.writeUInt16LE(machine, 18); // EM_X86_64 = 62, EM_AARCH64 = 183
	return buf;
}

const sha256File = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

/** Each guard track, with versions around its fixture candidate for the progression cases. */
const tracks = {
	python: {
		unit: 'afd-python',
		route: 'pypi-tag',
		prefix: 'python-v',
		format: 'python',
		manifest: 'python/pyproject.toml',
		name: 'afd',
		version: '0.10.0',
		previous: '0.9.9',
		next: '0.10.1',
	},
	rust: {
		unit: 'afd-rust',
		route: 'crates-tag',
		prefix: 'rust-v',
		format: 'rust',
		manifest: 'packages/rust/Cargo.toml',
		name: 'afd',
		version: '0.2.1',
		previous: '0.2.0',
		next: '0.2.2',
	},
	botcore: {
		unit: 'botcore',
		route: 'pypi-botcore',
		prefix: 'botcore-v',
		format: 'python',
		manifest: 'endpoints/botcore/pyproject.toml',
		name: 'lushly-botcore',
		version: '0.6.0',
		previous: '0.5.0',
		next: '0.6.1',
	},
	umbel: {
		unit: 'umbel-first-party',
		route: 'github-release-oci',
		prefix: 'umbel-v',
		format: 'rust',
		manifest: 'endpoints/umbel/first-party/Cargo.toml',
		name: 'umbel-first-party',
		version: '0.1.0-preview.0',
		previous: '0.0.9',
		next: '0.1.0-preview.1',
		publishFalse: true,
	},
	umbelStore: {
		unit: 'umbel-store',
		route: 'crates-tag',
		prefix: 'umbel-store-v',
		format: 'rust',
		manifest: 'endpoints/umbel/store/Cargo.toml',
		name: 'umbel-store',
		version: '0.1.0',
		previous: '0.0.9',
		next: '0.1.1',
		publishList: true,
	},
	umbelSdk: {
		unit: 'umbel-sdk',
		route: 'crates-tag',
		prefix: 'umbel-sdk-v',
		format: 'rust',
		manifest: 'endpoints/umbel/sdk/Cargo.toml',
		name: 'umbel-sdk',
		version: '0.2.0',
		previous: '0.1.9',
		next: '0.2.1',
		publishList: true,
	},
};

function run(command, args, options = {}) {
	const result = spawnSync(command, args, { encoding: 'utf8', ...options });
	assert.ifError(result.error);
	return result;
}

function fixture(t, track = 'python', change = () => {}, candidateVersion, manifestName) {
	const root = mkdtempSync(join(tmpdir(), 'afd-native-boundary-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const {
		unit: id,
		route,
		prefix,
		format,
		manifest,
		name,
		publishFalse,
		publishList,
	} = tracks[track];
	const unit = structuredClone(inventory.units.find((item) => item.id === id));
	const selected = { units: [unit] };
	change(unit, selected);
	const version = candidateVersion ?? tracks[track].version;
	// Wheel and sdist file names and the sdist root use the normalized stem, metadata the name.
	const stem = `${name.replace(/[-_.]+/g, '_').toLowerCase()}-${version}`;
	const publishLine = publishFalse
		? 'publish = false\n'
		: publishList
			? 'publish = ["crates-io"]\n'
			: '';
	const manifestDir = manifest.slice(0, manifest.lastIndexOf('/'));
	const manifestText = `# name = "decoy"\n[${format === 'python' ? 'project' : 'package'}]\nname = '${manifestName ?? name}'\nversion = '${version}'\n${publishLine}`;
	function write(file, text) {
		mkdirSync(dirname(join(root, file)), { recursive: true });
		writeFileSync(join(root, file), text);
	}
	write(manifest, manifestText);
	write('scripts/release/inventory.json', JSON.stringify(selected));
	if (publishFalse) {
		write('LICENSE', 'MIT Fixture License\n');
		write('endpoints/umbel/first-party/src/main.rs', 'fn main() {}\n');
	} else if (format === 'rust') {
		write(`${manifestDir}/src/lib.rs`, 'pub fn example() {}\n');
	}
	function git(...args) {
		const result = run('git', ['-C', root, '-c', 'core.hooksPath=/dev/null', ...args]);
		assert.equal(result.status, 0, result.stderr);
		return result.stdout.trim();
	}
	git('init', '-q');
	git('add', '.');
	git(
		'-c',
		'user.name=Fixture',
		'-c',
		'user.email=fixture@example.test',
		'commit',
		'-qm',
		'fixture'
	);
	const tag = `${prefix}${version}`;
	git('tag', tag);
	// The publish checkout fetches main; the fixture's main is its one commit.
	git('update-ref', 'refs/remotes/origin/main', 'HEAD');
	const source = git('rev-parse', 'HEAD');
	const artifacts = join(root, 'artifacts');
	mkdirSync(artifacts);
	const receipt = join(root, 'receipt.json');
	function check(extra = []) {
		return run(python3().file, [
			...python3().args,
			guard,
			'--root',
			root,
			'--unit',
			id,
			'--route',
			route,
			'--tag',
			tag,
			...extra,
		]);
	}
	function archive(file, entries, mode = 'w:gz') {
		const result = run(python3().file, [...python3().args, '-c', archiveWriter], {
			input: JSON.stringify({ file: join(artifacts, file), entries, mode }),
		});
		assert.equal(result.status, 0, result.stderr);
	}
	function umbelArtifacts({
		binaryBytes = fakeElf(62),
		binaryMode = 0o755,
		licenseText = 'MIT Fixture License\n',
		readmeText = '# umbel-first-party\n',
		tarExtra = [],
		ociBinaryBytes = binaryBytes,
		ociExtraLayers = [],
		ociLayout = 'dual',
		ociConfigOverrides = {},
		ociLayerMode = 'w',
		tamperBlobDigest = false,
		badTarSha = false,
		badSums = false,
		badOciSha = false,
	} = {}) {
		const archiveRoot = `umbel-first-party-${version}-x86_64-unknown-linux-gnu`;
		const tarball = `${archiveRoot}.tar.gz`;
		const ociTar = `umbel-first-party-${version}-linux-amd64.oci.tar`;
		archive(tarball, [
			{
				name: `${archiveRoot}/umbel-first-party`,
				b64: binaryBytes.toString('base64'),
				mode: binaryMode,
			},
			{ name: `${archiveRoot}/LICENSE`, text: licenseText, mode: 0o644 },
			{ name: `${archiveRoot}/README.md`, text: readmeText, mode: 0o644 },
			...tarExtra,
		]);
		const sha256Buf = (buf) => createHash('sha256').update(buf).digest('hex');
		const buildLayer = (idx, entries) => {
			const layerTar = join(root, `layer-${idx}.tar`);
			const layerRes = run(python3().file, [...python3().args, '-c', archiveWriter], {
				input: JSON.stringify({ file: layerTar, mode: ociLayerMode, entries }),
			});
			assert.equal(layerRes.status, 0, layerRes.stderr);
			return readFileSync(layerTar);
		};
		const layers = [
			buildLayer(0, [
				{
					name: 'usr/local/bin/umbel-first-party',
					b64: ociBinaryBytes.toString('base64'),
					mode: 0o755,
				},
			]),
			...ociExtraLayers.map((entries, i) => buildLayer(i + 1, entries)),
		];
		const defaultInnerConfig = {
			Entrypoint: ['/usr/local/bin/umbel-first-party'],
			User: '10001:10001',
			Env: [
				'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
				'UMBEL_WORKSPACE=/data',
			],
		};
		const configObj = {
			os: 'linux',
			architecture: 'amd64',
			...ociConfigOverrides,
			config: {
				...defaultInnerConfig,
				...(ociConfigOverrides.config ?? {}),
			},
		};
		const configBytes = Buffer.from(JSON.stringify(configObj));
		const configHex = sha256Buf(configBytes);
		const ociEntries = [];
		const layerRefs = layers.map((bytes) => {
			const hex = sha256Buf(bytes);
			const storedBytes = tamperBlobDigest ? Buffer.concat([bytes, Buffer.from('x')]) : bytes;
			ociEntries.push({
				name: `blobs/sha256/${hex}`,
				b64: storedBytes.toString('base64'),
				mode: 0o644,
			});
			return { hex, path: `blobs/sha256/${hex}`, size: bytes.length };
		});
		ociEntries.push({
			name: `blobs/sha256/${configHex}`,
			b64: configBytes.toString('base64'),
			mode: 0o644,
		});
		const imageManifestBytes = Buffer.from(
			JSON.stringify({
				schemaVersion: 2,
				mediaType: 'application/vnd.oci.image.manifest.v1+json',
				config: {
					mediaType: 'application/vnd.oci.image.config.v1+json',
					digest: `sha256:${configHex}`,
					size: configBytes.length,
				},
				layers: layerRefs.map((l) => ({
					mediaType: 'application/vnd.oci.image.layer.v1.tar',
					digest: `sha256:${l.hex}`,
					size: l.size,
				})),
			})
		);
		const imageManifestHex = sha256Buf(imageManifestBytes);
		if (ociLayout !== 'legacy') {
			ociEntries.push({
				name: `blobs/sha256/${imageManifestHex}`,
				b64: imageManifestBytes.toString('base64'),
				mode: 0o644,
			});
			let topDescriptor = {
				mediaType: 'application/vnd.oci.image.manifest.v1+json',
				digest: `sha256:${imageManifestHex}`,
				size: imageManifestBytes.length,
				platform: { os: 'linux', architecture: 'amd64' },
			};
			if (ociLayout === 'nested-index') {
				const nestedBytes = Buffer.from(
					JSON.stringify({
						schemaVersion: 2,
						mediaType: 'application/vnd.oci.image.index.v1+json',
						manifests: [
							topDescriptor,
							{
								mediaType: 'application/vnd.oci.image.manifest.v1+json',
								digest: `sha256:${'a'.repeat(64)}`,
								size: 10,
								platform: { os: 'unknown', architecture: 'unknown' },
							},
						],
					})
				);
				const nestedHex = sha256Buf(nestedBytes);
				ociEntries.push({
					name: `blobs/sha256/${nestedHex}`,
					b64: nestedBytes.toString('base64'),
					mode: 0o644,
				});
				topDescriptor = {
					mediaType: 'application/vnd.oci.image.index.v1+json',
					digest: `sha256:${nestedHex}`,
					size: nestedBytes.length,
				};
			}
			ociEntries.push({
				name: 'index.json',
				text: JSON.stringify({ schemaVersion: 2, manifests: [topDescriptor] }),
				mode: 0o644,
			});
		}
		if (ociLayout === 'legacy' || ociLayout === 'dual') {
			ociEntries.push({
				name: 'manifest.json',
				text: JSON.stringify([
					{
						Config: `blobs/sha256/${configHex}`,
						RepoTags: [`ghcr.io/lushly-dev/umbel-first-party:${version}`],
						Layers: layerRefs.map((l) => l.path),
					},
				]),
				mode: 0o644,
			});
		}
		archive(ociTar, ociEntries, 'w');
		const tarDigest = badTarSha ? '0'.repeat(64) : sha256File(join(artifacts, tarball));
		const sumsDigest = badSums ? 'f'.repeat(64) : sha256File(join(artifacts, tarball));
		const ociDigest = badOciSha ? '0'.repeat(64) : sha256File(join(artifacts, ociTar));
		writeFileSync(join(artifacts, `${tarball}.sha256`), `${tarDigest}  ${tarball}\n`);
		writeFileSync(join(artifacts, 'SHA256SUMS'), `${sumsDigest}  ${tarball}\n`);
		writeFileSync(join(artifacts, `${ociTar}.sha256`), `${ociDigest}  ${ociTar}\n`);
	}
	function pythonArtifacts({
		wheelName = name,
		wheelVersion = version,
		sdistName = name,
		sdistVersion = version,
		wheelFile = `${stem}-py3-none-any.whl`,
		sdistFile = `${stem}.tar.gz`,
		sdistRoot = stem,
		wheelExtra = [],
		sdistExtra = [],
	} = {}) {
		archive(wheelFile, [
			{
				name: `${stem}.dist-info/METADATA`,
				text: `Metadata-Version: 2.1\nName: ${wheelName}\nVersion: ${wheelVersion}\n`,
			},
			{ name: 'afd/__init__.py', text: '# fixture\n' },
			...wheelExtra,
		]);
		archive(sdistFile, [
			{
				name: `${sdistRoot}/PKG-INFO`,
				text: `Metadata-Version: 2.1\nName: ${sdistName}\nVersion: ${sdistVersion}\n`,
			},
			{ name: `${sdistRoot}/pyproject.toml`, text: manifestText },
			...sdistExtra,
		]);
	}
	function rustArtifacts({
		crateName = name,
		crateVersion = version,
		sha = source,
		payload = 'pub fn example() {}\n',
		publish = publishList ? '["crates-io"]' : null,
		extra = [],
	} = {}) {
		const publishEntry = publish ? `publish = ${publish}\n` : '';
		archive(`${name}-${version}.crate`, [
			{
				name: `${name}-${version}/Cargo.toml`,
				text: `[package]\nname='${crateName}'\nversion='${crateVersion}'\n${publishEntry}`,
			},
			{ name: `${name}-${version}/Cargo.toml.orig`, text: manifestText },
			{
				name: `${name}-${version}/.cargo_vcs_info.json`,
				text: JSON.stringify({ git: { sha1: sha }, path_in_vcs: manifestDir }),
			},
			{ name: `${name}-${version}/src/lib.rs`, text: payload },
			...extra,
		]);
	}
	return {
		root,
		artifacts,
		receipt,
		write,
		git,
		check,
		pythonArtifacts,
		rustArtifacts,
		umbelArtifacts,
		tag,
		version,
		source,
		stem,
	};
}

function rejected(result, pattern) {
	assert.equal(result.status, 1, result.stdout);
	assert.match(result.stderr, pattern);
}

for (const format of Object.keys(tracks)) {
	const track = tracks[format];
	test(`${format}: admitted route binds exact source TOML version and tag`, (t) => {
		const candidate = fixture(t, format);
		const result = candidate.check();
		assert.equal(result.status, 0, result.stderr);
		const receipt = JSON.parse(result.stdout);
		assert.equal(receipt.source, candidate.source);
		assert.equal(receipt.version, candidate.version);
		assert.equal(receipt.unit, track.unit);
		assert.equal(receipt.route, track.route);
		assert.equal(receipt.name, track.name);
	});
	for (const state of ['held', 'quarantined', 'unknown']) {
		test(`${format}: ${state} units reject before authentication`, (t) => {
			const candidate = fixture(t, format, (unit) => {
				unit.state = state;
			});
			rejected(candidate.check(), /not admitted/);
		});
	}
	for (const [label, mutate, pattern] of [
		[
			'missing unit',
			(_, selected) => {
				selected.units = [];
			},
			/Unknown or duplicate/,
		],
		[
			'wrong authority',
			(unit) => {
				unit.authority = 'github: other/repo';
			},
			/authority mismatch/,
		],
		[
			'wrong protocol',
			(unit) => {
				unit.protocol = 'category-json-v1';
			},
			/protocol mismatch/,
		],
		[
			'unavailable route',
			(unit) => {
				unit.routes = [];
			},
			/route is not admitted/,
		],
		[
			'foreign identity',
			(unit) => {
				unit.distributions[0].name = 'upstream';
			},
			/identity mismatch/,
		],
		[
			'wrong manifest',
			(unit) => {
				unit.distributions[0].manifest = 'other.toml';
			},
			/identity mismatch/,
		],
		[
			'duplicate owner',
			(unit, selected) => {
				selected.units.push({ ...unit, id: 'other' });
			},
			/ambiguous/,
		],
	]) {
		test(`${format}: ${label} fails closed`, (t) => {
			const candidate = fixture(t, format, mutate);
			rejected(candidate.check(), pattern);
		});
	}
	test(`${format}: an admitted unit cannot publish its exact held candidate`, (t) => {
		const candidate = fixture(t, format, (unit) => {
			unit.heldVersions = [track.version];
		});
		// Admission must fail even before inspecting this missing artifact directory.
		rejected(
			candidate.check(['--artifacts', join(candidate.root, 'missing')]),
			/candidate is held/
		);
	});
	test(`${format}: a hold on another exact version preserves release eligibility`, (t) => {
		const candidate = fixture(t, format, (unit) => {
			unit.heldVersions = [track.previous];
		});
		const result = candidate.check();
		assert.equal(result.status, 0, result.stderr);
	});
	test(`${format}: versions below initialVersion reject before artifact inspection`, (t) => {
		const candidate = fixture(t, format, (unit) => {
			unit.distributions[0].initialVersion = track.next;
		});
		rejected(
			candidate.check(['--artifacts', join(candidate.root, 'missing')]),
			/Version progression reset/
		);
	});
	test(`${format}: versions above initialVersion remain admitted`, (t) => {
		const candidate = fixture(t, format, (unit) => {
			unit.distributions[0].initialVersion = track.previous;
		});
		const result = candidate.check();
		assert.equal(result.status, 0, result.stderr);
	});
	test(`${format}: build metadata does not change baseline precedence`, (t) => {
		const candidate = fixture(t, format, (unit) => {
			unit.distributions[0].initialVersion = `${track.version}+trace.1`;
		});
		const result = candidate.check();
		assert.equal(result.status, 0, result.stderr);
	});
	test(`${format}: stable versions follow prerelease baselines`, (t) => {
		const stable = track.version.split('-')[0];
		const candidate = fixture(
			t,
			format,
			(unit) => {
				unit.distributions[0].initialVersion = `${stable}-rc.1`;
				if (unit.maturity === 'preview') unit.maturity = 'beta';
			},
			stable
		);
		const result = candidate.check();
		assert.equal(result.status, 0, result.stderr);
	});
	test(`${format}: malformed baselines fail closed`, (t) => {
		const candidate = fixture(t, format, (unit) => {
			unit.distributions[0].initialVersion = '0.2.1-01';
		});
		rejected(candidate.check(), /Unsupported release SemVer/);
	});
	test(`${format}: declared held internal prerequisites require registry evidence support`, (t) => {
		const candidate = fixture(t, format, (unit, selected) => {
			unit.prerequisites = [{ registry: 'pypi', name: 'held-foundation', range: '^1.0.0' }];
			selected.units.push({
				...unit,
				id: 'held-foundation',
				state: 'held',
				routes: [],
				distributions: [
					{
						name: 'held-foundation',
						registry: 'pypi',
						format: 'python',
						manifest: 'foundations/held/pyproject.toml',
					},
				],
			});
		});
		rejected(
			candidate.check(['--artifacts', join(candidate.root, 'missing')]),
			/prerequisites require a configured read-only registry evidence adapter/
		);
	});
	test(`${format}: declared registry prerequisites require registry evidence support`, (t) => {
		const candidate = fixture(t, format, (unit) => {
			unit.prerequisites = [{ registry: 'npm', name: '@external/foundation', range: '^1.0.0' }];
		});
		rejected(
			candidate.check(['--artifacts', join(candidate.root, 'missing')]),
			/prerequisites require a configured read-only registry evidence adapter/
		);
	});
	test(`${format}: another source commit cannot substitute for tag`, (t) => {
		const candidate = fixture(t, format);
		candidate.write('other.txt', 'changed source');
		candidate.git('add', 'other.txt');
		candidate.git(
			'-c',
			'user.name=Fixture',
			'-c',
			'user.email=fixture@example.test',
			'commit',
			'-qm',
			'other'
		);
		rejected(candidate.check(), /not the exact release tag source/);
	});
	test(`${format}: changed inventory cannot silently reopen publication`, (t) => {
		const candidate = fixture(t, format);
		candidate.write('scripts/release/inventory.json', '{}');
		rejected(candidate.check(), /Inventory differs/);
	});
	test(`${format}: manifest version really comes from TOML and must match tag`, (t) => {
		const candidate = fixture(t, format);
		candidate.git('tag', '-d', candidate.tag);
		candidate.git('tag', `${track.prefix}9.9.9`);
		rejected(candidate.check(['--tag', `${track.prefix}9.9.9`]), /version does not match tag/);
	});
}

for (const [version, baseline, admitted] of [
	['1.0.0-rc.2', '1.0.0', false],
	['1.0.0-rc.2', '1.0.0-rc.10', false],
	['1.0.0-rc.10', '1.0.0-rc.2', true],
	['1.0.0-1', '1.0.0-alpha', false],
	['1.0.0-alpha', '1.0.0-1', true],
	['1.0.0-alpha', '1.0.0-alpha.1', false],
	['1.0.0-alpha.1', '1.0.0-alpha', true],
	['1.0.0-rc.1+build.2', '1.0.0-rc.1+build.1', true],
]) {
	test(`Rust: SemVer ${version} against baseline ${baseline}`, (t) => {
		const candidate = fixture(
			t,
			'rust',
			(unit) => {
				unit.distributions[0].initialVersion = baseline;
			},
			version
		);
		const result = candidate.check();
		if (admitted) assert.equal(result.status, 0, result.stderr);
		else rejected(result, /Version progression reset/);
	});
}

for (const track of ['python', 'botcore']) {
	const label = track === 'python' ? 'Python' : 'Botcore';
	test(`${label}: exact wheel and sdist produce a hash receipt and unchanged readback`, (t) => {
		const candidate = fixture(t, track);
		candidate.pythonArtifacts();
		const result = candidate.check([
			'--artifacts',
			candidate.artifacts,
			'--receipt',
			candidate.receipt,
		]);
		assert.equal(result.status, 0, result.stderr);
		const receipt = JSON.parse(result.stdout);
		assert.equal(receipt.name, tracks[track].name);
		assert.deepEqual(
			receipt.artifacts.map((artifact) => artifact.file),
			[`${candidate.stem}-py3-none-any.whl`, `${candidate.stem}.tar.gz`]
		);
		assert.ok(receipt.artifacts.every((artifact) => /^[a-f0-9]{64}$/.test(artifact.sha256)));
		assert.equal(
			candidate.check(['--artifacts', candidate.artifacts, '--verify-receipt', candidate.receipt])
				.status,
			0
		);
		candidate.pythonArtifacts({
			wheelExtra: [{ name: 'afd/changed.py', text: '# changed payload\n' }],
		});
		rejected(
			candidate.check(['--artifacts', candidate.artifacts, '--verify-receipt', candidate.receipt]),
			/receipt no longer matches/
		);
	});

	for (const [name, options, pattern] of [
		['wrong wheel identity', () => ({ wheelName: 'foreign' }), /metadata name mismatch/],
		['wrong wheel version', () => ({ wheelVersion: '9.9.9' }), /metadata version mismatch/],
		['wrong sdist version', () => ({ sdistVersion: '9.9.9' }), /metadata version mismatch/],
		[
			'unsafe sdist member',
			() => ({ sdistExtra: [{ name: '../outside', text: 'bad' }] }),
			/Unsafe archive member/,
		],
		[
			'duplicate wheel metadata',
			(candidate) => ({
				wheelExtra: [
					{
						name: `${candidate.stem}.dist-info/METADATA`,
						text: `Name: ${tracks[track].name}\nVersion: ${candidate.version}\n`,
					},
				],
			}),
			/Duplicate archive member/,
		],
	]) {
		test(`${label}: ${name} rejects the entire artifact set`, (t) => {
			const candidate = fixture(t, track);
			candidate.pythonArtifacts(options(candidate));
			rejected(candidate.check(['--artifacts', candidate.artifacts]), pattern);
		});
	}

	test(`${label}: unexpected files and missing sdists are never silently skipped`, (t) => {
		const candidate = fixture(t, track);
		candidate.pythonArtifacts();
		writeFileSync(join(candidate.artifacts, 'foreign.whl'), 'foreign');
		rejected(
			candidate.check(['--artifacts', candidate.artifacts]),
			/exactly one wheel and one sdist/
		);
		rmSync(join(candidate.artifacts, 'foreign.whl'));
		rmSync(join(candidate.artifacts, `${candidate.stem}.tar.gz`));
		rejected(
			candidate.check(['--artifacts', candidate.artifacts]),
			/exactly one wheel and one sdist/
		);
	});
}

for (const format of Object.keys(tracks)) {
	/** A commit outside the candidate's history, with `parents` as its parents. */
	function commitTree(candidate, ...parents) {
		return candidate.git(
			'-c',
			'user.name=Fixture',
			'-c',
			'user.email=fixture@example.test',
			'commit-tree',
			'HEAD^{tree}',
			...parents.flatMap((parent) => ['-p', parent]),
			'-m',
			'other'
		);
	}
	test(`${format}: a tag whose commit main does not contain is refused`, (t) => {
		const candidate = fixture(t, format);
		candidate.git('update-ref', 'refs/remotes/origin/main', commitTree(candidate));
		rejected(candidate.check(), /not on main/);
	});
	test(`${format}: a tag behind main's tip is admitted`, (t) => {
		const candidate = fixture(t, format);
		candidate.git('update-ref', 'refs/remotes/origin/main', commitTree(candidate, 'HEAD'));
		const result = candidate.check();
		assert.equal(result.status, 0, result.stderr);
	});
	test(`${format}: a shallow checkout fails closed`, (t) => {
		const candidate = fixture(t, format);
		writeFileSync(join(candidate.root, '.git/shallow'), `${candidate.source}\n`);
		rejected(candidate.check(), /shallow/);
	});
	test(`${format}: a checkout without main fails closed`, (t) => {
		const candidate = fixture(t, format);
		candidate.git('update-ref', '-d', 'refs/remotes/origin/main');
		rejected(candidate.check(), /origin\/main is missing/);
	});
}

test('Botcore: the inventory admits lushly-botcore alone, on the AFD publisher', () => {
	const family = inventory.units.filter((unit) => unit.family === 'botcore');
	const botcore = family.find((unit) => unit.id === 'botcore');
	assert.equal(botcore.state, 'admitted');
	assert.equal(botcore.authority, 'github: lushly-dev/afd');
	assert.deepEqual(botcore.routes, ['pypi-botcore']);
	assert.deepEqual(
		botcore.distributions.map(({ name, registry, manifest, format }) => ({
			name,
			registry,
			manifest,
			format,
		})),
		[
			{
				name: tracks.botcore.name,
				registry: 'pypi',
				manifest: tracks.botcore.manifest,
				format: 'python',
			},
		]
	);
	const others = family.filter((unit) => unit !== botcore);
	// The five imported distributions keep their upstream authority; a plugin authored in AFD
	// since (botcore-factory) claims none. Every one of them is quarantined.
	const imported = others.filter((unit) => unit.authority === 'github: lushly-dev/botcore');
	assert.equal(imported.length, 5);
	for (const unit of others) {
		assert.equal(unit.state, 'quarantined', unit.id);
		if (!imported.includes(unit)) assert.match(unit.authority, /^none: /, unit.id);
	}
});

test('Botcore: the guard has no track for the quarantined distributions', (t) => {
	const candidate = fixture(t, 'botcore');
	for (const unit of inventory.units.filter(
		(item) => item.family === 'botcore' && item.id !== 'botcore'
	)) {
		const result = run(python3().file, [
			...python3().args,
			guard,
			'--root',
			candidate.root,
			'--unit',
			unit.id,
			'--route',
			unit.routes[0] ?? 'pypi-botcore',
			'--tag',
			candidate.tag,
		]);
		rejected(result, /Unknown native release unit/);
	}
});

test('Botcore: restoring the old authority closes the AFD route', (t) => {
	const candidate = fixture(t, 'botcore', (unit) => {
		unit.state = 'quarantined';
		unit.authority = 'github: lushly-dev/botcore';
	});
	rejected(candidate.check(), /not admitted/);
});

for (const [name, options, pattern] of [
	[
		'an unnormalized sdist file name',
		{ sdistFile: 'lushly-botcore-0.6.0.tar.gz' },
		/Sdist filename identity/,
	],
	[
		'an unnormalized wheel file name',
		{ wheelFile: 'lushly-botcore-0.6.0-py3-none-any.whl' },
		/Wheel filename identity/,
	],
	['an unnormalized sdist root', { sdistRoot: 'lushly-botcore-0.6.0' }, /expected PKG-INFO/],
	['normalized wheel metadata', { wheelName: 'lushly_botcore' }, /metadata name mismatch/],
	['normalized sdist metadata', { sdistName: 'lushly_botcore' }, /metadata name mismatch/],
]) {
	test(`Botcore: ${name} rejects the artifact set`, (t) => {
		const candidate = fixture(t, 'botcore');
		candidate.pythonArtifacts(options);
		rejected(candidate.check(['--artifacts', candidate.artifacts]), pattern);
	});
}

for (const manifestName of ['botcore', 'lushly_botcore', 'afd']) {
	test(`Botcore: source manifest name ${manifestName} is rejected`, (t) => {
		const candidate = fixture(t, 'botcore', () => {}, undefined, manifestName);
		rejected(candidate.check(), /Source manifest name mismatch/);
	});
}

for (const track of ['rust', 'umbelStore', 'umbelSdk']) {
	const info = tracks[track];
	const manifestDir = info.manifest.slice(0, info.manifest.lastIndexOf('/'));
	test(`Rust (${info.unit}): actual packaged manifest, source payload and candidate revision produce a receipt`, (t) => {
		const candidate = fixture(t, track);
		candidate.rustArtifacts();
		const result = candidate.check([
			'--artifacts',
			candidate.artifacts,
			'--receipt',
			candidate.receipt,
		]);
		assert.equal(result.status, 0, result.stderr);
		const receipt = JSON.parse(result.stdout);
		assert.equal(receipt.unit, info.unit);
		assert.equal(receipt.name, info.name);
		assert.equal(receipt.artifacts.length, 1);
		assert.equal(receipt.artifacts[0].file, `${info.name}-${info.version}.crate`);
		assert.equal(
			candidate.check(['--artifacts', candidate.artifacts, '--verify-receipt', candidate.receipt])
				.status,
			0
		);
		candidate.rustArtifacts({
			extra: [
				{ name: `${info.name}-${info.version}/Cargo.lock`, text: '# generated lock changed\n' },
			],
		});
		rejected(
			candidate.check(['--artifacts', candidate.artifacts, '--verify-receipt', candidate.receipt]),
			/receipt no longer matches/
		);
	});

	for (const [label, options, pattern] of [
		['wrong crate identity', { crateName: 'foreign' }, /identity\/version mismatch/],
		['wrong crate version', { crateVersion: '9.9.9' }, /identity\/version mismatch/],
		[
			'disallowed registry publish list',
			{ publish: '["other-registry"]' },
			/does not admit crates\.io/,
		],
		['wrong candidate revision', { sha: '0'.repeat(40) }, /source revision/],
		['changed source payload', { payload: '// injected\n' }, /payload differs/],
		['unsafe member', { extra: [{ name: '/outside', text: 'bad' }] }, /Unsafe archive member/],
	]) {
		test(`Rust (${info.unit}): ${label} rejects before token acquisition`, (t) => {
			const candidate = fixture(t, track);
			candidate.rustArtifacts(options);
			rejected(candidate.check(['--artifacts', candidate.artifacts]), pattern);
		});
	}

	test(`Rust (${info.unit}): source edits after packaging invalidate the pre-upload check`, (t) => {
		const candidate = fixture(t, track);
		candidate.rustArtifacts();
		candidate.write(`${manifestDir}/src/lib.rs`, '// changed after archive inspection\n');
		rejected(candidate.check(['--artifacts', candidate.artifacts]), /uncommitted changes/);
	});

	test(`Rust (${info.unit}): publish = false in Cargo.toml rejects on crates-tag`, (t) => {
		const candidate = fixture(t, track);
		candidate.write(
			info.manifest,
			`[package]\nname = '${info.name}'\nversion = '${info.version}'\npublish = false\n`
		);
		candidate.git('add', info.manifest);
		candidate.git(
			'-c',
			'user.name=Fixture',
			'-c',
			'user.email=fixture@example.test',
			'commit',
			'-qm',
			'set publish=false'
		);
		candidate.git('tag', '-f', candidate.tag);
		candidate.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
		rejected(candidate.check(), /does not admit crates\.io/);
	});
}

test('Umbel crates: inventory admits umbel-store (0.1.0) and umbel-sdk (0.2.0) on crates-tag and guard rejects quarantined crates', (t) => {
	const store = inventory.units.find((unit) => unit.id === 'umbel-store');
	const sdk = inventory.units.find((unit) => unit.id === 'umbel-sdk');
	assert.equal(store.state, 'admitted');
	assert.equal(store.authority, 'github: lushly-dev/afd');
	assert.deepEqual(store.routes, ['crates-tag']);
	assert.equal(store.distributions[0].initialVersion, '0.1.0');
	assert.equal(store.distributions[0].private, undefined);
	assert.equal(sdk.state, 'admitted');
	assert.equal(sdk.authority, 'github: lushly-dev/afd');
	assert.deepEqual(sdk.routes, ['crates-tag']);
	assert.equal(sdk.distributions[0].initialVersion, '0.2.0');
	assert.equal(sdk.distributions[0].private, undefined);
	const candidate = fixture(t, 'umbelStore');
	const admitted = new Set(['umbel-first-party', 'umbel-store', 'umbel-sdk']);
	for (const unit of inventory.units.filter(
		(item) => item.family === 'umbel' && !admitted.has(item.id)
	)) {
		const result = run(python3().file, [
			...python3().args,
			guard,
			'--root',
			candidate.root,
			'--unit',
			unit.id,
			'--route',
			'crates-tag',
			'--tag',
			candidate.tag,
		]);
		rejected(result, /Unknown native release unit/);
	}
});

test('Native publisher workflow contracts preserve events, pins, gates and guard ordering', () => {
	const python = readFileSync('.github/workflows/publish-python.yml', 'utf8');
	const botcore = readFileSync('.github/workflows/publish-botcore.yml', 'utf8');
	const rust = readFileSync('.github/workflows/publish-rust.yml', 'utf8');
	for (const workflow of [python, botcore, rust]) {
		for (const line of workflow
			.split('\n')
			.filter((line) => line.includes('uses:') && !line.includes('uses: ./'))) {
			assert.match(line, /@[a-f0-9]{40} # v\d/);
		}
		assert.doesNotMatch(workflow, /ref: (main|master)\b/);
		assert.match(workflow, /python-version: '3\.12'/);
	}
	assert.match(python, /release:\n\s+types: \[published\]/);
	assert.match(
		python,
		/if: github.event_name == 'push' \|\| startsWith\(github.event.release.tag_name, 'python-v'\)/
	);
	assert.match(python, /needs: \[version, test\]/);
	assert.match(python, /uses: \.\/\.github\/workflows\/python.yml/);
	assert.match(
		python,
		/--verify-receipt "\$RUNNER_TEMP\/native-python-receipt\/native-python-receipt.json"/
	);
	assert.ok(
		python.lastIndexOf('--unit afd-python --route pypi-tag') <
			python.indexOf('uses: pypa/gh-action-pypi-publish')
	);
	assert.match(python, /skip-existing: true/);
	// The Botcore publisher mirrors the Python one on its own tag, route, gate and environment.
	assert.match(botcore, /release:\n\s+types: \[published\]/);
	assert.match(botcore, /push:\n\s+tags:\n\s+- 'botcore-v\*'/);
	assert.match(
		botcore,
		/if: github.event_name == 'push' \|\| startsWith\(github.event.release.tag_name, 'botcore-v'\)/
	);
	assert.match(botcore, /^permissions:\n {2}contents: read\n/m);
	assert.equal(botcore.match(/id-token: write/g)?.length, 1);
	assert.ok(botcore.indexOf('id-token: write') > botcore.indexOf('\n  publish:'));
	assert.match(botcore, /needs: \[version, test\]/);
	assert.match(botcore, /uses: \.\/\.github\/workflows\/botcore.yml/);
	assert.match(readFileSync('.github/workflows/botcore.yml', 'utf8'), /^ {2}workflow_call:/m);
	assert.match(
		botcore,
		/environment:\n\s+name: pypi-botcore\n\s+url: https:\/\/pypi.org\/project\/lushly-botcore\//
	);
	assert.ok(
		botcore.indexOf('--receipt "$RUNNER_TEMP/native-botcore-receipt.json"') <
			botcore.indexOf('--verify-receipt')
	);
	assert.match(
		botcore,
		/--verify-receipt "\$RUNNER_TEMP\/native-botcore-receipt\/native-botcore-receipt.json"/
	);
	assert.equal(
		botcore.match(/--unit botcore --route pypi-botcore --tag "\$RELEASE_TAG"/g)?.length,
		4
	);
	assert.doesNotMatch(botcore, /--unit afd-|--route pypi-tag|secrets\./);
	assert.ok(
		botcore.lastIndexOf('--unit botcore --route pypi-botcore') <
			botcore.indexOf('uses: pypa/gh-action-pypi-publish')
	);
	assert.match(botcore, /skip-existing: true/);
	// The same action pins as the Python publisher.
	const pins = (workflow) => new Set(workflow.match(/uses: [\w./-]+@[a-f0-9]{40} # v[\d.]+/g));
	assert.deepEqual(pins(botcore), pins(python));
	assert.match(rust, /tags:\n\s+- 'rust-v\*'\n\s+- 'umbel-store-v\*'\n\s+- 'umbel-sdk-v\*'/);
	assert.match(rust, /needs: \[version, check, check-umbel, package\]/);
	assert.match(rust, /uses: \.\/\.github\/workflows\/rust\.yml/);
	assert.match(rust, /uses: \.\/\.github\/workflows\/umbel\.yml/);
	const receiptWritePos = rust.indexOf('--receipt "$RUNNER_TEMP/native-rust-receipt.json"');
	const authActionPos = rust.indexOf('uses: rust-lang/crates-io-auth-action');
	const verifyReceiptPos = rust.lastIndexOf(
		'--verify-receipt "$RUNNER_TEMP/native-rust-receipt/native-rust-receipt.json"'
	);
	const publishCmdPos = rust.lastIndexOf(
		'cargo publish --no-verify -p "$CRATE" --registry crates-io'
	);
	assert.ok(receiptWritePos >= 0 && authActionPos > receiptWritePos);
	assert.ok(verifyReceiptPos >= 0 && publishCmdPos > verifyReceiptPos);
	assert.match(rust, /if: steps\.registry\.outputs\.published == 'false'/);
	// Every checkout takes the exact tag ref, never a same-named branch, with main's history for
	// the guard. Each step runs from its `uses:` line to the next step.
	for (const workflow of [python, botcore, rust]) {
		const steps = workflow.split('uses: actions/checkout@').slice(1);
		assert.ok(steps.length >= 2);
		for (const step of steps) {
			const block = step.split(/\n {6}- /)[0];
			assert.match(block, /^ {10}ref: \$\{\{ github\.ref \}\}$/m);
			assert.match(block, /^ {10}fetch-depth: 0$/m);
		}
	}
});

test('Publish Rust workflow isolates cargo package from OIDC and routes each tag to its gate', () => {
	const rust = readFileSync('.github/workflows/publish-rust.yml', 'utf8');
	const rustJobBlock = (jobId) => {
		const start = rust.indexOf(`\n  ${jobId}:\n`);
		assert.ok(start >= 0, `publish-rust.yml is missing job ${jobId}`);
		const rest = rust.slice(start + 1);
		const next = rest.search(/\n {2}[a-z][\w-]*:\n/);
		return next < 0 ? rest : rest.slice(0, next);
	};
	const versionJob = rustJobBlock('version');
	const checkJob = rustJobBlock('check');
	const checkUmbelJob = rustJobBlock('check-umbel');
	const packageJob = rustJobBlock('package');
	const publishJob = rustJobBlock('publish');

	// Verify exact tag-to-(unit, crate, version prefix, gate/workdir) routing in every job.
	assert.match(
		versionJob,
		/rust-v\*\) UNIT="afd-rust"; CRATE="afd"; VERSION="\$\{RELEASE_TAG#rust-v\}"; GATE="rust" ;;/
	);
	assert.match(
		versionJob,
		/umbel-store-v\*\) UNIT="umbel-store"; CRATE="umbel-store"; VERSION="\$\{RELEASE_TAG#umbel-store-v\}"; GATE="umbel" ;;/
	);
	assert.match(
		versionJob,
		/umbel-sdk-v\*\) UNIT="umbel-sdk"; CRATE="umbel-sdk"; VERSION="\$\{RELEASE_TAG#umbel-sdk-v\}"; GATE="umbel" ;;/
	);
	assert.match(
		versionJob,
		/\*\) echo "::error::Unsupported Rust release tag: \$RELEASE_TAG"; exit 1 ;;/
	);
	for (const [label, block] of [
		['package', packageJob],
		['publish', publishJob],
	]) {
		assert.match(
			block,
			/rust-v\*\) UNIT="afd-rust"; CRATE="afd"; VERSION="\$\{RELEASE_TAG#rust-v\}"; WORKDIR="packages\/rust" ;;/,
			label
		);
		assert.match(
			block,
			/umbel-store-v\*\) UNIT="umbel-store"; CRATE="umbel-store"; VERSION="\$\{RELEASE_TAG#umbel-store-v\}"; WORKDIR="endpoints\/umbel" ;;/,
			label
		);
		assert.match(
			block,
			/umbel-sdk-v\*\) UNIT="umbel-sdk"; CRATE="umbel-sdk"; VERSION="\$\{RELEASE_TAG#umbel-sdk-v\}"; WORKDIR="endpoints\/umbel" ;;/,
			label
		);
		assert.match(
			block,
			/\*\) echo "::error::Unsupported Rust release tag: \$RELEASE_TAG"; exit 1 ;;/,
			label
		);
	}

	assert.match(checkJob, /if: needs\.version\.outputs\.gate == 'rust'/);
	assert.match(checkJob, /uses: \.\/\.github\/workflows\/rust\.yml/);
	assert.match(checkUmbelJob, /if: needs\.version\.outputs\.gate == 'umbel'/);
	assert.match(checkUmbelJob, /issues: read/);
	assert.match(checkUmbelJob, /uses: \.\/\.github\/workflows\/umbel\.yml/);

	// Packaging compiles and verifies dependencies in a read-only job with no OIDC or environment.
	assert.match(packageJob, /needs: \[version, check, check-umbel\]/);
	assert.match(
		packageJob,
		/needs\.version\.result == 'success' &&\s+\(\(needs\.version\.outputs\.gate == 'rust' && needs\.check\.result == 'success'\) \|\|\s+\(needs\.version\.outputs\.gate == 'umbel' && needs\.check-umbel\.result == 'success'\)\)/
	);
	assert.doesNotMatch(packageJob, /id-token|environment:|crates-io-auth-action|cargo publish/);
	const cargoPackageIdx = packageJob.indexOf('cargo package -p "$CRATE" --registry crates-io');
	const receiptWriteIdx = packageJob.indexOf('--receipt "$RUNNER_TEMP/native-rust-receipt.json"');
	assert.ok(cargoPackageIdx >= 0, 'package job must run cargo package');
	assert.ok(
		receiptWriteIdx > cargoPackageIdx,
		'package job must write receipt after cargo package'
	);

	// Publishing runs in `crates-io` with the sole `id-token: write`, verifies the downloaded receipt
	// before OIDC authentication and again before `cargo publish --no-verify`, and never compiles.
	assert.match(publishJob, /needs: \[version, check, check-umbel, package\]/);
	assert.match(publishJob, /needs\.package\.result == 'success'/);
	assert.match(publishJob, /needs\.package\.outputs\.published == 'false'/);
	assert.match(
		publishJob,
		/needs\.version\.result == 'success' &&[\s\S]*\(\(needs\.version\.outputs\.gate == 'rust' && needs\.check\.result == 'success'\) \|\|\s+\(needs\.version\.outputs\.gate == 'umbel' && needs\.check-umbel\.result == 'success'\)\)/
	);
	assert.match(
		publishJob,
		/environment:\n\s+name: crates-io\n\s+url: https:\/\/crates\.io\/crates\/\$\{\{ needs\.version\.outputs\.crate \}\}/
	);
	assert.equal(rust.match(/id-token: write/g)?.length, 1);
	assert.ok(rust.indexOf('id-token: write') > rust.indexOf('\n  publish:'));
	assert.doesNotMatch(publishJob, /cargo package/);
	const verifyBeforeAuthIdx = publishJob.indexOf(
		'--verify-receipt "$RUNNER_TEMP/native-rust-receipt/native-rust-receipt.json"'
	);
	const authIdx = publishJob.indexOf('uses: rust-lang/crates-io-auth-action');
	const verifyBeforePublishIdx = publishJob.lastIndexOf(
		'--verify-receipt "$RUNNER_TEMP/native-rust-receipt/native-rust-receipt.json"'
	);
	const cargoPublishIdx = publishJob.indexOf(
		'cargo publish --no-verify -p "$CRATE" --registry crates-io'
	);
	assert.ok(verifyBeforeAuthIdx >= 0, 'publish job must verify receipt before auth');
	assert.ok(authIdx > verifyBeforeAuthIdx, 'auth must follow receipt verification');
	assert.ok(
		verifyBeforePublishIdx > authIdx,
		'publish job must re-verify receipt before cargo publish'
	);
	assert.ok(
		cargoPublishIdx > verifyBeforePublishIdx,
		'cargo publish --no-verify must follow receipt re-verification'
	);
	assert.match(publishJob, /if: steps\.registry\.outputs\.published == 'false'/);
});

test('Umbel: valid tarball, checksums and OCI tarball bind into a verifiable receipt', (t) => {
	const candidate = fixture(t, 'umbel');
	candidate.umbelArtifacts();
	const created = candidate.check([
		'--artifacts',
		candidate.artifacts,
		'--receipt',
		candidate.receipt,
	]);
	assert.equal(created.status, 0, created.stderr);
	const receipt = JSON.parse(readFileSync(candidate.receipt, 'utf8'));
	assert.equal(receipt.unit, 'umbel-first-party');
	assert.equal(receipt.route, 'github-release-oci');
	assert.equal(receipt.artifacts.length, 5);
	const verified = candidate.check([
		'--artifacts',
		candidate.artifacts,
		'--verify-receipt',
		candidate.receipt,
	]);
	assert.equal(verified.status, 0, verified.stderr);
	// Tampering with the receipt rejects before publish.
	writeFileSync(candidate.receipt, JSON.stringify({ ...receipt, version: '9.9.9-preview.0' }));
	rejected(
		candidate.check(['--artifacts', candidate.artifacts, '--verify-receipt', candidate.receipt]),
		/receipt no longer matches/
	);
});

test('Umbel: dropping publish = false rejects before build or publish', (t) => {
	const candidate = fixture(t, 'umbel');
	candidate.write(
		'endpoints/umbel/first-party/Cargo.toml',
		"[package]\nname = 'umbel-first-party'\nversion = '0.1.0-preview.0'\n"
	);
	candidate.git('add', 'endpoints/umbel/first-party/Cargo.toml');
	candidate.git(
		'-c',
		'user.name=Fixture',
		'-c',
		'user.email=fixture@example.test',
		'commit',
		'-qm',
		'drop publish=false'
	);
	candidate.git('tag', '-f', candidate.tag);
	candidate.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
	rejected(candidate.check(), /publish = false/);
});

for (const [label, options, pattern] of [
	['non-ELF binary', { binaryBytes: Buffer.from('#!/bin/sh\necho hi\n') }, /ELF executable/],
	['wrong-arch aarch64 ELF', { binaryBytes: fakeElf(183) }, /x86_64 ELF/],
	['non-executable binary mode', { binaryMode: 0o644 }, /executable/],
	['tampered LICENSE', { licenseText: 'Apache-2.0\n' }, /LICENSE differs/],
	['empty README', { readmeText: '   \n' }, /README\.md/],
	[
		'stray file in tarball',
		{
			tarExtra: [
				{ name: 'umbel-first-party-0.1.0-preview.0-x86_64-unknown-linux-gnu/extra', text: 'x' },
			],
		},
		/unexpected member|exact expected members/i,
	],
	[
		'symlink in tarball',
		{
			tarExtra: [
				{
					name: 'umbel-first-party-0.1.0-preview.0-x86_64-unknown-linux-gnu/link',
					linkname: '/etc/passwd',
				},
			],
		},
		/link or special file/,
	],
	['tampered tarball .sha256', { badTarSha: true }, /sha256 mismatch/i],
	['tampered SHA256SUMS', { badSums: true }, /SHA256SUMS mismatch/i],
	['tampered OCI .sha256', { badOciSha: true }, /OCI.*sha256 mismatch/i],
	[
		'binary bytes differ between tarball and OCI image',
		{ ociBinaryBytes: Buffer.concat([fakeElf(62), Buffer.from('diff')]) },
		/binary differs/i,
	],
	[
		'OCI whiteout deletes binary in later layer',
		{ ociExtraLayers: [[{ name: 'usr/local/bin/.wh.umbel-first-party', text: '' }]] },
		/missing \/usr\/local\/bin\/umbel-first-party/i,
	],
	[
		'OCI opaque whiteout clears ancestor dir in later layer',
		{ ociExtraLayers: [[{ name: 'usr/local/bin/.wh..wh..opq', text: '' }]] },
		/missing \/usr\/local\/bin\/umbel-first-party/i,
	],
	[
		'OCI later layer replaces binary with symlink',
		{
			ociExtraLayers: [[{ name: 'usr/local/bin/umbel-first-party', linkname: '/bin/sh' }]],
		},
		/non-regular entry/i,
	],
	[
		'OCI later layer replaces ancestor dir with symlink',
		{ ociExtraLayers: [[{ name: 'usr/local/bin', linkname: '/tmp' }]] },
		/non-directory entry/i,
	],
	[
		'OCI inner layer contains path traversal member',
		{ ociExtraLayers: [[{ name: '../escape', text: 'bad' }]] },
		/Unsafe archive member/i,
	],
	['OCI layer blob digest mismatch', { tamperBlobDigest: true }, /blob digest mismatch/i],
	[
		'OCI config runs as root',
		{ ociConfigOverrides: { config: { User: '0:0' } } },
		/User must be 10001:10001/i,
	],
]) {
	test(`Umbel: ${label} rejects before publish`, (t) => {
		const candidate = fixture(t, 'umbel');
		candidate.umbelArtifacts(options);
		rejected(candidate.check(['--artifacts', candidate.artifacts]), pattern);
	});
}

test('Umbel: preview maturity rejects non-preview tags and accepts pure OCI index, nested index, gzipped layers, and artifacts-only mode', (t) => {
	const stableCandidate = fixture(t, 'umbel', () => {}, '0.1.0');
	rejected(stableCandidate.check(), /requires an X\.Y\.Z-preview\.N version/);

	for (const [label, opts] of [
		['pure OCI index.json', { ociLayout: 'index' }],
		['nested OCI image index (Docker 29 layout)', { ociLayout: 'nested-index' }],
		['legacy manifest.json only', { ociLayout: 'legacy' }],
		['gzipped OCI layers', { ociLayout: 'dual', ociLayerMode: 'w:gz' }],
	]) {
		const candidate = fixture(t, 'umbel');
		candidate.umbelArtifacts(opts);
		const res = candidate.check(['--artifacts', candidate.artifacts]);
		assert.equal(res.status, 0, `${label}: ${res.stderr}`);
		const receipt = JSON.parse(res.stdout);
		assert.match(receipt.ociConfigDigest, /^sha256:[0-9a-f]{64}$/);
	}

	// --artifacts-only inspects artifacts without requiring --tag (used on PR / main builds).
	const prCandidate = fixture(t, 'umbel');
	prCandidate.umbelArtifacts({ ociLayout: 'nested-index' });
	const prRes = run(python3().file, [
		...python3().args,
		guard,
		'--root',
		prCandidate.root,
		'--unit',
		'umbel-first-party',
		'--route',
		'github-release-oci',
		'--artifacts-only',
		'--artifacts',
		prCandidate.artifacts,
	]);
	assert.equal(prRes.status, 0, prRes.stderr);
});

test('pack-umbel-release.py packs deterministic tarball, checks preview monotonicity, renders Section 4/7 notes, and inspects GHCR fail-closed', async (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'afd-umbel-pack-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const binPath = join(dir, 'umbel-first-party');
	writeFileSync(binPath, fakeElf(62));
	const outDir = join(dir, 'dist');
	const stageDir = join(dir, 'docker-ctx');
	const packed = run(python3().file, [
		...python3().args,
		packer,
		'pack',
		'--root',
		'.',
		'--binary',
		binPath,
		'--version',
		'0.1.0-preview.0',
		'--output-dir',
		outDir,
		'--stage-docker',
		stageDir,
	]);
	assert.equal(packed.status, 0, packed.stderr);
	assert.equal(
		readFileSync(join(stageDir, 'umbel-first-party')).equals(readFileSync(binPath)),
		true
	);
	assert.match(
		readFileSync(join(outDir, 'SHA256SUMS'), 'utf8'),
		/umbel-first-party-0\.1\.0-preview\.0-x86_64-unknown-linux-gnu\.tar\.gz/
	);

	// pack() rejects malformed leading-zero versions.
	const badPack = run(python3().file, [
		...python3().args,
		packer,
		'pack',
		'--root',
		'.',
		'--binary',
		binPath,
		'--version',
		'01.0.0-preview.01',
		'--output-dir',
		outDir,
	]);
	assert.equal(badPack.status, 1);
	assert.match(badPack.stderr, /Unsupported SemVer/);

	// Monotonic :preview tag checks (including malformed historical tags, stable tags, and non-preview candidates).
	const advNew = run(
		python3().file,
		[...python3().args, packer, 'should-advance-preview', '--version', '0.1.0-preview.2'],
		{ input: '0.1.0-preview.0\n0.1.0-preview.01\n0.1.0-preview.1\n' }
	);
	assert.equal(advNew.status, 0, advNew.stderr);
	assert.equal(advNew.stdout.trim(), 'true');

	const advOld = run(
		python3().file,
		[...python3().args, packer, 'should-advance-preview', '--version', '0.1.0-preview.1'],
		{ input: '0.1.0-preview.0\n0.1.0-preview.2\n' }
	);
	assert.equal(advOld.status, 0, advOld.stderr);
	assert.equal(advOld.stdout.trim(), 'false');

	const advBehindStable = run(
		python3().file,
		[...python3().args, packer, 'should-advance-preview', '--version', '0.1.0-preview.3'],
		{ input: '0.1.0\n' }
	);
	assert.equal(advBehindStable.status, 0, advBehindStable.stderr);
	assert.equal(advBehindStable.stdout.trim(), 'false');

	const advNonPreview = run(
		python3().file,
		[...python3().args, packer, 'should-advance-preview', '--version', '0.1.0'],
		{ input: '' }
	);
	assert.equal(advNonPreview.status, 1);
	assert.match(advNonPreview.stderr, /X\.Y\.Z-preview\.N/);

	// Section 4 & 7 structured release notes (dynamic constants, security lead, commit SHA validation).
	const notes = run(python3().file, [
		...python3().args,
		packer,
		'release-notes',
		'--root',
		'.',
		'--version',
		'0.1.0-preview.0',
		'--commit',
		'0'.repeat(40),
		'--tarball-sha256',
		'a'.repeat(64),
		'--image-digest',
		`sha256:${'b'.repeat(64)}`,
		'--security-advisory',
		'GHSA-0000-0000-0000',
	]);
	assert.equal(notes.status, 0, notes.stderr);
	assert.match(notes.stdout, /## \[Security\]/);
	assert.match(notes.stdout, /config_version = 10/);
	assert.match(notes.stdout, /workspace migrate backup=<new-dir>/);
	assert.match(notes.stdout, /reads `10`/);
	assert.match(notes.stdout, /no longer opens configuration versions `1..=9`/);
	assert.match(notes.stdout, /`store\.sqlite3` v6/);
	assert.match(notes.stdout, /VACUUM INTO/);
	assert.match(notes.stdout, /gh attestation verify/);
	assert.match(notes.stdout, /preview release/i);

	const badCommit = run(python3().file, [
		...python3().args,
		packer,
		'release-notes',
		'--root',
		'.',
		'--version',
		'0.1.0-preview.0',
		'--commit',
		'not-a-sha',
		'--tarball-sha256',
		'a'.repeat(64),
		'--image-digest',
		`sha256:${'b'.repeat(64)}`,
	]);
	assert.equal(badCommit.status, 1);
	assert.match(badCommit.stderr, /40-hex Git commit SHA/);

	// Fail-closed GHCR v2 manifest inspection (200 direct, 200 index, 404 absent, 500 fail-closed).
	const cfgDigest = `sha256:${'c'.repeat(64)}`;
	const directBody = `${JSON.stringify({ schemaVersion: 2, config: { digest: cfgDigest } })}\n`;
	const directDigest = `sha256:${createHash('sha256').update(directBody).digest('hex')}`;
	const server = createServer((req, res) => {
		if (req.url === '/v2/org/pkg/manifests/0.1.0-preview.0') {
			res.writeHead(200, {
				'Content-Type': 'application/vnd.oci.image.manifest.v1+json',
				'Docker-Content-Digest': directDigest,
			});
			res.end(directBody);
		} else if (req.url === '/v2/org/pkg/manifests/0.1.0-preview.1') {
			res.writeHead(404);
			res.end('not found');
		} else {
			res.writeHead(500);
			res.end('server error');
		}
	});
	await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
	t.after(() => server.close());
	const base = `http://127.0.0.1:${server.address().port}`;

	const present = await runAsync(python3().file, [
		...python3().args,
		packer,
		'ghcr-inspect',
		'--repo',
		'org/pkg',
		'--tag',
		'0.1.0-preview.0',
		'--registry-base',
		base,
		'--token-url',
		'',
	]);
	assert.equal(present.status, 0, present.stderr);
	assert.deepEqual(JSON.parse(present.stdout), {
		status: 'present',
		digest: directDigest,
		configDigest: cfgDigest,
	});

	const absent = await runAsync(python3().file, [
		...python3().args,
		packer,
		'ghcr-inspect',
		'--repo',
		'org/pkg',
		'--tag',
		'0.1.0-preview.1',
		'--registry-base',
		base,
		'--token-url',
		'',
	]);
	assert.equal(absent.status, 0, absent.stderr);
	assert.deepEqual(JSON.parse(absent.stdout), { status: 'absent' });

	const failed = await runAsync(python3().file, [
		...python3().args,
		packer,
		'ghcr-inspect',
		'--repo',
		'org/pkg',
		'--tag',
		'0.1.0-preview.2',
		'--registry-base',
		base,
		'--token-url',
		'',
	]);
	assert.equal(failed.status, 1);
	assert.match(failed.stderr, /HTTP 500/);
});

test('Umbel release workflow contracts preserve tags, pins, gates, environment, fail-closed checks and attestations', () => {
	const publish = readFileSync('.github/workflows/publish-umbel.yml', 'utf8');
	const build = readFileSync('.github/workflows/umbel-release-build.yml', 'utf8');
	const umbel = readFileSync('.github/workflows/umbel.yml', 'utf8');
	for (const workflow of [publish, build]) {
		for (const line of workflow
			.split('\n')
			.filter((line) => line.includes('uses:') && !line.includes('uses: ./'))) {
			assert.match(line, /@[a-f0-9]{40} # v\d/);
		}
		assert.doesNotMatch(workflow, /ref: (main|master)\b/);
	}
	assert.match(publish, /push:\n\s+tags:\n\s+- 'umbel-v\*'/);
	assert.match(
		publish,
		/concurrency:\n\s+group: publish-umbel-release\n\s+cancel-in-progress: false/
	);
	assert.match(publish, /^permissions:\n {2}contents: read\n/m);
	assert.match(publish, /uses: \.\/\.github\/workflows\/umbel\.yml/);
	assert.match(publish, /uses: \.\/\.github\/workflows\/umbel-release-build\.yml/);
	assert.match(build, /--artifacts-only/);
	assert.doesNotMatch(build, /inputs\.ref/);
	assert.match(umbel, /^ {2}workflow_call:/m);
	assert.match(publish, /environment:\n\s+name: umbel-release/);
	assert.match(publish, /--verify-receipt/);
	assert.match(publish, /ghcr-inspect/);
	assert.match(publish, /--prerelease/);
	assert.match(publish, /--latest=false/);
	assert.match(publish, /actions\/attest-build-provenance@[a-f0-9]{40} # v\d/);
	assert.doesNotMatch(publish, /:latest\b/);
	// Rolling :preview advances only after both provenance attestations and GitHub Release succeed.
	assert.ok(
		publish.lastIndexOf('actions/attest-build-provenance') <
			publish.indexOf('should-advance-preview'),
		':preview must advance after provenance attestations'
	);
	assert.ok(
		publish.indexOf('gh release create') < publish.indexOf('should-advance-preview'),
		':preview must advance after GitHub Release creation'
	);
	// Every checkout in publish-umbel.yml takes the exact tag ref with full history.
	const steps = publish.split('uses: actions/checkout@').slice(1);
	assert.ok(steps.length >= 2);
	for (const step of steps) {
		const block = step.split(/\n {6}- /)[0];
		assert.match(block, /^ {10}ref: \$\{\{ github\.ref \}\}$/m);
		assert.match(block, /^ {10}fetch-depth: 0$/m);
	}
});

test('publish-umbel.yml retry upload terminates missing.txt with newline and reads final line', () => {
	const publish = readFileSync('.github/workflows/publish-umbel.yml', 'utf8');
	assert.match(publish, /f"\{item\}\\n" for item in missing/);
	assert.match(publish, /while IFS= read -r missing_file \|\| \[ -n "\$missing_file" \]; do/);
});

test('pack-umbel-release.py ghcr-inspect verifies OCI index child digests and rejects malformed manifests', async (t) => {
	const cfgDigest = `sha256:${'d'.repeat(64)}`;
	const childBody = JSON.stringify({ schemaVersion: 2, config: { digest: cfgDigest } });
	const childDigest = `sha256:${createHash('sha256').update(childBody).digest('hex')}`;
	const tamperedChildDigest = `sha256:${'e'.repeat(64)}`;

	const indexBody = JSON.stringify({
		schemaVersion: 2,
		mediaType: 'application/vnd.oci.image.index.v1+json',
		manifests: [
			{
				mediaType: 'application/vnd.oci.image.manifest.v1+json',
				digest: childDigest,
				platform: { os: 'linux', architecture: 'amd64' },
			},
			{
				mediaType: 'application/vnd.oci.image.manifest.v1+json',
				digest: `sha256:${'0'.repeat(64)}`,
				platform: { os: 'unknown', architecture: 'unknown' },
			},
		],
	});
	const indexDigest = `sha256:${createHash('sha256').update(indexBody).digest('hex')}`;

	const tamperedIndexBody = JSON.stringify({
		schemaVersion: 2,
		mediaType: 'application/vnd.oci.image.index.v1+json',
		manifests: [
			{
				mediaType: 'application/vnd.oci.image.manifest.v1+json',
				digest: tamperedChildDigest,
				platform: { os: 'linux', architecture: 'amd64' },
			},
		],
	});
	const nullConfigBody = JSON.stringify({ schemaVersion: 2, config: null });
	const nullManifestsBody = JSON.stringify({ schemaVersion: 2, manifests: null });

	const server = createServer((req, res) => {
		if (req.url === '/v2/org/pkg/manifests/index-ok') {
			res.writeHead(200, { 'Docker-Content-Digest': indexDigest });
			res.end(indexBody);
		} else if (req.url === `/v2/org/pkg/manifests/${childDigest}`) {
			res.writeHead(200, { 'Docker-Content-Digest': childDigest });
			res.end(childBody);
		} else if (req.url === '/v2/org/pkg/manifests/index-tampered') {
			res.writeHead(200);
			res.end(tamperedIndexBody);
		} else if (req.url === `/v2/org/pkg/manifests/${tamperedChildDigest}`) {
			res.writeHead(200);
			res.end(childBody);
		} else if (req.url === '/v2/org/pkg/manifests/null-config') {
			res.writeHead(200);
			res.end(nullConfigBody);
		} else if (req.url === '/v2/org/pkg/manifests/null-manifests') {
			res.writeHead(200);
			res.end(nullManifestsBody);
		} else {
			res.writeHead(404);
			res.end('not found');
		}
	});
	await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
	t.after(() => server.close());
	const base = `http://127.0.0.1:${server.address().port}`;

	const okRes = await runAsync(python3().file, [
		...python3().args,
		packer,
		'ghcr-inspect',
		'--repo',
		'org/pkg',
		'--tag',
		'index-ok',
		'--registry-base',
		base,
		'--token-url',
		'',
	]);
	assert.equal(okRes.status, 0, okRes.stderr);
	assert.deepEqual(JSON.parse(okRes.stdout), {
		status: 'present',
		digest: indexDigest,
		configDigest: cfgDigest,
	});

	const tamperedRes = await runAsync(python3().file, [
		...python3().args,
		packer,
		'ghcr-inspect',
		'--repo',
		'org/pkg',
		'--tag',
		'index-tampered',
		'--registry-base',
		base,
		'--token-url',
		'',
	]);
	assert.equal(tamperedRes.status, 1);
	assert.match(tamperedRes.stderr, /disagrees with index digest/);

	for (const [tag, pattern] of [
		['null-config', /invalid config\.digest/],
		['null-manifests', /non-list manifests/],
	]) {
		const res = await runAsync(python3().file, [
			...python3().args,
			packer,
			'ghcr-inspect',
			'--repo',
			'org/pkg',
			'--tag',
			tag,
			'--registry-base',
			base,
			'--token-url',
			'',
		]);
		assert.equal(res.status, 1);
		assert.match(res.stderr, pattern);
		assert.doesNotMatch(res.stderr, /Traceback/);
	}
});

test('pack-umbel-release.py ghcr-inspect honors 401 WWW-Authenticate Bearer challenge with --user and strips Authorization on cross-host redirects', async (t) => {
	const cfgDigest = `sha256:${'f'.repeat(64)}`;
	const manifestBody = JSON.stringify({ schemaVersion: 2, config: { digest: cfgDigest } });
	const manifestDigest = `sha256:${createHash('sha256').update(manifestBody).digest('hex')}`;
	let seenBasicAuth = '';
	let seenRedirectAuth = 'UNSET';

	const targetServer = createServer((req, res) => {
		seenRedirectAuth = req.headers.authorization ?? '';
		res.writeHead(200, { 'Docker-Content-Digest': manifestDigest });
		res.end(manifestBody);
	});
	await new Promise((resolveListen) => targetServer.listen(0, '127.0.0.1', resolveListen));
	t.after(() => targetServer.close());
	const targetPort = targetServer.address().port;

	const registryServer = createServer((req, res) => {
		if (req.url?.startsWith('/token-denied')) {
			res.writeHead(403, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify({ errors: [{ code: 'DENIED' }] }));
		} else if (req.url?.startsWith('/token')) {
			seenBasicAuth = req.headers.authorization ?? '';
			res.writeHead(200, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify({ token: 'issued-bearer-token' }));
		} else if (req.url === '/v2/org/pkg/manifests/0.1.0-preview.0') {
			if (req.headers.authorization !== 'Bearer issued-bearer-token') {
				const regPort = registryServer.address().port;
				res.writeHead(401, {
					'WWW-Authenticate': `Bearer realm="http://127.0.0.1:${regPort}/token",service="ghcr.io",scope="repository:org/pkg:pull"`,
				});
				res.end('unauthorized');
				return;
			}
			// Redirect to another host:port (localhost vs 127.0.0.1) to prove Authorization is stripped.
			res.writeHead(302, { Location: `http://localhost:${targetPort}/redirected-manifest` });
			res.end();
		} else if (req.url === '/v2/org/pkg/manifests/denied-token') {
			const regPort = registryServer.address().port;
			res.writeHead(401, {
				'WWW-Authenticate': `Bearer realm="http://127.0.0.1:${regPort}/token-denied",service="ghcr.io",scope="repository:org/pkg:pull"`,
			});
			res.end('unauthorized');
		} else {
			res.writeHead(404);
			res.end('not found');
		}
	});
	await new Promise((resolveListen) => registryServer.listen(0, '127.0.0.1', resolveListen));
	t.after(() => registryServer.close());
	const regBase = `http://127.0.0.1:${registryServer.address().port}`;

	const res = await runAsync(
		python3().file,
		[
			...python3().args,
			packer,
			'ghcr-inspect',
			'--repo',
			'org/pkg',
			'--tag',
			'0.1.0-preview.0',
			'--registry-base',
			regBase,
			'--user',
			'octocat',
			'--token-env',
			'TEST_GHCR_TOKEN',
		],
		{ env: { ...process.env, TEST_GHCR_TOKEN: 'secret-token' } }
	);
	assert.equal(res.status, 0, res.stderr);
	assert.deepEqual(JSON.parse(res.stdout), {
		status: 'present',
		digest: manifestDigest,
		configDigest: cfgDigest,
	});
	assert.equal(seenBasicAuth, `Basic ${Buffer.from('octocat:secret-token').toString('base64')}`);
	assert.equal(seenRedirectAuth, '', 'Authorization must be stripped on cross-host redirect');

	// HTTP 403 from the token endpoint must fail closed with a clear diagnostic.
	const deniedRes = await runAsync(
		python3().file,
		[
			...python3().args,
			packer,
			'ghcr-inspect',
			'--repo',
			'org/pkg',
			'--tag',
			'denied-token',
			'--registry-base',
			regBase,
			'--user',
			'octocat',
			'--token-env',
			'TEST_GHCR_TOKEN',
		],
		{ env: { ...process.env, TEST_GHCR_TOKEN: 'secret-token' } }
	);
	assert.equal(deniedRes.status, 1);
	assert.match(deniedRes.stderr, /HTTP 403 \(fail closed/);
});
