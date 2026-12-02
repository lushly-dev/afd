#!/usr/bin/env node
/**
 * Builds unsigned desktop installers for the current operating system (phase 6 specification,
 * 10.7, 11.3, 14 and P6-D5), stages them into `dist-installers/`, writes `SHA256SUMS.txt`, and
 * records each installer's size in `test-results/installers-<platform>.json`. Every installer carries the
 * third-party notices (#2808): `build-notices.mjs` writes them first, and `tauri build` bundles them as resources
 * beside the app through the `--config` it writes.
 *
 * Expects `dist/` to already contain the bundled empty shell (`pnpm build:site`).
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildNotices, NOTICES_DIR, NOTICES_FILE, TAURI_CONFIG } from './build-notices.mjs';
import {
	APPIMAGE_SYSTEM_NOTICES_FILE,
	appImageBundledFiles,
	renderAppImageSystemNotices,
	resolveDebianAppImagePackages,
} from './notices.mjs';

const PACKAGE = fileURLToPath(new URL('..', import.meta.url));
const SRC_TAURI = join(PACKAGE, 'src-tauri');
const OUT = join(PACKAGE, 'dist-installers');
const RESULTS = join(PACKAGE, 'test-results');
const TAURI_CONF = JSON.parse(readFileSync(join(SRC_TAURI, 'tauri.conf.json'), 'utf8'));

if (!existsSync(join(PACKAGE, 'dist/index.html'))) {
	console.error(
		'dist/index.html is missing: run `pnpm -F @lushly-dev/loam-desktop build:site` first'
	);
	process.exit(1);
}

const BUNDLES_BY_PLATFORM = {
	linux: ['deb', 'appimage'],
	win32: ['msi'],
	darwin: ['app', 'dmg'],
};

const bundles = BUNDLES_BY_PLATFORM[process.platform];
if (!bundles) {
	console.error(`Unsupported desktop installer platform: ${process.platform}`);
	process.exit(1);
}

function run(command, args, options = {}) {
	const result = spawnSync(command, args, {
		cwd: PACKAGE,
		stdio: 'inherit',
		...options,
	});
	if (result.error) {
		console.error(`Failed to run ${command}: ${result.error.message}`);
		process.exit(1);
	}
	if (result.status !== 0) {
		process.exit(result.status ?? 1);
	}
}

// Quarantine builds are always unsigned (D112): strip ambient signing/notarization env vars and
// pass `--no-sign` so a developer machine's identity can never silently sign a build recorded as
// `signed: false`.
const SIGNING_ENV_VARS = [
	'APPLE_SIGNING_IDENTITY',
	'APPLE_CERTIFICATE',
	'APPLE_CERTIFICATE_PASSWORD',
	'APPLE_ID',
	'APPLE_PASSWORD',
	'APPLE_TEAM_ID',
	'APPLE_API_KEY',
	'APPLE_API_ISSUER',
	'APPLE_API_KEY_PATH',
	'TAURI_SIGNING_PRIVATE_KEY',
	'TAURI_SIGNING_PRIVATE_KEY_PATH',
	'TAURI_SIGNING_PRIVATE_KEY_PASSWORD',
	// AppImage / linuxdeploy-plugin-appimage signing & update-info env vars (#3838 review).
	'SIGN',
	'SIGN_KEY',
	'LDAI_SIGN',
	'LDAI_SIGN_KEY',
	'LDAI_SIGN_ARGS',
	'LDAI_UPDATE_INFORMATION',
	'UPDATE_INFORMATION',
];
const tauriEnv = { ...process.env };
for (const key of SIGNING_ENV_VARS) {
	delete tauriEnv[key];
}
if (process.platform === 'linux') {
	// Modern Ubuntu toolchains emit `.relr.dyn` sections that linuxdeploy's bundled `strip` rejects,
	// and GitHub Actions containers lack FUSE for mounting AppImages during packaging.
	tauriEnv.NO_STRIP ??= 'true';
	tauriEnv.APPIMAGE_EXTRACT_AND_RUN ??= '1';
}

const targetDir = process.env.CARGO_TARGET_DIR
	? resolve(SRC_TAURI, process.env.CARGO_TARGET_DIR)
	: join(SRC_TAURI, 'target');
const bundleRoot = join(targetDir, 'release', 'bundle');

// Clean prior bundle outputs so a reused Cargo target directory can never stage an older version.
rmSync(bundleRoot, { recursive: true, force: true });

const notices = buildNotices();
console.log(
	`third-party notices: ${notices.crates} crates, ${notices.npm} npm and repository packages`
);

const tauriCli = join(PACKAGE, 'node_modules', '@tauri-apps', 'cli', 'tauri.js');
run(
	process.execPath,
	[
		tauriCli,
		'build',
		'--no-sign',
		'--bundles',
		bundles.join(','),
		'--config',
		TAURI_CONFIG,
		'--',
		'--locked',
	],
	{ env: tauriEnv }
);

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
mkdirSync(RESULTS, { recursive: true });

function copyMatching(subDir, suffix) {
	const dir = join(bundleRoot, subDir);
	if (!existsSync(dir)) {
		throw new Error(`Expected Tauri bundle directory missing: ${dir}`);
	}
	const files = readdirSync(dir)
		.filter((name) => name.endsWith(suffix) && name.includes(TAURI_CONF.version))
		.sort();
	if (files.length !== 1) {
		throw new Error(
			`Expected exactly 1 ${suffix} installer for version ${TAURI_CONF.version} in ${dir}, found: ${files.join(', ') || '(none)'}`
		);
	}
	for (const name of files) {
		copyFileSync(join(dir, name), join(OUT, name));
	}
}

function findFilesNamed(dir, targetName) {
	const found = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.isSymbolicLink()) continue;
		const full = join(dir, entry.name);
		if (entry.isDirectory()) found.push(...findFilesNamed(full, targetName));
		else if (entry.name === targetName) found.push(full);
	}
	return found;
}

function readOsReleaseName() {
	try {
		const raw = readFileSync('/etc/os-release', 'utf8');
		const match = /^PRETTY_NAME=(?:"([^"]+)"|(.+))$/m.exec(raw);
		return (match?.[1] ?? match?.[2] ?? 'Ubuntu Linux').trim();
	} catch {
		return 'Ubuntu Linux';
	}
}

function findCachedTool(prefixes) {
	const dirs = [
		process.env.XDG_CACHE_HOME ? join(process.env.XDG_CACHE_HOME, 'tauri') : '',
		join(homedir(), '.cache', 'tauri'),
	].filter(Boolean);
	for (const dir of dirs) {
		if (!existsSync(dir)) continue;
		const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
			a.name < b.name ? -1 : a.name > b.name ? 1 : 0
		);
		for (const entry of entries) {
			if (!prefixes.some((prefix) => entry.name.startsWith(prefix))) continue;
			const candidate = join(dir, entry.name);
			if (
				entry.isFile() ||
				(entry.isSymbolicLink() && statSync(candidate, { throwIfNoEntry: false })?.isFile())
			) {
				return candidate;
			}
		}
	}
	return null;
}

function repackAppImage(originalAppImage, squashfsRoot, outAppImage, workDir) {
	const appImageArch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
	const repackDir = join(workDir, 'repack');
	mkdirSync(repackDir, { recursive: true });
	const baseEnv = { ...tauriEnv };

	const plugin = findCachedTool(['linuxdeploy-plugin-appimage']);
	if (plugin) {
		chmodSync(plugin, 0o755);
		const attempt = spawnSync(plugin, ['--appdir', squashfsRoot], {
			cwd: repackDir,
			stdio: 'inherit',
			env: {
				...baseEnv,
				APPIMAGE_EXTRACT_AND_RUN: '1',
				ARCH: appImageArch,
				OUTPUT: outAppImage,
				NO_APPSTREAM: '1',
			},
		});
		if (attempt.status === 0) {
			if (existsSync(outAppImage)) {
				chmodSync(outAppImage, 0o755);
				return;
			}
			const built = readdirSync(repackDir).find((name) => name.endsWith('.AppImage'));
			if (built) {
				copyFileSync(join(repackDir, built), outAppImage);
				chmodSync(outAppImage, 0o755);
				return;
			}
		}
	}

	const appimagetool = findCachedTool(['appimagetool']) ?? 'appimagetool';
	const toolAttempt = spawnSync(appimagetool, [squashfsRoot, outAppImage], {
		cwd: repackDir,
		stdio: 'inherit',
		env: {
			...baseEnv,
			APPIMAGE_EXTRACT_AND_RUN: '1',
			ARCH: appImageArch,
			NO_APPSTREAM: '1',
		},
	});
	if (toolAttempt.status === 0 && existsSync(outAppImage)) {
		chmodSync(outAppImage, 0o755);
		return;
	}

	// Fallback: reuse the Type 2 AppImage runtime prefix + fresh SquashFS payload.
	const offsetEnv = { ...baseEnv };
	delete offsetEnv.APPIMAGE_EXTRACT_AND_RUN;
	const offsetRes = spawnSync(originalAppImage, ['--appimage-offset'], {
		encoding: 'utf8',
		env: offsetEnv,
	});
	const offset = Number.parseInt((offsetRes.stdout ?? '').trim(), 10);
	if (offsetRes.status !== 0 || !Number.isFinite(offset) || offset <= 0) {
		throw new Error(
			`Unable to repack AppImage: neither linuxdeploy-plugin-appimage, appimagetool, nor --appimage-offset succeeded`
		);
	}
	const squashImg = join(repackDir, 'payload.squashfs');
	run('mksquashfs', [squashfsRoot, squashImg, '-root-owned', '-noappend', '-comp', 'gzip'], {
		cwd: repackDir,
	});
	const runtimePrefix = readFileSync(originalAppImage).subarray(0, offset);
	const squashPayload = readFileSync(squashImg);
	writeFileSync(outAppImage, Buffer.concat([runtimePrefix, squashPayload]));
	chmodSync(outAppImage, 0o755);
}

/**
 * #3838: inspects the Linux AppImage's bundled system shared libraries and ELF helpers, generates
 * `APPIMAGE_SYSTEM_NOTICES.txt` from Debian/Ubuntu package metadata and `/usr/share/doc/<pkg>/copyright`,
 * writes it beside `THIRD_PARTY_NOTICES.txt` inside the AppImage (and into `dist-notices/`), and repacks.
 */
function addAppImageSystemNotices(stagedAppImage) {
	const work = mkdtempSync(join(tmpdir(), 'loam-appimage-notices-'));
	try {
		const inputCopy = join(work, 'input.AppImage');
		copyFileSync(stagedAppImage, inputCopy);
		chmodSync(inputCopy, 0o755);
		const extractEnv = { ...process.env };
		delete extractEnv.APPIMAGE_EXTRACT_AND_RUN;
		run(inputCopy, ['--appimage-extract'], { cwd: work, env: extractEnv });
		const squashfsRoot = join(work, 'squashfs-root');
		if (!existsSync(squashfsRoot)) {
			throw new Error(`AppImage extraction produced no squashfs-root in ${work}`);
		}
		const thirdParty = findFilesNamed(squashfsRoot, NOTICES_FILE);
		if (thirdParty.length !== 1) {
			throw new Error(
				`Expected exactly 1 ${NOTICES_FILE} inside AppImage, found ${thirdParty.length}`
			);
		}
		const resourceDir = dirname(thirdParty[0]);
		const resourceRel = relative(squashfsRoot, resourceDir);
		const bundledFiles = appImageBundledFiles(squashfsRoot, {
			ownBinaries: ['loam-desktop'],
			excludeDirs: [resourceRel],
		});
		if (bundledFiles.length === 0) {
			throw new Error('Expected AppImage to bundle system shared libraries, found none');
		}
		const packages = resolveDebianAppImagePackages(bundledFiles);
		const text = renderAppImageSystemNotices({
			product: TAURI_CONF.productName,
			version: TAURI_CONF.version,
			osRelease: readOsReleaseName(),
			arch: process.arch,
			packages,
		});
		writeFileSync(join(NOTICES_DIR, APPIMAGE_SYSTEM_NOTICES_FILE), text, 'utf8');
		writeFileSync(join(resourceDir, APPIMAGE_SYSTEM_NOTICES_FILE), text, 'utf8');
		console.log(
			`AppImage system notices: ${packages.length} Debian/Ubuntu packages covering ${bundledFiles.length} bundled files (${Buffer.byteLength(text)} bytes)`
		);

		const repacked = join(work, 'repacked.AppImage');
		repackAppImage(inputCopy, squashfsRoot, repacked, work);

		// Verify the repacked AppImage extracts cleanly and carries the exact system notices beside THIRD_PARTY_NOTICES.txt.
		const verifyDir = join(work, 'verify');
		mkdirSync(verifyDir, { recursive: true });
		const verifyCopy = join(verifyDir, 'verify.AppImage');
		copyFileSync(repacked, verifyCopy);
		chmodSync(verifyCopy, 0o755);
		run(verifyCopy, ['--appimage-extract'], { cwd: verifyDir, env: extractEnv });
		const verified = findFilesNamed(join(verifyDir, 'squashfs-root'), APPIMAGE_SYSTEM_NOTICES_FILE);
		if (verified.length !== 1 || readFileSync(verified[0], 'utf8') !== text) {
			throw new Error('Repacked AppImage verification failed for APPIMAGE_SYSTEM_NOTICES.txt');
		}

		copyFileSync(repacked, stagedAppImage);
		chmodSync(stagedAppImage, 0o755);
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

if (process.platform === 'linux') {
	copyMatching('deb', '.deb');
	copyMatching('appimage', '.AppImage');
	const appImageName = readdirSync(OUT).find((name) => name.endsWith('.AppImage'));
	if (!appImageName) {
		throw new Error(`Expected staged .AppImage in ${OUT}`);
	}
	addAppImageSystemNotices(join(OUT, appImageName));
} else if (process.platform === 'win32') {
	copyMatching('msi', '.msi');
} else if (process.platform === 'darwin') {
	const macosDir = join(bundleRoot, 'macos');
	const appName = `${TAURI_CONF.productName}.app`;
	const appBinary = join(macosDir, appName, 'Contents', 'MacOS', 'loam-desktop');
	if (!existsSync(appBinary)) {
		throw new Error(`Expected macOS app binary missing: ${appBinary}`);
	}
	const arch = process.arch === 'arm64' ? 'aarch64' : process.arch;
	const archiveName = `${TAURI_CONF.productName}_${TAURI_CONF.version}_${arch}.app.tar.gz`;
	run('tar', ['-czf', join(OUT, archiveName), '-C', macosDir, appName], { shell: false });
	copyMatching('dmg', '.dmg');
}

const staged = readdirSync(OUT)
	.filter((name) => name !== 'SHA256SUMS.txt')
	.sort();

const records = staged.map((name) => {
	const filePath = join(OUT, name);
	const bytes = readFileSync(filePath);
	const sizeBytes = statSync(filePath).size;
	const sha256 = createHash('sha256').update(bytes).digest('hex');
	return { name, sizeBytes, sha256 };
});

const sums = `${records.map((entry) => `${entry.sha256}  ${entry.name}`).join('\n')}\n`;
writeFileSync(join(OUT, 'SHA256SUMS.txt'), sums, 'utf8');

const summary = {
	platform: process.platform,
	arch: process.arch,
	version: TAURI_CONF.version,
	signed: false,
	installers: records,
};
writeFileSync(
	join(RESULTS, `installers-${process.platform}.json`),
	`${JSON.stringify(summary, null, '\t')}\n`,
	'utf8'
);

for (const entry of records) {
	const mib = (entry.sizeBytes / (1024 * 1024)).toFixed(2);
	console.log(
		`installer (${process.platform}): ${entry.name}  ${entry.sizeBytes} bytes (${mib} MiB)  sha256=${entry.sha256}`
	);
}
