/**
 * `scripts/budget.mjs`: chunk-hash stabilization for gzip rows (#6104).
 *
 * Replaces only the hashes of files emitted by the current build with deterministic per-chunk
 * base64url stand-ins of the same length and alphabet, so unrelated chunk-hash churn never moves
 * gzip measurements while keeping real hash compression entropy intact.
 */
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import * as budget from '../../scripts/budget.mjs';

const BASE64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function must<T>(value: T | null | undefined, label: string): T {
	if (value === null || value === undefined) {
		throw new Error(`Expected ${label} to be defined`);
	}
	return value;
}

/** Deterministic PRNG (Mulberry32) so compression-range assertions never flake. */
function mulberry32(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function randomBase64UrlHash(next: () => number, length = 8): string {
	let out = '';
	for (let i = 0; i < length; i++) {
		out += BASE64URL[Math.floor(next() * BASE64URL.length)];
	}
	return out;
}

/** The 31 lazy chunk stems `index-*.js` imports dynamically, mirroring Loam's first-paint bundle. */
const THIRTY_ONE_STEMS = [
	'account',
	'account-menu',
	'app-check',
	'apps',
	'auth',
	'avatar',
	'copilot',
	'copilot-panel',
	'deployment',
	'desktop-store',
	'inbound',
	'inbox-bell',
	'late',
	'mount',
	'new-app',
	'notice',
	'palette',
	'palette-host',
	'principal-gate',
	'project-links',
	'resize-handle',
	'server-call',
	'sign-in',
	'surfaces',
	'switcher',
	'task-panel',
	'task-watcher',
	'toggle-reason',
	'tooltip',
	'url-sync',
	'view',
] as const;

/** Build a synthetic minified first-paint chunk naming 31 lazy chunks plus realistic payload. */
function buildSyntheticFirstPaint(hashes: readonly string[], extraContent = '') {
	const emitted = THIRTY_ONE_STEMS.map((stem, index) => ({
		type: 'chunk' as const,
		fileName: `assets/${stem}-${hashes[index]}.js`,
		facadeModuleId: `/repo/endpoints/loam/packages/web/src/${stem}.ts`,
		moduleIds: [`/repo/endpoints/loam/packages/web/src/${stem}.ts`],
		exports: ['default'],
	}));
	const loaders = emitted
		.map(
			(chunk, i) =>
				`const l${i}=()=>U(()=>import("./${chunk.fileName.slice(7)}"),[],import.meta.url);`
		)
		.join('');
	// Mix realistic minified-JS-like tokens so DEFLATE builds a representative dictionary.
	const payload = Array.from(
		{ length: 420 },
		(_, i) =>
			`function fn${i}(e,t){const r=e.get("k${i}")??t.scope;return r?{ok:!0,id:"n${i}",v:r.length+${i}}:{ok:!1,code:"E_${i}"}}`
	).join('');
	const code = `${payload}${loaders}${extraContent}`;
	const indexChunk = {
		type: 'chunk' as const,
		fileName: `assets/index-${hashes[THIRTY_ONE_STEMS.length] ?? 'Idx00001'}.js`,
		facadeModuleId: '/repo/endpoints/loam/packages/web/src/main.ts',
		moduleIds: ['/repo/endpoints/loam/packages/web/src/main.ts'],
		isEntry: true,
		code,
	};
	return { code, output: [indexChunk, ...emitted] };
}

describe('budget: steady chunk-hash normalization for gzip rows (#6104)', () => {
	it('measures the exact same gzip size for two builds that differ only in emitted chunk hashes', () => {
		const rngA = mulberry32(101);
		const rngB = mulberry32(202);
		const hashesA = Array.from({ length: THIRTY_ONE_STEMS.length + 1 }, () =>
			randomBase64UrlHash(rngA)
		);
		const hashesB = Array.from({ length: THIRTY_ONE_STEMS.length + 1 }, () =>
			randomBase64UrlHash(rngB)
		);

		const buildA = buildSyntheticFirstPaint(hashesA);
		const buildB = buildSyntheticFirstPaint(hashesB);

		const rawA = gzipSync(Buffer.from(buildA.code), { level: 9 }).length;
		const rawB = gzipSync(Buffer.from(buildB.code), { level: 9 }).length;
		expect(buildA.code.length).toBe(buildB.code.length);
		expect(buildA.code).not.toBe(buildB.code);

		const normA = budget.createChunkHashNormalizer(buildA.output, {
			root: '/repo/endpoints/loam/packages/web',
		});
		const normB = budget.createChunkHashNormalizer(buildB.output, {
			root: '/repo/endpoints/loam/packages/web',
		});

		expect(normA.normalize(buildA.code)).toBe(normB.normalize(buildB.code));
		expect(budget.stableGzipBytes(buildA.code, normA)).toBe(
			budget.stableGzipBytes(buildB.code, normB)
		);
		expect(
			budget.stableGzipBytes(buildA.code, buildA.output, {
				root: '/repo/endpoints/loam/packages/web',
			})
		).toBe(budget.stableGzipBytes(buildB.code, normB));

		// Sanity: confirm raw gzip actually moves across hash sets on this synthetic chunk.
		const rawSizes = new Set([rawA, rawB]);
		for (let seed = 300; seed < 320 && rawSizes.size < 2; seed++) {
			const rng = mulberry32(seed);
			const hashes = Array.from({ length: THIRTY_ONE_STEMS.length + 1 }, () =>
				randomBase64UrlHash(rng)
			);
			rawSizes.add(
				gzipSync(Buffer.from(buildSyntheticFirstPaint(hashes).code), { level: 9 }).length
			);
		}
		expect(rawSizes.size).toBeGreaterThan(1);
	});

	it('compresses stand-ins within the real random-hash range, unlike a single fixed string', () => {
		const rng = mulberry32(404);
		const randomSizes: number[] = [];
		let sampleBuild: ReturnType<typeof buildSyntheticFirstPaint> | undefined;

		for (let trial = 0; trial < 200; trial++) {
			const hashes = Array.from({ length: THIRTY_ONE_STEMS.length + 1 }, () =>
				randomBase64UrlHash(rng)
			);
			const built = buildSyntheticFirstPaint(hashes);
			if (trial === 0) sampleBuild = built;
			randomSizes.push(gzipSync(Buffer.from(built.code), { level: 9 }).length);
		}
		randomSizes.sort((a, b) => a - b);
		const minRandom = must(randomSizes[0], 'minRandom');
		const maxRandom = must(randomSizes.at(-1), 'maxRandom');
		const sample = must(sampleBuild, 'sampleBuild');

		// Replacing all 31 hashes with one fixed string collapses entropy far below real hashes.
		const fixedBuild = buildSyntheticFirstPaint(
			Array.from({ length: THIRTY_ONE_STEMS.length + 1 }, () => 'AAAAAAAA')
		);
		const fixedGzip = gzipSync(Buffer.from(fixedBuild.code), { level: 9 }).length;
		expect(fixedGzip).toBeLessThan(minRandom - 40);

		// Per-chunk stand-ins keep real base64url length/alphabet and land inside the random-hash band.
		const normalizer = budget.createChunkHashNormalizer(sample.output, {
			root: '/repo/endpoints/loam/packages/web',
		});
		const steadyGzip = budget.stableGzipBytes(sample.code, normalizer);
		expect(steadyGzip).toBeGreaterThanOrEqual(minRandom);
		expect(steadyGzip).toBeLessThanOrEqual(maxRandom);

		// Every stand-in has distinct 8-char base64url hashes and preserves byte length.
		const standInHashes = new Set<string>();
		for (const [original, standIn] of normalizer.standIns) {
			expect(standIn.length).toBe(original.length);
			const match = must(/-([A-Za-z0-9_-]{8})\.[^./]+$/.exec(standIn), 'standIn hash match');
			standInHashes.add(must(match[1], 'standIn hash group'));
		}
		expect(standInHashes.size).toBe(normalizer.standIns.size);
		expect(Buffer.byteLength(normalizer.normalize(sample.code))).toBe(
			Buffer.byteLength(sample.code)
		);
	});

	it('still changes the measured gzip size when one byte of real content is added', () => {
		const rng = mulberry32(505);
		const hashes = Array.from({ length: THIRTY_ONE_STEMS.length + 1 }, () =>
			randomBase64UrlHash(rng)
		);
		const base = buildSyntheticFirstPaint(hashes);
		const normalizer = budget.createChunkHashNormalizer(base.output, {
			root: '/repo/endpoints/loam/packages/web',
		});
		const baseGzip = budget.stableGzipBytes(base.code, normalizer);

		// Adding one high-entropy byte outside the repeating dictionary increases the compressed size.
		const withOneByte = buildSyntheticFirstPaint(hashes, '\u007f');
		expect(Buffer.byteLength(withOneByte.code)).toBe(Buffer.byteLength(base.code) + 1);
		const grownGzip = budget.stableGzipBytes(withOneByte.code, normalizer);
		expect(grownGzip).not.toBe(baseGzip);
		expect(grownGzip).toBeGreaterThan(baseGzip);
	});

	it('replaces only emitted file hashes, never arbitrary hash-like text or superstrings', () => {
		const output = [
			{
				type: 'chunk' as const,
				fileName: 'assets/account-hgRESqB6.js',
				facadeModuleId: '/repo/src/account.ts',
				moduleIds: [],
			},
			{
				type: 'chunk' as const,
				fileName: 'assets/system-dismiss-BuqaYyd-.js',
				facadeModuleId: '/repo/src/system-dismiss.ts',
				moduleIds: [],
			},
			{
				type: 'chunk' as const,
				fileName: 'assets/shell-command-names-COthy7-T.js',
				facadeModuleId: '/repo/src/shell-command-names.ts',
				moduleIds: [],
			},
			{
				type: 'asset' as const,
				fileName: 'assets/index-CETpK63J.css',
				originalFileNames: ['/repo/src/index.css'],
			},
		];
		const normalizer = budget.createChunkHashNormalizer(output, { root: '/repo' });

		const code = [
			'import("./account-hgRESqB6.js");',
			'import("./system-dismiss-BuqaYyd-.js");',
			'import("./shell-command-names-COthy7-T.js");',
			'const css = ["./index-CETpK63J.css"];',
			'const notEmitted = "./phantom-AbCdEf12.js";',
			'const bareHash = "hgRESqB6";',
			'const prefixed = "./my-account-hgRESqB6.js";',
			'const suffixed = "./account-hgRESqB6.js.map";',
			'const dollarPrefixed = "$account-hgRESqB6.js";',
		].join('\n');

		const normalized = normalizer.normalize(code);
		const accountStandIn = must(
			normalizer.standIns.get('assets/account-hgRESqB6.js'),
			'account'
		).slice(7);
		const dismissStandIn = must(
			normalizer.standIns.get('assets/system-dismiss-BuqaYyd-.js'),
			'dismiss'
		).slice(7);
		const shellStandIn = must(
			normalizer.standIns.get('assets/shell-command-names-COthy7-T.js'),
			'shell'
		).slice(7);
		const cssStandIn = must(normalizer.standIns.get('assets/index-CETpK63J.css'), 'css').slice(7);

		expect(normalized).toContain(`import("./${accountStandIn}");`);
		expect(normalized).toContain(`import("./${dismissStandIn}");`);
		expect(normalized).toContain(`import("./${shellStandIn}");`);
		expect(normalized).toContain(`const css = ["./${cssStandIn}"];`);
		expect(normalized).toContain('const notEmitted = "./phantom-AbCdEf12.js";');
		expect(normalized).toContain('const bareHash = "hgRESqB6";');
		expect(normalized).toContain('const prefixed = "./my-account-hgRESqB6.js";');
		expect(normalized).toContain('const suffixed = "./account-hgRESqB6.js.map";');
		expect(normalized).toContain('const dollarPrefixed = "$account-hgRESqB6.js";');
	});

	it('gives duplicate-named chunks distinct stand-ins in a fixed hash-independent order', () => {
		const build1 = [
			{
				type: 'chunk' as const,
				fileName: 'assets/desktop-store-AAAA1111.js',
				facadeModuleId: '/worktree-a/endpoints/loam/packages/web/src/desktop-store.ts',
				moduleIds: [],
				exports: ['desktopKernel'],
			},
			{
				type: 'chunk' as const,
				fileName: 'assets/desktop-store-ZZZZ9999.js',
				facadeModuleId: null,
				moduleIds: ['/worktree-a/endpoints/loam/packages/web/src/desktop-store.ts'],
				exports: ['a', 'b'],
			},
		];
		// Swap hash alphabetical order, flip output array order, and move worktree root.
		const build2 = [
			{
				type: 'chunk' as const,
				fileName: 'assets/desktop-store-BBBB2222.js',
				facadeModuleId: null,
				moduleIds: ['/worktree-b/endpoints/loam/packages/web/src/desktop-store.ts'],
				exports: ['a', 'b'],
			},
			{
				type: 'chunk' as const,
				fileName: 'assets/desktop-store-YYYY8888.js',
				facadeModuleId: '/worktree-b/endpoints/loam/packages/web/src/desktop-store.ts',
				moduleIds: [],
				exports: ['desktopKernel'],
			},
		];

		const norm1 = budget.createChunkHashNormalizer(build1, {
			root: '/worktree-a/endpoints/loam/packages/web',
		});
		const norm2 = budget.createChunkHashNormalizer(build2, {
			root: '/worktree-b/endpoints/loam/packages/web',
		});

		const facadeStandIn1 = norm1.standIns.get('assets/desktop-store-AAAA1111.js');
		const backingStandIn1 = norm1.standIns.get('assets/desktop-store-ZZZZ9999.js');
		const backingStandIn2 = norm2.standIns.get('assets/desktop-store-BBBB2222.js');
		const facadeStandIn2 = norm2.standIns.get('assets/desktop-store-YYYY8888.js');

		expect(facadeStandIn1).toBeDefined();
		expect(backingStandIn1).toBeDefined();
		expect(facadeStandIn1).not.toBe(backingStandIn1);
		expect(facadeStandIn1).toBe(facadeStandIn2);
		expect(backingStandIn1).toBe(backingStandIn2);

		const code1 = 'import("./desktop-store-AAAA1111.js");import("./desktop-store-ZZZZ9999.js");';
		const code2 = 'import("./desktop-store-YYYY8888.js");import("./desktop-store-BBBB2222.js");';
		expect(norm1.normalize(code1)).toBe(norm2.normalize(code2));
	});

	it('performs single-pass replacement without cascading when one stand-in matches another real filename', () => {
		const probe = budget.createChunkHashNormalizer(
			[
				{
					type: 'chunk' as const,
					fileName: 'assets/alpha-11111111.js',
					facadeModuleId: '/repo/src/alpha.ts',
					moduleIds: [],
				},
			],
			{ root: '/repo' }
		);
		const alphaStandIn = must(probe.standIns.get('assets/alpha-11111111.js'), 'alphaStandIn');
		const alphaStandInHash = must(
			must(/-([A-Za-z0-9_-]{8})\.js$/.exec(alphaStandIn), 'alphaStandIn match')[1],
			'alphaStandInHash'
		);

		const output = [
			{
				type: 'chunk' as const,
				fileName: 'assets/alpha-11111111.js',
				facadeModuleId: '/repo/src/alpha-a.ts',
				moduleIds: [],
			},
			{
				type: 'chunk' as const,
				fileName: `assets/alpha-${alphaStandInHash}.js`,
				facadeModuleId: '/repo/src/alpha-b.ts',
				moduleIds: [],
			},
		];
		const norm = budget.createChunkHashNormalizer(output, { root: '/repo' });
		const first = must(norm.standIns.get('assets/alpha-11111111.js'), 'first').slice(7);
		const second = must(norm.standIns.get(`assets/alpha-${alphaStandInHash}.js`), 'second').slice(
			7
		);
		expect(first).toBe(`alpha-${alphaStandInHash}.js`);
		expect(second).not.toBe(first);

		// A single pass replaces alpha-11111111.js -> first, without re-replacing `first` into `second`.
		expect(norm.normalize('import("./alpha-11111111.js");')).toBe(`import("./${first}");`);
		expect(norm.normalize(`import("./alpha-${alphaStandInHash}.js");`)).toBe(
			`import("./${second}");`
		);
	});

	it('fails closed if two duplicate-named chunks lack hash-independent metadata to order them', () => {
		const ambiguous = [
			{ type: 'chunk' as const, fileName: 'assets/dup-AAAA1111.js' },
			{ type: 'chunk' as const, fileName: 'assets/dup-BBBB2222.js' },
		];
		expect(() => budget.createChunkHashNormalizer(ambiguous)).toThrow(/duplicate emitted/i);
	});

	it('fails closed if two emitted files in different directories share the same hashed basename', () => {
		const colliding = [
			{
				type: 'chunk' as const,
				fileName: 'a/shared-AAAA1111.js',
				facadeModuleId: '/repo/src/a.ts',
			},
			{
				type: 'chunk' as const,
				fileName: 'b/shared-AAAA1111.js',
				facadeModuleId: '/repo/src/b.ts',
			},
		];
		expect(() => budget.createChunkHashNormalizer(colliding, { root: '/repo' })).toThrow(
			/duplicate emitted basename/i
		);
	});
});
