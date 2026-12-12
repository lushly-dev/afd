/**
 * @fileoverview `@lushly-dev/loam-testing`: the test kit an app's own tests use (phase 1 specification,
 * 5.2). It boots a headless kernel with only the app, over the ports the kernel's own tests use, so a
 * view's handlers run in process. `gradeAffordance` grades whether a model picks the app's commands (phase 7's 13.3).
 *
 * Importing this module watches the global element registry, which is why a test imports it before
 * the app: a module's top level must not touch the DOM or the global registry (5.1).
 */

import type { JournalEntry, MemoryJournalSink } from '@lushly-dev/afd-core';
import {
	type AppDetail,
	type AppPort,
	type LoamKernel,
	LoamKernelError,
} from '@lushly-dev/loam-kernel';
import {
	createFixturePorts,
	createSeededRandom,
	createSteppingClock,
	createTestKernel,
	type ReplayKernelResult,
	replayKernel,
} from '@lushly-dev/loam-kernel/testing';
import type { AppDefinitionV1, ManifestV5 } from '@lushly-dev/loam-sdk';
import type { WorkerHandlersV1 } from '@lushly-dev/loam-sdk/remote';
import { type RegistryScope, watchGlobalRegistry } from './global-registry.js';

export {
	type AffordanceModelV1,
	type GradeAffordanceOptions,
	type GradeAffordanceResult,
	gradeAffordance,
} from './affordance.js';

const SANDBOX_ORIGIN = 'https://sandbox.loam.test';

/** The names defined in the global registry since the kit last looked. */
const definedGlobally: string[] = [];

watchGlobalRegistry(globalThis as RegistryScope, definedGlobally);

/** Fails, once, for what was defined globally since the last look. */
function refuseGlobalDefinitions(): void {
	const names = definedGlobally.splice(0);
	if (names.length === 0) return;
	throw new LoamKernelError({
		code: 'APP_GLOBAL_ELEMENT',
		message: `Importing the app defined ${names.map((name) => `\`${name}\``).join(', ')} in the global registry`,
		suggestion:
			"Top-level code must not touch the DOM or the global registry: define the app's elements in `activate`, in `context.registry`",
	});
}

/** A definition, or how to import one, so the kit watches that import alone. */
export type AppDefinitionSource =
	| AppDefinitionV1
	| (() => Promise<AppDefinitionV1 | { default: AppDefinitionV1 }>);

/** A worker app's handlers, or how to import them, for `[view] runtime = "worker"` apps. */
export type WorkerHandlersSource =
	| WorkerHandlersV1
	| (() => Promise<WorkerHandlersV1 | { default: WorkerHandlersV1 }>);

interface AppTestKernelBaseOptions {
	/** A packed or scaffolded manifest: `readAppManifest` from `@lushly-dev/loam-cli` reads one. */
	manifest: ManifestV5;
	/** Keep only these of the manifest's grants, to test the app without the others. */
	grants?: readonly string[];
	/** The deployment entry's `config`. */
	config?: Record<string, unknown>;
	/**
	 * Run in a project: the kit creates it, with this slug, and makes it active, so `port` and every call
	 * without a scope run there (phase 2 specification, 11.3). Both are journaled, so `replay` holds them.
	 */
	scope?: { project?: string };
	/**
	 * How agents' calls meet autonomy (phase 5 specification, 6.1): `act`, the default, lets them run, as the person's own
	 * workspace row (`autonomy-set`, journaled, so `replay` holds it), so a test shows what the app's commands do; `ask`
	 * keeps D156's default, under which an agent's change waits for a confirmation. A destructive command asks either way.
	 */
	agents?: 'act' | 'ask';
}

export type AppTestKernelOptions =
	| (AppTestKernelBaseOptions & { definition: AppDefinitionSource; workerHandlers?: never })
	| (AppTestKernelBaseOptions & { workerHandlers: WorkerHandlersSource; definition?: never });

export interface AppTestKernel {
	kernel: LoamKernel;
	port: AppPort;
	journal: MemoryJournalSink;
	/** Replay everything journaled so far on a fresh kernel; it throws on any difference. */
	replay(): Promise<ReplayKernelResult>;
}

async function definitionOf(source: AppDefinitionSource): Promise<AppDefinitionV1> {
	if (typeof source !== 'function') return source;
	const imported = await source();
	return 'default' in imported ? imported.default : imported;
}

async function workerHandlersOf(source: WorkerHandlersSource): Promise<WorkerHandlersV1> {
	if (typeof source !== 'function') return source;
	const imported = await source();
	return 'default' in imported &&
		typeof (imported as { default?: unknown }).default === 'object' &&
		(imported as { default?: unknown }).default !== null
		? (imported as { default: WorkerHandlersV1 }).default
		: (imported as WorkerHandlersV1);
}

/**
 * Boot a headless kernel with only the app. Scenarios run through `kernel.call` and `kernel.agent.call`,
 * and the layout through the view-state commands, as a person's and an agent's calls do.
 *
 * @throws LoamKernelError `APP_GLOBAL_ELEMENT` when importing the definition defined a global element;
 *   the manifest's own refusal when the kernel refuses the app
 */
export async function createAppTestKernel(options: AppTestKernelOptions): Promise<AppTestKernel> {
	// Kernel interface 2 holds a `ManifestV5` as the reader returns it (phase 2 specification, 8.1).
	const manifest =
		options.grants === undefined
			? options.manifest
			: {
					...options.manifest,
					grants: options.manifest.grants?.filter((grant) => options.grants?.includes(grant.name)),
				};
	const { kind, id } = manifest.plugin;
	const isWorker = kind === 'view' && manifest.view?.runtime === 'worker';
	if (kind === 'mounted') {
		refuseGlobalDefinitions();
		throw new LoamKernelError({
			code: 'MOUNT_TRANSPORT_UNAVAILABLE',
			message: 'The test kit runs native and view apps, and a mounted app has no handler here',
			suggestion: 'Test a mounted manifest with `loam app check`',
		});
	}
	let definition: AppDefinitionV1 | undefined;
	let workerHandlers: WorkerHandlersV1 | undefined;
	if (isWorker) {
		if (options.workerHandlers === undefined) {
			refuseGlobalDefinitions();
			throw new LoamKernelError({
				code: 'APP_WORKER_UNAVAILABLE',
				message: 'A worker app needs `workerHandlers` in `createAppTestKernel`',
				suggestion:
					'Pass `workerHandlers` (the object passed to `serveWorkerHandlers`) instead of `definition`.',
			});
		}
		workerHandlers = await workerHandlersOf(options.workerHandlers);
	} else {
		if (options.definition === undefined) {
			refuseGlobalDefinitions();
			throw new LoamKernelError({
				code: 'VALIDATION_ERROR',
				message: 'A native or frame-view app needs `definition` in `createAppTestKernel`',
				suggestion: 'Pass `definition` (from `defineApp(...)`) instead of `workerHandlers`.',
			});
		}
		definition = await definitionOf(options.definition);
	}
	refuseGlobalDefinitions();
	const directory = `apps/${id}/`;
	const deployment = {
		deployment_version: 2 as const,
		generation: 'test',
		workspace: { id: 'personal', name: 'Personal' },
		sandbox_origin: kind === 'view' ? SANDBOX_ORIGIN : null,
		apps: [
			{
				instance: id,
				app: id,
				package: directory,
				...(options.config !== undefined ? { config: options.config } : {}),
			},
		],
	};
	const stubContent = isWorker ? '' : '<!doctype html>';
	const files: Record<string, string> = Object.fromEntries(
		[
			manifest.view?.handlers,
			...(manifest.ui?.resources ?? []).map((resource) => resource.path),
		].flatMap((path) => (path === undefined ? [] : [[path, stubContent]]))
	);
	const ports = () =>
		createFixturePorts({
			[directory]: {
				manifest,
				...(definition !== undefined ? { definition } : {}),
				...(workerHandlers !== undefined ? { workerHandlers } : {}),
				files,
			},
		});

	const { kernel, journal } = await createTestKernel({
		deployment,
		ports: ports(),
		clock: createSteppingClock(),
		random: createSeededRandom(id),
	});
	// The kit's workspace is `local`, whose one person is an owner, so the row is always theirs to write.
	if (options.agents !== 'ask')
		await kernel.call('autonomy-set', { level: 'workspace', mode: 'act' });
	if (options.scope?.project !== undefined) {
		const slug = options.scope.project;
		const created = await kernel.call<{ id: string }>('project-create', { name: slug, slug });
		const set = created.data
			? await kernel.call('scope-set', { project: created.data.id })
			: created;
		if (!set.success) {
			await kernel.dispose();
			throw new LoamKernelError({
				code: 'VALIDATION_ERROR',
				message: `The kit could not open the project '${slug}': ${set.error?.message ?? ''}`,
				suggestion: 'Give `scope.project` a project slug, such as atlas',
			});
		}
	}
	let port: AppPort;
	try {
		port = kernel.appPort(id);
	} catch {
		// Only a refused app has no port. The journal is thrown away with this kernel.
		const { data } = await kernel.call<AppDetail>('app-get', { instance: id });
		await kernel.dispose();
		throw new LoamKernelError({
			code: (data?.error?.code ?? 'APP_NOT_READY') as 'APP_NOT_READY',
			message: data?.error?.message ?? `The kernel refused the app '${id}'`,
			suggestion: data?.error?.suggestion ?? 'Run `loam app check`',
			...(data?.error?.details !== undefined ? { details: data.error.details } : {}),
		});
	}
	return {
		kernel,
		port,
		journal,
		async replay() {
			const entries: JournalEntry[] = await journal.read();
			return replayKernel(entries, { deployment, ports: ports() });
		},
	};
}
