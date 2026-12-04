/**
 * Specimen's optional peer dependencies: packages only one part of it needs, which the project
 * installs when it uses that part. Listing, rendering and comparing need none of them. The ranges
 * are the manifest's `peerDependencies`, which a unit test holds them to.
 */
import { createRequire } from 'node:module';
import type { LoadedConfig } from './config.js';
import type { SpecimenHostError } from './host.js';
import type { BenchSite } from './vite.js';

export const OPTIONAL_PEERS = {
	/** The static build (`build()`, `specimen-build`), which bundles the bench with Vite. */
	build: { vite: '^8.3.0' },
	/** The interactive bench (`serveSpecimens()`, `specimen serve`), Vite's dev server. */
	serve: { vite: '^8.3.0' },
	/** `@lushly-dev/specimen/test`, the helpers a retained story's play imports. */
	test: {
		'@testing-library/dom': '^10.4.1',
		'@testing-library/jest-dom': '6.9.1',
		'@testing-library/user-event': '^14.6.13',
		'@types/chai': '^5.2.2',
		'@vitest/expect': '3.2.4',
		'@vitest/spy': '3.2.4',
		chai: '^5.2.0',
	},
} as const;

export type OptionalPeerFeature = keyof typeof OPTIONAL_PEERS;

export const OPTIONAL_PEER_MISSING = 'OPTIONAL_PEER_MISSING';

const FEATURES: Record<OptionalPeerFeature, string> = {
	build: "Specimen's static build",
	serve: "Specimen's interactive bench",
	test: '@lushly-dev/specimen/test',
};

/** The install command for every peer one feature needs, so one command fixes it. */
export function optionalPeerInstall(feature: OptionalPeerFeature): string {
	const specs = Object.entries(OPTIONAL_PEERS[feature]).map(
		([name, range]) => `"${name}@${range}"`
	);
	return `npm install --save-dev ${specs.join(' ')}`;
}

/**
 * The error for a missing optional peer, naming the feature, the package and how to install it.
 * The message carries the install command too, because a story run or matrix cell keeps only an
 * error's message in its outcome.
 */
export function optionalPeerError(
	feature: OptionalPeerFeature,
	missing: string,
	cause?: unknown
): SpecimenHostError {
	const error: SpecimenHostError = new Error(
		`${FEATURES[feature]} needs ${missing}, an optional peer dependency of @lushly-dev/specimen that is not installed. Install what it needs with \`${optionalPeerInstall(feature)}\`.`,
		cause === undefined ? undefined : { cause }
	);
	error.code = OPTIONAL_PEER_MISSING;
	error.suggestion = `Install the peers it needs with \`${optionalPeerInstall(feature)}\` (or your package manager's equivalent), then retry`;
	error.details = { feature, package: missing, peers: { ...OPTIONAL_PEERS[feature] } };
	return error;
}

function peerOf(feature: OptionalPeerFeature, specifier: string): string | undefined {
	return Object.keys(OPTIONAL_PEERS[feature]).find(
		(name) => specifier === name || specifier.startsWith(`${name}/`)
	);
}

/**
 * Node's error for an import of a Vite peer that is not installed, as the error of the feature
 * that needed it (the static build or the interactive bench); `undefined` for any other error.
 */
export function missingBuildPeer(
	error: unknown,
	feature: 'build' | 'serve' = 'build'
): SpecimenHostError | undefined {
	const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
	if (code !== 'ERR_MODULE_NOT_FOUND' || typeof message !== 'string') return undefined;
	const specifier = message.match(/Cannot find (?:package|module) '([^']+)'/)?.[1];
	const missing = specifier === undefined ? undefined : peerOf(feature, specifier);
	return missing === undefined ? undefined : optionalPeerError(feature, missing, error);
}

/** The bare specifiers `@lushly-dev/specimen/test` imports at runtime; a unit test holds them to it. */
export const TEST_HELPER_SPECIFIERS: readonly string[] = [
	'@testing-library/dom',
	'@testing-library/jest-dom/matchers',
	'@testing-library/user-event',
	'@vitest/expect',
	'@vitest/spy',
	'chai',
];

const resolver = createRequire(import.meta.url);

/**
 * Whether Specimen's own installation, where `./test` imports them from, resolves a peer. When the
 * bench's Specimen is another copy than the page's, as under a CLI installed apart, a miss here
 * leaves the page's own error rather than a wrong diagnosis.
 */
export function peerInstalled(name: string): boolean {
	for (const target of [`${name}/package.json`, name]) {
		try {
			resolver.resolve(target);
			return true;
		} catch {}
	}
	return false;
}

/**
 * The page's error when a story's import of `@lushly-dev/specimen/test` reaches a test helper that
 * is not installed: the bundle leaves the bare specifier, which Chromium then cannot resolve. The
 * peer it names, or `undefined` for any other failure: a specifier `./test` does not import, such
 * as another entry of the same package, or a helper that is installed, is the page's own problem.
 */
export function missingTestPeer(
	message: string,
	installed: (name: string) => boolean = peerInstalled
): string | undefined {
	for (const match of message.matchAll(/Failed to resolve module specifier ['"]([^'"]+)['"]/g)) {
		const specifier = match[1] as string;
		if (!TEST_HELPER_SPECIFIERS.includes(specifier)) continue;
		const missing = peerOf('test', specifier);
		if (missing !== undefined && !installed(missing)) return missing;
	}
	return undefined;
}

/**
 * The static build's site. Vite is loaded only here, so a project that never builds needs no
 * Vite; without it, the build fails naming it and how to install it.
 */
export async function prepareBuildSite(config: LoadedConfig): Promise<BenchSite> {
	const { prepareBenchSite } = await import('./vite.js').catch((error: unknown) => {
		throw missingBuildPeer(error) ?? error;
	});
	return prepareBenchSite(config);
}
