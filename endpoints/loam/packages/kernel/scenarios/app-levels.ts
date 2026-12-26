/**
 * @fileoverview The app `kernel/src/builder/app-levels.test.ts` and `app-scopes.test.ts` make in the builder (D266): the
 * starter's manifest with a document type, an event and commands that call, keep and read, so a test sees where it runs
 * and what it reaches.
 */

import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { type CommandResult, MemoryJournalSink } from '@lushly-dev/afd-core';
import { MemoryAdapter } from '@lushly-dev/local-db';
import type { AppCheckReportV1 } from '../src/builder/records.js';
import { createKernel } from '../src/kernel.js';
import { scopedPorts } from '../src/scope/fixtures.js';
import { createFixedEnvironment, type replayKernel } from '../src/testing.js';
import type { KernelPorts, LoamKernel } from '../src/types.js';
import { builderOptions, type SeededKernel } from './seeds.js';
import { teamDeployment } from './team-harness.js';

export const LEVELS = '[app]\nscope_levels = ["workspace", "project"]\n';

/** What each test app declares after the starter's own manifest: a document type, an event and what it keeps. */
const body = (id: string) => `
[[grants]]
name = "store"
reason = "Keeps a note."

[[grants]]
name = "documents"
reason = "Reads its own lists."

[[grants]]
name = "events"
reason = "Says when a note is kept."

[[ui.documents]]
id = "${id}-list"
title = "List"
editor = { kit = "text" }

[[ui.automations.triggers]]
event = "kept"
title = "A note is kept"
schema = { type = "object", properties = { text = { type = "string" } }, additionalProperties = false }

[[commands]]
name = "${id}-call"
title = "Call a command"
description = "Call one command by name and return what it answered."
effects = ["inspect"]
input_schema = { type = "object", properties = { name = { type = "string" }, input = { type = "object" }, wide = { type = "boolean" } }, required = ["name"], additionalProperties = false }

[[commands]]
name = "${id}-keep"
title = "Keep a note"
description = "Keep a note."
effects = ["store-write"]
input_schema = { type = "object", properties = { text = { type = "string" } }, required = ["text"], additionalProperties = false }

[[commands]]
name = "${id}-kept"
title = "Read the note"
description = "Read the note, and where this ran."
effects = ["inspect"]
input_schema = { type = "object", properties = {}, additionalProperties = false }

[[commands]]
name = "${id}-memory"
title = "Read its memory"
description = "Read what its worker holds in memory, and the call's id."
effects = ["inspect"]
input_schema = { type = "object", properties = {}, additionalProperties = false }
`;

export const HANDLERS = (
	publishes: boolean
) => `import { serveWorkerHandlers } from '@lushly-dev/loam-sdk/remote';

let held = null;

serveWorkerHandlers({
	async call(input, ctx) {
		const options = input.wide ? { level: 'workspace' } : undefined;
		return { success: true, data: { answer: await ctx.client.call(input.name, input.input ?? {}, options) } };
	},
	async keep(input, ctx) {
		held = input.text;
		console.log(input.text);
		await ctx.store.put('note', input.text);
		${publishes ? "await ctx.events.publish('kept', { text: input.text });" : ''}
		return { success: true, data: {} };
	},
	async kept(_input, ctx) {
		return { success: true, data: { note: (await ctx.store.get('note')) ?? null, scope: ctx.scope } };
	},
	async memory(_input, ctx) {
		return { success: true, data: { held, id: ctx.traceId } };
	},
});
`;

export const must = <T>(result: CommandResult<T>): T => {
	if (!result.success) throw new Error(JSON.stringify(result.error));
	return result.data as T;
};

export async function check(kernel: LoamKernel, artifact: string): Promise<AppCheckReportV1> {
	return must(await kernel.call<{ report: AppCheckReportV1 }>('app-check', { artifact })).report;
}

export const codes = (report: AppCheckReportV1) => ({
	refused: report.refusals.map((each) => `${each.code} ${each.key}`),
	warned: report.warnings.map((each) => each.code).filter((code) => code.startsWith('APP_LEVELS')),
});

/** Create `title` and give it {@link body}, over the starter's manifest as `edit` leaves it: its id and revision. */
export async function make(
	kernel: LoamKernel,
	title: string,
	edit: (manifest: string) => string = (manifest) => manifest,
	publishes = false,
	headless = true
): Promise<{ artifact: string; instance: string; revision: number; manifest: string }> {
	const created = must(
		await kernel.call<{
			artifact: { id: string; instance: string; files: Record<string, string> };
		}>('app-create', { title, headless })
	).artifact;
	const manifest = `${edit(created.files['loam-app.toml'] as string)}${body(created.instance)}`;
	const { revision } = must(
		await kernel.call<{ revision: number }>('app-draft-write', {
			artifact: created.id,
			expectedRevision: 1,
			files: { 'loam-app.toml': manifest, 'src/handlers.js': HANDLERS(publishes) },
		})
	);
	const report = await check(kernel, created.id);
	if (!report.ok) throw new Error(JSON.stringify(report.refusals));
	return { artifact: created.id, instance: created.instance, revision, manifest };
}

/** Publish as the stage does: with what the draft's check, which it shows, says of the levels. */
export async function publish(kernel: LoamKernel, artifact: string, revision: number) {
	const { check: shown } = must(
		await kernel.call<{ artifact: { check?: AppCheckReportV1 } }>('app-artifact-get', { artifact })
	).artifact;
	return must(
		await kernel.call('app-publish', {
			artifact,
			revision,
			changelog: 'A version.',
			levelsChanged: shown?.warnings.some((each) => each.code === 'APP_LEVELS_CHANGED') === true,
		})
	);
}

/** Another revision of `artifact`, checked: its report and revision. */
export async function rewrite(
	kernel: LoamKernel,
	artifact: string,
	expectedRevision: number,
	files: Record<string, string>
) {
	const { revision } = must(
		await kernel.call<{ revision: number }>('app-draft-write', {
			artifact,
			expectedRevision,
			files,
		})
	);
	return { revision, report: await check(kernel, artifact) };
}

/** Make a project and go there: its id. */
export async function enter(kernel: LoamKernel, name: string): Promise<string> {
	const project = must(await kernel.call<{ id: string }>('project-create', { name }));
	must(await kernel.call('scope-set', { project: project.id }));
	return project.id;
}
export const leave = async (kernel: LoamKernel) =>
	must(await kernel.call('scope-set', { project: null }));

export const kept = async (kernel: LoamKernel, instance: string, options?: { copy: 'preview' }) =>
	must(
		await kernel.call<{ note: string | null; scope: { project?: string } }>(
			`${instance}-kept`,
			{},
			options
		)
	);
export const levelsOf = async (kernel: LoamKernel, instance: string) =>
	must(
		await kernel.call<{ apps: Array<{ instance: string; scopeLevels: string[] }> }>('app-list', {})
	).apps.find((app) => app.instance === instance)?.scopeLevels;
export const answerOf = (result: CommandResult): CommandResult =>
	(result.data as { answer: CommandResult }).answer;
/** What the worker that answers holds in memory, and the id its call was given. */
export const memory = async (kernel: LoamKernel, instance: string) =>
	must(await kernel.call<{ held: string | null; id: string }>(`${instance}-memory`, {}));

type OpenHandlerWorker = NonNullable<KernelPorts['openHandlerWorker']>;

/**
 * A kernel of its own from an empty store, whose whole journal a replay can start from, and the replay's options.
 * `watch` may stand between it and the handler workers it opens. The test disposes it.
 */
export async function freshKernel(
	watch: (open: OpenHandlerWorker) => OpenHandlerWorker = (open) => open
) {
	const built = await builderOptions();
	const options = {
		deployment: teamDeployment(),
		ports: { ...scopedPorts(), openHandlerWorker: watch(built.openHandlerWorker) },
		appCheck: built.appCheck,
	} as Parameters<typeof replayKernel>[1];
	const journal = new MemoryJournalSink();
	const kernel: LoamKernel = await createKernel({
		store: new MemoryAdapter(),
		storeKind: 'memory',
		journal,
		auth: new MockAuthAdapter(),
		environment: createFixedEnvironment(),
		host: 'test',
		...options,
	} as Parameters<typeof createKernel>[0]);
	return { kernel, journal, options };
}

/** Another window on `seeded`'s store, as the same person: its kernel, and how many handler workers it has open. */
export async function windowOn(
	seeded: SeededKernel
): Promise<{ kernel: LoamKernel; open(): number }> {
	const ports = seeded.ports as KernelPorts & { openHandlerWorker: OpenHandlerWorker };
	let open = 0;
	const kernel: LoamKernel = await createKernel({
		store: seeded.store,
		storeKind: 'memory',
		journal: new MemoryJournalSink(),
		auth: seeded.auth,
		environment: createFixedEnvironment(),
		host: 'test',
		deployment: seeded.deployment,
		appCheck: (await builderOptions()).appCheck,
		ports: {
			...ports,
			openHandlerWorker: async (instance, source, options) => {
				const frame = await ports.openHandlerWorker(instance, source, options);
				open++;
				let closed = false;
				return {
					ready: frame.ready,
					onRequest: (handler) => frame.onRequest(handler),
					call: (request, signal, onRequest) => frame.call(request, signal, onRequest),
					close() {
						if (!closed) open--;
						closed = true;
						frame.close();
					},
				};
			},
		},
	} as Parameters<typeof createKernel>[0]);
	return { kernel, open: () => open };
}
