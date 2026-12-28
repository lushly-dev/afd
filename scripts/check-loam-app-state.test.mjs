import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { checkBoundaries } from './check-boundaries.mjs';
import {
	checkLoamAppState,
	DEFAULT_ALLOWLIST,
	discoverShippedApps,
	run,
} from './check-loam-app-state.mjs';

const repoRoot = join(import.meta.dirname, '..');

function withTempRepo(files, run) {
	const dir = mkdtempSync(join(tmpdir(), 'loam-app-state-'));
	try {
		for (const [rel, content] of Object.entries(files)) {
			const full = join(dir, rel);
			mkdirSync(dirname(full), { recursive: true });
			writeFileSync(full, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
		}
		return run(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const NATIVE_MANIFEST = `
manifest_version = 5
protocol = 1
afd_contract = "1.0"

[plugin]
id = "sample"
title = "Sample"
version = "0.1.0"
description = "Made-up native app for tests."
kind = "native"
domains = ["sample"]

[native]
entry = "dist/native.js"
`;

const VIEW_MANIFEST = `
manifest_version = 5
protocol = 1
afd_contract = "1.0"

[plugin]
id = "sample-view"
title = "Sample View"
version = "0.1.0"
description = "Made-up view app for tests."
kind = "view"
domains = ["sample-view"]

[view]
handlers = "dist/handlers.html"
`;

const MOUNTED_MANIFEST = `
manifest_version = 5
protocol = 1
afd_contract = "1.0"

[plugin]
id = "sample-mounted"
title = "Sample Mounted"
version = "0.1.0"
description = "Made-up mounted app for tests."
kind = "mounted"
domains = ["sample-mounted"]

[mount]
prefix = "sample-mounted"
transport = "http"
`;

test('#6110: refuses a made-up native app with module-level mutable let state', () => {
	const result = withTempRepo(
		{
			'endpoints/loam/apps/leaky/loam-app.toml': NATIVE_MANIFEST,
			'endpoints/loam/apps/leaky/src/handlers.ts': `
let lastList: string[] = [];
export const handlers = {
	async 'sample-list'() {
		return lastList;
	},
	async 'sample-cache'(input: { items: string[] }) {
		lastList = input.items;
		return lastList;
	},
};
`,
			[DEFAULT_ALLOWLIST]: { allowed: [] },
		},
		(dir) => checkLoamAppState(dir)
	);
	assert.equal(result.checkedApps, 1);
	assert.equal(result.errors.length, 1);
	assert.match(result.errors[0], /endpoints\/loam\/apps\/leaky\/src\/handlers\.ts:2/);
	assert.match(result.errors[0], /lastList/);
	assert.match(result.errors[0], /mutable-binding/);
});

test('#6110: refuses a made-up view app with a mutated module-level Map cache', () => {
	const result = withTempRepo(
		{
			'endpoints/loam/apps/leaky-view/loam-app.toml': VIEW_MANIFEST,
			'endpoints/loam/apps/leaky-view/src/handlers.ts': `
const cache = new Map<string, string>();
export const handlers = {
	async 'sample-view-set'(input: { key: string; value: string }) {
		cache.set(input.key, input.value);
		return { ok: true };
	},
};
`,
			[DEFAULT_ALLOWLIST]: { allowed: [] },
		},
		(dir) => checkLoamAppState(dir)
	);
	assert.equal(result.checkedApps, 1);
	assert.equal(result.errors.length, 1);
	assert.match(result.errors[0], /endpoints\/loam\/apps\/leaky-view\/src\/handlers\.ts:2/);
	assert.match(result.errors[0], /cache/);
	assert.match(result.errors[0], /mutated-const/);
});

test('#6110: allows a made-up stateless app with read-only constants, lookup Sets, pure helpers, and switch/local shadowing', () => {
	const result = withTempRepo(
		{
			'endpoints/loam/apps/clean/loam-app.toml': NATIVE_MANIFEST,
			'endpoints/loam/apps/clean/src/handlers.ts': `
const ALLOWED_MODES: ReadonlySet<string> = new Set(['fast', 'full']);
const DEFAULT_LIMIT = Math.floor(100 / 2);
const ITEMS = ['alpha', 'beta'] as const;
const PATTERN = new RegExp('^ok$');
const ENCODER = new TextEncoder();
const FROZEN = Object.freeze({ version: 1 });
const pureNum = (n: number): number => n + 1;
const COMPUTED = pureNum(1);

export const handlers = {
	async 'sample-run'(input: { mode?: string; kind?: number }) {
		// Local mutable state inside a handler call and switch-case shadowing are fine.
		let count = 0;
		switch (input.kind) {
			case 1:
				const ITEMS: string[] = [];
				ITEMS.push('shadowed-in-switch');
				count += ITEMS.length;
				break;
			default:
				count += ITEMS.length;
		}
		if (input.mode && ALLOWED_MODES.has(input.mode) && PATTERN.test(input.mode)) count += 1;
		return {
			count,
			defaultLimit: DEFAULT_LIMIT,
			bytes: ENCODER.encode(String(FROZEN.version + COMPUTED)).length,
		};
	},
};
`,
			[DEFAULT_ALLOWLIST]: { allowed: [] },
		},
		(dir) => checkLoamAppState(dir)
	);
	assert.equal(result.checkedApps, 1);
	assert.equal(result.checkedFiles, 1);
	assert.deepEqual(result.errors, []);
});

test('#6110: allowlist permits a documented per-project exception and fails when stale or missing a reason', () => {
	const allowed = withTempRepo(
		{
			'endpoints/loam/apps/queued/loam-app.toml': NATIVE_MANIFEST,
			'endpoints/loam/apps/queued/src/handlers.ts': `
const queues = new Map<string, Promise<unknown>>();
export function enqueue(docId: string, tail: Promise<unknown>) {
	queues.set(docId, tail);
}
`,
			[DEFAULT_ALLOWLIST]: {
				allowed: [
					{
						file: 'endpoints/loam/apps/queued/src/handlers.ts',
						name: 'queues',
						kind: 'mutated-const',
						reason: 'Per-document write serialization promises; holds no project data.',
					},
				],
			},
		},
		(dir) => checkLoamAppState(dir)
	);
	assert.deepEqual(allowed.errors, []);
	assert.equal(allowed.allowedUsed, 1);

	// Stale allowlist entry fails loudly when the binding is removed.
	const stale = withTempRepo(
		{
			'endpoints/loam/apps/queued/loam-app.toml': NATIVE_MANIFEST,
			'endpoints/loam/apps/queued/src/handlers.ts': 'export const handlers = {} as const;\n',
			[DEFAULT_ALLOWLIST]: {
				allowed: [
					{
						file: 'endpoints/loam/apps/queued/src/handlers.ts',
						name: 'queues',
						kind: 'mutated-const',
						reason: 'Per-document write serialization promises; holds no project data.',
					},
				],
			},
		},
		(dir) => checkLoamAppState(dir)
	);
	assert.equal(stale.errors.length, 1);
	assert.match(stale.errors[0], /stale allowlist entry/i);

	// Empty reason fails loudly.
	const noReason = withTempRepo(
		{
			'endpoints/loam/apps/queued/loam-app.toml': NATIVE_MANIFEST,
			'endpoints/loam/apps/queued/src/handlers.ts': `
const queues = new Map<string, Promise<unknown>>();
export function enqueue(docId: string, tail: Promise<unknown>) {
	queues.set(docId, tail);
}
`,
			[DEFAULT_ALLOWLIST]: {
				allowed: [
					{
						file: 'endpoints/loam/apps/queued/src/handlers.ts',
						name: 'queues',
						kind: 'mutated-const',
						reason: '   ',
					},
				],
			},
		},
		(dir) => checkLoamAppState(dir)
	);
	assert.ok(noReason.errors.some((e) => /reason/i.test(e)));
});

test('#6110: refuses factory calls and class instances at module level', () => {
	const result = withTempRepo(
		{
			'endpoints/loam/apps/factory-app/loam-app.toml': NATIVE_MANIFEST,
			'endpoints/loam/apps/factory-app/src/state.ts': `
class Cache {
	items: string[] = [];
}
function createCache() {
	const map = new Map<string, string>();
	return { set: (k: string, v: string) => map.set(k, v) };
}
export const fromFactory = createCache();
export const fromNew = new Cache();
`,
			[DEFAULT_ALLOWLIST]: { allowed: [] },
		},
		(dir) => checkLoamAppState(dir)
	);
	const joined = result.errors.join('\n');
	assert.match(joined, /state\.ts:.*\[stateful-init\] "fromFactory"/);
	assert.match(joined, /state\.ts:.*\[stateful-init\] "fromNew"/);
});

test('#6110: refuses cross-file mutations, re-exported collections, and helper-mutated arrays', () => {
	const result = withTempRepo(
		{
			'endpoints/loam/apps/multi-file/loam-app.toml': NATIVE_MANIFEST,
			'endpoints/loam/apps/multi-file/src/state.ts': `
export const sharedState = { last: '' };
export const rows: string[] = [];
const separated = new Set(['a']);
export { separated };
export default new Map<string, string>();
`,
			'endpoints/loam/apps/multi-file/src/handlers.ts': `
import { rows, sharedState } from './state.js';
function pushHelper(target: string[], item: string) {
	target.push(item);
}
const localBuf = ['seed'];
export const handlers = {
	async 'sample-write'(input: { value: string }) {
		sharedState.last = input.value;
		rows.push(input.value);
		pushHelper(localBuf, input.value);
		return { ok: true };
	},
};
`,
			[DEFAULT_ALLOWLIST]: { allowed: [] },
		},
		(dir) => checkLoamAppState(dir)
	);
	const joined = result.errors.join('\n');
	assert.match(joined, /state\.ts:.*\[mutated-const\] "rows"/);
	assert.match(joined, /state\.ts:.*\[exported-mutable-collection\] "separated"/);
	assert.match(joined, /state\.ts:.*\[exported-mutable-collection\] "default"/);
	assert.match(joined, /handlers\.ts:.*\[mutated-const\] "sharedState"/);
	assert.match(joined, /handlers\.ts:.*\[mutated-const\] "rows"/);
	assert.match(joined, /handlers\.ts:.*\[mutated-const\] "localBuf"/);
});

test('#6110: scans src/engine folders inside shipped apps', () => {
	const result = withTempRepo(
		{
			'endpoints/loam/apps/with-engine/loam-app.toml': NATIVE_MANIFEST,
			'endpoints/loam/apps/with-engine/src/engine/cache.ts': `
let hiddenInEngine = 0;
export const bump = () => ++hiddenInEngine;
`,
			[DEFAULT_ALLOWLIST]: { allowed: [] },
		},
		(dir) => checkLoamAppState(dir)
	);
	assert.equal(result.errors.length, 1);
	assert.match(result.errors[0], /src\/engine\/cache\.ts:.*\[mutable-binding\] "hiddenInEngine"/);
});

test('#6110: refuses static arrow-function mutations and static readonly mutable collections', () => {
	const result = withTempRepo(
		{
			'endpoints/loam/apps/static-app/loam-app.toml': NATIVE_MANIFEST,
			'endpoints/loam/apps/static-app/src/holder.ts': `
export class Holder {
	static cached = '';
	static readonly bag = new Map<string, string>();
	static update = (v: string) => {
		this.cached = v;
	};
}
`,
			[DEFAULT_ALLOWLIST]: { allowed: [] },
		},
		(dir) => checkLoamAppState(dir)
	);
	const joined = result.errors.join('\n');
	assert.match(joined, /\[mutable-static\] "Holder\.cached"/);
	assert.match(joined, /\[mutable-static\] "Holder\.bag"/);
});

test('#6110: refuses destructured factory and class initializers', () => {
	const destructured = withTempRepo(
		{
			'endpoints/loam/apps/destr/loam-app.toml': NATIVE_MANIFEST,
			'endpoints/loam/apps/destr/src/state.ts': `
class Cache { items: string[] = []; }
function createCache() { return { get: () => '', set: () => {} }; }
const { get, set } = createCache();
const { items } = new Cache();
export const api = { get, set, items };
`,
			[DEFAULT_ALLOWLIST]: { allowed: [] },
		},
		(dir) => checkLoamAppState(dir)
	);
	const destrOut = destructured.errors.join('\n');
	assert.match(destrOut, /\[stateful-init\] "get"/);
	assert.match(destrOut, /\[stateful-init\] "set"/);
	assert.match(destrOut, /\[stateful-init\] "items"/);
});

test('#6110: refuses block-body IIFE return values that are mutated or non-primitive', () => {
	const blockIife = withTempRepo(
		{
			'endpoints/loam/apps/iife-ret/loam-app.toml': NATIVE_MANIFEST,
			'endpoints/loam/apps/iife-ret/src/state.ts': `
const cache = (() => { return new Map<string, string>(); })();
const box = (() => { return { v: 0 }; })();
export function put(k: string, v: string, n: number) {
	cache.set(k, v);
	box.v = n;
}
`,
			[DEFAULT_ALLOWLIST]: { allowed: [] },
		},
		(dir) => checkLoamAppState(dir)
	);
	const iifeOut = blockIife.errors.join('\n');
	assert.match(iifeOut, /\[mutated-const\] "cache"/);
	assert.match(iifeOut, /\[mutated-const\] "box"/);
});

test('#6110: handles hoisted local exports and ignores re-exports of same-named symbols', () => {
	const exportsCheck = withTempRepo(
		{
			'endpoints/loam/apps/exports/loam-app.toml': NATIVE_MANIFEST,
			'endpoints/loam/apps/exports/src/other.ts': 'export const ok = 1;\n',
			'endpoints/loam/apps/exports/src/hoisted.ts': `
export { hoistedSet };
const hoistedSet = new Set(['a']);
const localOnly = new Set(['b']);
export { ok as localOnly } from './other.js';
export const has = (x: string) => localOnly.has(x);
`,
			[DEFAULT_ALLOWLIST]: { allowed: [] },
		},
		(dir) => checkLoamAppState(dir)
	);
	assert.equal(exportsCheck.errors.length, 1);
	assert.match(exportsCheck.errors[0], /\[exported-mutable-collection\] "hoistedSet"/);
});

test('#6110: refuses awaited default-exported factory calls', () => {
	const awaitedDefault = withTempRepo(
		{
			'endpoints/loam/apps/await-def/loam-app.toml': NATIVE_MANIFEST,
			'endpoints/loam/apps/await-def/src/state.ts': `
async function createAsyncPort() { return {}; }
export default await createAsyncPort();
`,
			[DEFAULT_ALLOWLIST]: { allowed: [] },
		},
		(dir) => checkLoamAppState(dir)
	);
	assert.equal(awaitedDefault.errors.length, 1);
	assert.match(awaitedDefault.errors[0], /\[stateful-init\] "default"/);
});

test('#6110: refuses subtle mutable module-level patterns (aliases, destructuring, for-of, IIFEs, statics, globals, default objects)', () => {
	const result = withTempRepo(
		{
			'endpoints/loam/plugins/tricky/app/loam-app.toml': NATIVE_MANIFEST,
			'endpoints/loam/plugins/tricky/app/src/nested/deep/state.ts': `
const box = { last: '', nested: { v: '' } };
const { destructuredBox } = { destructuredBox: { last: '' } };
const list = [{ v: '' }];
const hidden = new Map<string, number>();
const helperMutated = new Map<string, string>();
export const sharedSet = new Set<string>();
const counter = (() => {
	let n = 0;
	return () => ++n;
})();
const objIife = (async () => {
	const st = { v: '' };
	return (x: string) => {
		st.v = x;
	};
})();
if (true) {
	var leakedVar = 1;
}
function fnWithProp() {}

class Holder {
	static cached = '';
	static readonly bag = new Map<string, string>();
	static update = (v: string) => {
		this.cached = v;
	};
}

export default {
	last: '',
	put(v: string) {
		this.last = v;
	},
};

export function mutate(v: string, ext: (m: Map<string, string>) => void) {
	box.last = v;
	const sub = box.nested;
	sub.v = v;
	const { nested } = box;
	nested.v = v;
	destructuredBox.last = v;
	for (const item of list) item.v = v;
	const alias = hidden;
	alias['set'](v, 1);
	ext(helperMutated);
	fnWithProp.last = v;
	(globalThis as Record<string, unknown>).__leak = v;
	Holder.update(v);
	return [counter(), objIife, leakedVar];
}
`,
			'endpoints/loam/plugins/tricky/app/src/nested/deep/anon-class.ts': `
export default class {
	static value = '';
	static set(v: string) {
		this.value = v;
	}
}
`,
			[DEFAULT_ALLOWLIST]: { allowed: [] },
		},
		(dir) => checkLoamAppState(dir)
	);
	const joined = result.errors.join('\n');
	assert.match(joined, /\[mutated-const\] "box"/);
	assert.match(joined, /\[mutated-const\] "destructuredBox"/);
	assert.match(joined, /\[mutated-const\] "list"/);
	assert.match(joined, /\[mutated-const\] "hidden"/);
	assert.match(joined, /\[mutated-const\] "helperMutated"/);
	assert.match(joined, /\[exported-mutable-collection\] "sharedSet"/);
	assert.match(joined, /\[mutable-binding\] "counter"/);
	assert.match(joined, /\[mutable-binding\] "objIife"/);
	assert.match(joined, /\[mutable-binding\] "leakedVar"/);
	assert.match(joined, /\[mutated-const\] "fnWithProp"/);
	assert.match(joined, /\[mutable-static\] "Holder\.cached"/);
	assert.match(joined, /\[mutable-static\] "Holder\.bag"/);
	assert.match(joined, /\[mutated-const\] "default"/);
	assert.match(joined, /\[global-write\] "globalThis\.__leak"/);
	assert.match(joined, /anon-class\.ts:.*\[mutable-static\] "<default-class>\.value"/);
});

test('#6110: skips mounted apps, deduplicates multi-manifest apps, and fails on empty discovery or empty src', () => {
	const multiAndMounted = withTempRepo(
		{
			'endpoints/loam/apps/multi/manifests/native.toml': NATIVE_MANIFEST,
			'endpoints/loam/apps/multi/manifests/view.toml': VIEW_MANIFEST,
			'endpoints/loam/apps/multi/manifests/mounted.toml': MOUNTED_MANIFEST,
			'endpoints/loam/apps/multi/src/handlers.ts': 'export const handlers = {} as const;\n',
			'endpoints/loam/apps/only-mounted/loam-app.toml': MOUNTED_MANIFEST,
			[DEFAULT_ALLOWLIST]: { allowed: [] },
		},
		(dir) => {
			const discovered = discoverShippedApps(dir);
			const checked = checkLoamAppState(dir);
			return { discovered, checked };
		}
	);
	assert.deepEqual(multiAndMounted.discovered.errors, []);
	assert.equal(multiAndMounted.discovered.apps.length, 1);
	assert.equal(multiAndMounted.discovered.apps[0].dir, 'endpoints/loam/apps/multi');
	assert.deepEqual(multiAndMounted.discovered.apps[0].kinds, ['native', 'view']);
	assert.deepEqual(multiAndMounted.checked.errors, []);

	const emptyRepo = withTempRepo({ [DEFAULT_ALLOWLIST]: { allowed: [] } }, (dir) =>
		checkLoamAppState(dir)
	);
	assert.ok(emptyRepo.errors.some((e) => /no shipped loam apps/i.test(e)));

	const emptySrc = withTempRepo(
		{
			'endpoints/loam/apps/empty/loam-app.toml': NATIVE_MANIFEST,
			[DEFAULT_ALLOWLIST]: { allowed: [] },
		},
		(dir) => checkLoamAppState(dir)
	);
	assert.ok(emptySrc.errors.some((e) => /no source files/i.test(e)));
});

test('#6110: the real repository covers every shipped view and native app and passes with the policy allowlist', () => {
	const discovered = discoverShippedApps(repoRoot);
	assert.deepEqual(discovered.errors, []);
	const dirs = discovered.apps.map((app) => app.dir).sort();
	assert.deepEqual(dirs, [
		'endpoints/loam/apps/checklist',
		'endpoints/loam/apps/hello',
		'endpoints/loam/apps/notes',
		'endpoints/loam/apps/tally',
		'endpoints/loam/apps/tasks',
		'endpoints/loam/plugins/health',
		'endpoints/loam/plugins/mail/app',
		'endpoints/loam/plugins/violet/app',
	]);

	const result = checkLoamAppState(repoRoot);
	assert.deepEqual(result.errors, []);
	assert.equal(result.checkedApps, 8);
	assert.ok(result.checkedFiles >= 90, `expected >= 90 source files, got ${result.checkedFiles}`);
});

test('#6110: checkBoundaries invokes checkLoamAppState and CLI run() reports exit codes 0, 1, and 2', () => {
	const boundaryResult = withTempRepo(
		{
			'endpoints/loam/apps/leaky/package.json': {
				name: '@x/loam-app-leaky',
				version: '0.1.0',
				exports: { '.': { types: './dist/index.d.ts', import: './dist/index.js' } },
			},
			'endpoints/loam/apps/leaky/loam-app.toml': NATIVE_MANIFEST,
			'endpoints/loam/apps/leaky/src/index.ts':
				'let leakedCache = 0;\nexport const get = () => leakedCache;\n',
			[DEFAULT_ALLOWLIST]: { allowed: [] },
		},
		(dir) =>
			checkBoundaries(dir, {
				schemaVersion: 1,
				families: ['loam'],
				discoveryRoots: ['endpoints'],
				exclude: [],
				quarantine: [],
				units: [],
			})
	);
	assert.ok(
		boundaryResult.errors.some(
			(e) => e.includes('endpoints/loam/apps/leaky/src/index.ts') && e.includes('leakedCache')
		),
		`expected checkBoundaries to report leakedCache, got: ${boundaryResult.errors.join('\n')}`
	);

	const logs = [];
	const errs = [];
	assert.equal(
		run([], { root: repoRoot, log: (m) => logs.push(m), error: (m) => errs.push(m) }),
		0
	);
	assert.equal(errs.length, 0);
	assert.match(logs.join('\n'), /Shipped Loam app state:.*across 8 app\(s\)/);

	const failLogs = [];
	const failErrs = [];
	const failExit = withTempRepo(
		{
			'endpoints/loam/apps/leaky/loam-app.toml': NATIVE_MANIFEST,
			'endpoints/loam/apps/leaky/src/handlers.ts':
				'let leaked = 0;\nexport const get = () => leaked;\n',
			[DEFAULT_ALLOWLIST]: { allowed: [] },
		},
		(dir) => run([], { root: dir, log: (m) => failLogs.push(m), error: (m) => failErrs.push(m) })
	);
	assert.equal(failExit, 1);
	assert.equal(failLogs.length, 0);
	assert.match(failErrs.join('\n'), /leaked/);

	const badLogs = [];
	const badErrs = [];
	assert.equal(
		run(['--unknown-flag'], {
			root: repoRoot,
			log: (m) => badLogs.push(m),
			error: (m) => badErrs.push(m),
		}),
		2
	);
	assert.match(badErrs.join('\n'), /unknown argument/);
});
