import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { hostError } from './host.js';
import {
	missingBuildPeer,
	missingTestPeer,
	OPTIONAL_PEER_MISSING,
	OPTIONAL_PEERS,
	optionalPeerInstall,
	peerInstalled,
	TEST_HELPER_SPECIFIERS,
} from './optional-peers.js';

const manifest = JSON.parse(readFileSync(join(import.meta.dirname, '../package.json'), 'utf8'));

describe('optional peers', () => {
	it('are the manifest’s optional peers, at its ranges, and dependencies of nothing', () => {
		const listed = { ...OPTIONAL_PEERS.build, ...OPTIONAL_PEERS.test };
		expect(OPTIONAL_PEERS.serve).toEqual(OPTIONAL_PEERS.build);
		const optional = Object.keys(manifest.peerDependenciesMeta).filter(
			(name) => manifest.peerDependenciesMeta[name].optional === true
		);
		expect(optional.sort()).toEqual(Object.keys(listed).sort());
		for (const [name, range] of Object.entries(listed)) {
			expect(manifest.peerDependencies[name], name).toBe(range);
			// The workspace still installs them, at the same range, for its own build and stories.
			expect(manifest.devDependencies[name], name).toBe(range);
			expect(manifest.dependencies[name], name).toBeUndefined();
		}
	});

	it('name one install command for everything a feature needs', () => {
		expect(optionalPeerInstall('build')).toBe('npm install --save-dev "vite@^8.3.0"');
		expect(optionalPeerInstall('test')).toContain('"@vitest/expect@3.2.4"');
		expect(optionalPeerInstall('test')).toContain('"@testing-library/jest-dom@6.9.1"');
	});
});

describe('the static build without Vite', () => {
	const notFound = (specifier: string) =>
		Object.assign(
			new Error(
				`Cannot find package '${specifier}' imported from /project/node_modules/@lushly-dev/specimen/dist/vite.js`
			),
			{ code: 'ERR_MODULE_NOT_FOUND' }
		);

	it('fails naming Vite and the command that installs it', () => {
		const cause = notFound('vite');
		const error = missingBuildPeer(cause);
		expect(error?.code).toBe(OPTIONAL_PEER_MISSING);
		expect(error?.message).toBe(
			'Specimen\'s static build needs vite, an optional peer dependency of @lushly-dev/specimen that is not installed. Install what it needs with `npm install --save-dev "vite@^8.3.0"`.'
		);
		expect(error?.suggestion).toContain('npm install --save-dev "vite@^8.3.0"');
		expect(error?.details).toEqual({
			feature: 'build',
			package: 'vite',
			peers: { vite: '^8.3.0' },
		});
		expect(error?.cause).toBe(cause);
	});

	it('names the interactive bench when serving needed Vite', () => {
		const error = missingBuildPeer(notFound('vite'), 'serve');
		expect(error?.code).toBe(OPTIONAL_PEER_MISSING);
		expect(error?.message).toMatch(/^Specimen's interactive bench needs vite, /);
		expect(error?.details).toMatchObject({ feature: 'serve', package: 'vite' });
	});

	it('leaves any other failure as it was', () => {
		expect(missingBuildPeer(notFound('rolldown'))).toBeUndefined();
		expect(missingBuildPeer(new Error("Cannot find package 'vite'"))).toBeUndefined();
		expect(missingBuildPeer(undefined)).toBeUndefined();
	});
});

describe('the test helpers without their peers', () => {
	// Chromium's error, as a consumer without the helpers sees it.
	const unresolved = (specifier: string) =>
		`TypeError: Failed to resolve module specifier "${specifier}". Relative references must start with either "/", "./", or "../".`;

	const absent = () => false;

	it('are exactly the bare modules ./test imports at runtime', () => {
		const source = readFileSync(join(import.meta.dirname, 'test.ts'), 'utf8');
		const imported = [
			...source.matchAll(/^(?:import|export) (?!type )[^;]*? from '([^'.][^']*)';/gms),
		].map((match) => match[1]);
		expect([...new Set(imported)].sort()).toEqual([...TEST_HELPER_SPECIFIERS].sort());
	});

	it('find the helper the page could not resolve, by package, when it is not installed', () => {
		expect(missingTestPeer(unresolved('@testing-library/dom'), absent)).toBe(
			'@testing-library/dom'
		);
		expect(missingTestPeer(unresolved('@testing-library/jest-dom/matchers'), absent)).toBe(
			'@testing-library/jest-dom'
		);
		expect(missingTestPeer(unresolved('chai'), absent)).toBe('chai');
	});

	it('leave the page’s own imports alone: other entries, other packages and installed helpers', () => {
		// Another entry of a helper is the page's import, which installing the helpers cannot fix.
		expect(missingTestPeer(unresolved('chai/nonexistent-entry'), absent)).toBeUndefined();
		expect(missingTestPeer(unresolved('@testing-library/jest-dom'), absent)).toBeUndefined();
		expect(missingTestPeer(unresolved('chai-extra'), absent)).toBeUndefined();
		expect(missingTestPeer(unresolved('./missing.js'), absent)).toBeUndefined();
		// This workspace installs every helper, so an unresolved `chai` here is not a missing peer.
		expect(peerInstalled('chai')).toBe(true);
		expect(peerInstalled('@testing-library/jest-dom')).toBe(true);
		expect(peerInstalled('not-a-package-anyone-installs')).toBe(false);
		expect(missingTestPeer(unresolved('chai'))).toBeUndefined();
		expect(hostError({ message: unresolved('chai'), causes: [] }).code).toBeUndefined();
	});

	it('turn the page’s unresolved import into one naming the peers to install', () => {
		const error = hostError({ message: unresolved('@vitest/expect'), causes: [] }, absent);
		expect(error.code).toBe(OPTIONAL_PEER_MISSING);
		expect(error.message).toMatch(
			/^@lushly-dev\/specimen\/test needs @vitest\/expect, an optional peer dependency of @lushly-dev\/specimen that is not installed\. Install what it needs with `npm install --save-dev .*`\. The page reported: TypeError: Failed to resolve module specifier/
		);
		expect(error.suggestion).toContain(optionalPeerInstall('test'));
		expect(error.details).toMatchObject({ feature: 'test', package: '@vitest/expect' });
	});

	it('leave a failure the host already explained as it was', () => {
		const coded = hostError({ message: unresolved('chai'), causes: [], code: 'HOST_CODE' }, absent);
		expect(coded.code).toBe('HOST_CODE');
		expect(coded.message).toBe(unresolved('chai'));
	});
});
