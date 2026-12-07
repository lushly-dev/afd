/**
 * P7-A8 (phase 7 specification, 11.1 and 11.2; D204): "the repository workflow accepts it". An artifact's version,
 * exported with `app-export`, is written to a directory beside the SDK; one `vite build` with the package's own
 * `vite.config.js` builds it; `loam app check` passes in it; `loam app pack` writes an `app-manifest.json` equal to the
 * version's `manifest`; and `app-import` of the export makes a draft equal to the version's files. A headless export and
 * one with a view, of the scenario apps (Groceries, and Pantry as `build-pantry` writes it) and of `app-create`'s starter.
 *
 * D204: the shell's bundles (`app-check`'s linker, the SDK's remote entry first) and Vite's behave the same: each
 * handlers bundle answers the same calls with the same results, store requests and console lines, and each view
 * bundle sends the renderer the same tree.
 *
 * The CLI's `loam app check` and `loam app pack` are loaded from its source, and Vite is the CLI's own, as
 * `check.test.ts` loads the CLI: the kernel's package takes no edge to the CLI (D213's cycle).
 */

import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { type CommandResult, MemoryJournalSink } from '@lushly-dev/afd-core';
import { validateCommandSurface } from '@lushly-dev/afd-testing/browser';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { MODEL_SCRIPTS } from '../../scenarios/model-scripts.js';
import { GROCERIES } from '../../scenarios/p7-drafts.js';
import { createKernel } from '../kernel.js';
import { createFixedEnvironment, createSeededRandom, createSteppingClock } from '../testing.js';
import type { LoamKernel } from '../types.js';
import {
	type AppArtifactMetadataV1,
	type AppArtifactV1,
	type AppCheckPortV1,
	type AppCheckReportV1,
	ARTIFACT_TABLE,
	ARTIFACT_VERSION_TABLE,
	artifactVersionRecordId,
	type StoredAppArtifactV1,
	type StoredAppVersionV1,
} from './index.js';

/** `endpoints/loam/`. */
const LOAM = fileURLToPath(new URL('../../../../', import.meta.url));
const load = <T>(path: string): Promise<T> => import(pathToFileURL(join(LOAM, path)).href);
const VITE = join(LOAM, 'packages/cli/node_modules/vite/bin/vite.js');
const SDK = join(LOAM, 'packages/sdk');

interface CliReport {
	ok: boolean;
	refusals: unknown[];
	warnings: Array<{ code: string }>;
	manifest?: unknown;
}

let port: AppCheckPortV1;
let loamAppCheck: (options: { dir: string }) => Promise<CliReport>;
let loamAppPack: (options: {
	dir: string;
	out: string;
}) => Promise<{ report: CliReport; files: string[] }>;
const directories: string[] = [];

beforeAll(async () => {
	const cli = await load<Pick<AppCheckPortV1, 'checkApp' | 'parseManifestToml'>>(
		'packages/cli/src/check.ts'
	);
	port = {
		checkApp: cli.checkApp,
		parseManifestToml: cli.parseManifestToml,
		surface: (commands) => validateCommandSurface(commands).findings,
	};
	({ appCheck: loamAppCheck } = await load<{ appCheck: typeof loamAppCheck }>(
		'packages/cli/src/app-check.ts'
	));
	({ appPack: loamAppPack } = await load<{ appPack: typeof loamAppPack }>(
		'packages/cli/src/app-pack.ts'
	));
});

afterAll(() => {
	for (const directory of directories.splice(0))
		rmSync(directory, { recursive: true, force: true });
});

const kernels: LoamKernel[] = [];
afterEach(async () => {
	await Promise.all(kernels.splice(0).map((k) => k.dispose()));
});

async function makeKernel() {
	const store = new MemoryAdapter();
	const kernel = await createKernel({
		store,
		storeKind: 'memory',
		journal: new MemoryJournalSink(),
		auth: new MockAuthAdapter(),
		environment: createFixedEnvironment(),
		host: 'test',
		clock: createSteppingClock(1_700_000_000_000),
		random: createSeededRandom('export-roundtrip'),
		identity: { mode: 'local' },
		appCheck: async () => port,
	});
	kernels.push(kernel);
	ok(
		await kernel.call('auth-sign-in', {
			method: 'credentials',
			email: 'ada@example.com',
			password: 'x',
		})
	);
	return { kernel, store };
}

function ok<T>(result: CommandResult<T>): T {
	expect(result.success, JSON.stringify(result.error)).toBe(true);
	return result.data as T;
}

/**
 * A checked draft published as version 1, as step 8's `app-publish` keeps one (5.1): the draft's files, the check
 * report's manifest and the bundles `app-check` linked.
 */
async function publish(
	kernel: LoamKernel,
	store: MemoryAdapter,
	create: { title: string; headless: boolean },
	files: Record<string, string>
): Promise<{ id: string; version: StoredAppVersionV1 }> {
	const id = ok(await kernel.call<{ artifact: AppArtifactV1 }>('app-create', create)).artifact.id;
	if (Object.keys(files).length > 0)
		ok(await kernel.call('app-draft-write', { artifact: id, expectedRevision: 1, files }));
	const report = ok(
		await kernel.call<{ report: AppCheckReportV1 }>('app-check', { artifact: id })
	).report;
	expect(report.refusals).toEqual([]);
	expect(report.ok).toBe(true);
	const row = (await store.get<StoredAppArtifactV1>(ARTIFACT_TABLE, id)) as StoredAppArtifactV1;
	const version: StoredAppVersionV1 = {
		id: artifactVersionRecordId(id, 1),
		workspace: row.workspace,
		artifact: id,
		version: 1,
		digest: 'sha256-x',
		manifest: report.manifest,
		files: { ...row.files },
		bundles: { ...row.bundles },
		changelog: 'First list.',
		publishedBy: row.owner,
		audience: 'self',
		approval: { state: 'none' },
		at: row.updatedAt,
	};
	await store.create(ARTIFACT_VERSION_TABLE, version as never);
	return { id, version };
}

/** The exported package on disk, with the SDK where its peer dependency resolves. */
function writePackage(files: Record<string, string>): string {
	const root = mkdtempSync(join(tmpdir(), 'loam-export-'));
	directories.push(root);
	const dir = join(root, 'app');
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), text);
	}
	mkdirSync(join(dir, 'node_modules/@lushly-dev'), { recursive: true });
	symlinkSync(SDK, join(dir, 'node_modules/@lushly-dev/loam-sdk'), 'junction');
	return dir;
}

/** `vite build` in `dir`, as the package's `build` script runs it. */
function viteBuild(dir: string): Promise<void> {
	return new Promise((done, failed) => {
		execFile(
			process.execPath,
			[VITE, 'build', '--logLevel', 'error'],
			{ cwd: dir },
			(error, _out, stderr) =>
				error ? failed(new Error(`vite build failed: ${stderr || error.message}`)) : done()
		);
	});
}

const until = async <T>(find: () => T | undefined): Promise<T> => {
	for (let tries = 0; tries < 400; tries++) {
		const found = find();
		if (found !== undefined) return found;
		await new Promise((done) => setTimeout(done, 5));
	}
	throw new Error('timed out');
};

/** A bundle run as a worker runs it: once, then started by the frame's message on its own scope. */
function started(code: string): (event: { data: unknown; ports: readonly MessagePort[] }) => void {
	type Start = (event: { data: unknown; ports: readonly MessagePort[] }) => void;
	let start: Start | undefined;
	const scope: Record<string, unknown> = {
		addEventListener: (_type: string, listener: Start) => {
			start = listener;
		},
		removeEventListener: () => {
			start = undefined;
		},
		console: {},
		setTimeout,
		clearTimeout,
		queueMicrotask,
		structuredClone,
	};
	runInNewContext(code, scope);
	expect(start).toBeTypeOf('function');
	return start as Start;
}

/**
 * What a handlers bundle does with `calls`: its ready message, each answer with the store requests it made, and its
 * console lines, through phase 1's 6.3 protocol on the call's port (D201).
 */
async function handlersBehaviour(
	code: string,
	calls: ReadonlyArray<readonly [string, unknown]>
): Promise<unknown> {
	const app = new MessageChannel();
	const fromWorker: Array<Record<string, unknown>> = [];
	app.port1.addEventListener('message', (event) => fromWorker.push(event.data));
	app.port1.start();
	started(code)({ data: { kind: 'loam.worker-handlers' }, ports: [app.port2] });
	const ready = await until(() =>
		fromWorker.find((message) => message.method === 'dev.loam/handlers-ready')
	);
	const kept = new Map<string, unknown>();
	const answers: unknown[] = [];
	for (const [index, [command, input]] of calls.entries()) {
		const id = index + 1;
		const requests: unknown[] = [];
		const channel = new MessageChannel();
		channel.port1.addEventListener('message', (event) => {
			const message = event.data as {
				id?: number;
				method?: string;
				params?: Record<string, unknown>;
			};
			if (message.id === undefined) return;
			const params = message.params ?? {};
			requests.push({ method: message.method, params });
			if (params.op === 'put') kept.set(params.key as string, params.value);
			channel.port1.postMessage({
				jsonrpc: '2.0',
				id: message.id,
				result: params.op === 'get' ? kept.get(params.key as string) : null,
			});
		});
		channel.port1.start();
		app.port1.postMessage(
			{
				jsonrpc: '2.0',
				id,
				method: 'dev.loam/handler-call',
				params: {
					callId: `call-${id}`,
					command,
					input,
					context: { traceId: `trace-${id}`, config: {}, grants: ['store'] },
				},
			},
			[channel.port2]
		);
		const answer = await until(() => fromWorker.find((message) => message.id === id));
		channel.port1.close();
		answers.push({ result: answer.result, requests });
	}
	app.port1.close();
	return { ready: ready.params, answers, logs: fromWorker.filter((message) => 'log' in message) };
}

/** What a view bundle sends the renderer once started: its batches on the tree port, until they stop. */
async function viewBehaviour(code: string): Promise<unknown[]> {
	const tree = new MessageChannel();
	const app = new MessageChannel();
	const batches: unknown[] = [];
	tree.port1.addEventListener('message', (event) => batches.push(event.data));
	tree.port1.start();
	app.port1.start();
	started(code)({
		data: { kind: 'loam.worker-view', context: { theme: 'light' } },
		ports: [tree.port2, app.port2],
	});
	await until(() => (batches.length > 0 ? true : undefined));
	await new Promise((done) => setTimeout(done, 50));
	tree.port1.close();
	app.port1.close();
	return batches;
}

const GROCERIES_VIEW = {
	'loam-app.toml': `${GROCERIES.files['loam-app.toml']}
[[ui.resources]]
uri = "ui://groceries/main"
path = "dist/view.js"
title = "Groceries"
`,
	'src/view.js': `import { client, connectWorkerView, h } from '@lushly-dev/loam-sdk/remote';

connectWorkerView((root) => {
	const list = h('ul', {});
	root.append(h('section', {}, h('h1', {}, 'Groceries'), list));
	void client.call('item-list', {});
});
`,
};

/** Pantry's files as `build-pantry`'s `app-draft-write` gives them (phase 7's job 1). */
const PANTRY = (() => {
	const call = MODEL_SCRIPTS['build-pantry']
		?.flatMap((turn) => ('tools' in turn ? turn.tools : []))
		.find((tool) => tool.name === 'app-draft-write');
	const files = (call?.input as { files?: Record<string, string> } | undefined)?.files;
	if (!files) throw new Error("build-pantry's script writes no draft");
	return { ...files };
})();

const CASES: Array<{
	label: string;
	create: { title: string; headless: boolean };
	files: Record<string, string>;
	calls: ReadonlyArray<readonly [string, unknown]>;
}> = [
	{
		label: 'Groceries, headless (the scenario app)',
		create: { title: 'Groceries', headless: true },
		files: { ...GROCERIES.files },
		calls: [
			['item-add', { name: 'milk' }],
			['item-add', { name: 'eggs' }],
			['item-list', {}],
			['item-gone', {}],
		],
	},
	{
		label: 'Pantry, as the build-pantry script writes it (describe-an-app)',
		create: { title: 'Pantry', headless: true },
		files: PANTRY,
		calls: [
			['item-add', { name: 'rice' }],
			['item-list', {}],
		],
	},
	{
		label: 'Groceries with a view',
		create: { title: 'Groceries', headless: false },
		files: { ...GROCERIES.files, ...GROCERIES_VIEW },
		calls: [
			['item-add', { name: 'tea' }],
			['item-list', {}],
		],
	},
	{
		label: "app-create's starter, with a view",
		create: { title: 'Shelf', headless: false },
		files: {},
		calls: [['nothing', {}]],
	},
];

describe('P7-A8: the export the repository workflow accepts, and its import', () => {
	for (const { label, create, files, calls } of CASES) {
		it(`P7-A8: ${label}: the export builds with vite build, passes loam app check, packs the version's manifest, and imports as an equal draft`, async () => {
			const { kernel, store } = await makeKernel();
			const { id, version } = await publish(kernel, store, create, files);
			const view = !create.headless;
			const exported = ok(
				await kernel.call<{ name: string; files: Record<string, string> }>('app-export', {
					artifact: id,
					version: 1,
				})
			);
			const dir = writePackage(exported.files);
			await viteBuild(dir);

			const checked = await loamAppCheck({ dir });
			expect(checked.refusals).toEqual([]);
			expect(checked.ok).toBe(true);
			expect(checked.warnings.map((warning) => warning.code)).not.toContain('ENTRY_NOT_BUILT');
			const out = join(dir, 'package');
			const packed = await loamAppPack({ dir, out });
			expect(packed.report.refusals).toEqual([]);
			expect(packed.files).toEqual(
				['app-manifest.json', 'dist/handlers.js', ...(view ? ['dist/view.js'] : [])].sort()
			);
			expect(JSON.parse(readFileSync(join(out, 'app-manifest.json'), 'utf8'))).toEqual(
				version.manifest
			);

			// D204: the shell's bundles and Vite's behave the same.
			const built = (name: string) => readFileSync(join(dir, 'dist', name), 'utf8');
			const shell = await handlersBehaviour(version.bundles.handlers as string, calls);
			expect(await handlersBehaviour(built('handlers.js'), calls)).toEqual(shell);
			if (view) {
				const shellTree = await viewBehaviour(version.bundles.view as string);
				expect(shellTree.length).toBeGreaterThan(0);
				expect(await viewBehaviour(built('view.js'))).toEqual(shellTree);
			}

			// The import, with the original gone, is the version's draft again.
			ok(await kernel.call('app-artifact-delete', { artifact: id }));
			const imported = ok(
				await kernel.call<{ artifact: AppArtifactMetadataV1; renamed?: unknown }>('app-import', {
					files: exported.files,
				})
			);
			expect(imported.renamed).toBeUndefined();
			const draft = ok(
				await kernel.call<{ files: Record<string, string> }>('app-draft-read', {
					artifact: imported.artifact.id,
				})
			);
			expect(draft.files).toEqual(version.files);
			const again = ok(
				await kernel.call<{ report: AppCheckReportV1 }>('app-check', {
					artifact: imported.artifact.id,
				})
			).report;
			expect(again.ok).toBe(true);
			expect(again.manifest).toEqual(version.manifest);
		}, 60_000);
	}
});
