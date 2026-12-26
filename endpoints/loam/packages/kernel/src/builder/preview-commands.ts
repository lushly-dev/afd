/**
 * @fileoverview Step 6's two commands (phase 7 specification, section 6, 3.3, 3.7 and 7.2): `app-preview`, which opens
 * a checked revision as the person's preview copy, and `app-draft-log-list`, its console. Their checks are here, in the
 * builder's chunk; the preview's runtime (`preview.ts`: the handler worker, the store namespace and the narrowed calls)
 * loads only when a preview opens. Also the copilot's two hooks for `app-preview`: whether an agent's call asks (3.7's
 * baseline), and the grants and commands its confirmation shows.
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import type {
	AnyZodCommandDefinition,
	JsonSchema,
	ZodCommandDefinition,
} from '@lushly-dev/afd-server/define';
import { type DataAdapter, runBatch } from '@lushly-dev/local-db';
import { regex as zRegex } from 'zod/mini';
import { appCallable } from '../apps/port-callable.js';
import type { AppsRuntime } from '../apps-runtime.js';
import type { LoamKernelErrorCode } from '../errors.js';
import type { ScopeV1 } from '../scope/records.js';
import {
	APP_CALLABLE_SHELL_COMMANDS_BASE,
	type KernelPorts,
	type WorkerViewBroker,
} from '../types.js';
import type { ArtifactKit } from './artifacts.js';
import type { PreviewFactsV1, PreviewHost, PreviewRuntime } from './preview.js';
import {
	ARTIFACT_BASELINE_TABLE,
	ARTIFACT_ID_PATTERN,
	type ArtifactBaselineV1,
	baselineId,
	type StoredAppArtifactV1,
} from './records.js';

/**
 * What of `late/`'s dependencies the preview reads, the kernel's own (its `execute` past the queue, never a registry):
 * read here, in the builder's chunk, when a preview first opens, so `late` holds none of it.
 */
export interface PreviewKernelDeps {
	runNow?(
		iface: 'palette',
		name: string,
		input: unknown,
		fields: Record<string | symbol, unknown>,
		options?: { copy: 'preview' }
	): Promise<CommandResult>;
	isMutation?(name: string): boolean;
	clock?: { now(): number } | undefined;
	boot?: unknown;
	appsLoader?(): Promise<unknown>;
	deployment?: unknown;
	ports?: KernelPorts | undefined;
	/** The server's kernel (9.5), which runs no preview. */
	gated?: boolean | undefined;
}

/** The preview's host from the kernel's dependencies, or undefined where none runs (a server, or no `runNow`). */
function seamsOf(
	kernel: PreviewKernelDeps | undefined
): Omit<PreviewHost, 'store' | 'workspace' | 'limits' | 'changed'> | undefined {
	const runNow = kernel?.runNow;
	if (!kernel || !runNow || kernel.gated) return undefined;
	let host: ReturnType<PreviewHost['host']> | undefined;
	return {
		clock: () => kernel.clock?.now() ?? Date.now(),
		// The deployment's sandbox origin and the host's ports, read once: stage B's loader when the shell boots by it.
		host: () => {
			host ??= (async () => {
				const loaded = (kernel.boot ? await kernel.appsLoader?.() : undefined) as
					| { deployment?: unknown; ports?: KernelPorts }
					| undefined;
				const deployment = (loaded?.deployment ?? kernel.deployment) as
					| { sandbox_origin?: string }
					| undefined;
				const ports = loaded?.ports ?? kernel.ports;
				// A second origin, as a deployed view app's (`apps/index.ts`): the shell's own frames nothing.
				const origin = (url: string | undefined): string | undefined => {
					try {
						return url ? new URL(url).origin : undefined;
					} catch {
						return undefined;
					}
				};
				const sandbox = origin(deployment?.sandbox_origin);
				return {
					...(ports ? { ports } : {}),
					sandboxOrigin:
						sandbox !== undefined && sandbox !== origin(ports?.baseUrl) ? sandbox : null,
				};
			})().catch(() => undefined);
			return host;
		},
		runNow: (name, input, fields) => runNow('palette', name, input, { ...fields }),
		runPreview: (name, input, fields) =>
			runNow('palette', name, input, { ...fields }, { copy: 'preview' }),
		isMutation: (name) => kernel.isMutation?.(name) === true,
		callable: (grants) => appCallable(grants, APP_CALLABLE_SHELL_COMMANDS_BASE),
	};
}

export interface PreviewCommandDeps {
	store: DataAdapter;
	workspace: string;
	kit: ArtifactKit;
	apps(): AppsRuntime;
	limits?: PreviewHost['limits'];
	kernel?: PreviewKernelDeps | undefined;
	/** The preview registry changed. */
	changed(): void;
	/** The artifacts' lock, which a draft's write and delete hold, so no write lands while a preview starts (3.7). */
	serial<T>(work: () => Promise<T>): Promise<T>;
	findArtifact(id: string): Promise<StoredAppArtifactV1 | undefined>;
	/** The artifact's row when the caller owns it, or the refusal (`APP_ARTIFACT_NOT_FOUND`, `APP_NOT_OWNER`). */
	owned(
		id: string | undefined,
		context: CommandContext
	): Promise<{ row: StoredAppArtifactV1; person: string } | { refusal: CommandResult<never> }>;
	/** The artifact whose installed copy holds `instance` (step 8), which a preview of that artifact runs beside (7.2). */
	installedOf?(instance: string): string | undefined;
}

const READ_EXPOSE = Object.freeze({ palette: true, agent: true, mcp: true, cli: true });
const PREVIEW_EXPOSE = Object.freeze({ palette: true, agent: true, mcp: false, cli: false });

export function createPreviewCommands(deps: PreviewCommandDeps) {
	const { kit } = deps;
	const { z } = kit;
	const fail = (
		code: LoamKernelErrorCode,
		message: string,
		suggestion: string,
		details?: Record<string, unknown>
	): CommandResult<never> =>
		kit.kernelFailure(code, message, suggestion, details ? { details } : {});

	let runtime:
		| Promise<{ runtime: PreviewRuntime; module: typeof import('./preview.js') }>
		| undefined;
	let loaded: PreviewRuntime | undefined;
	/** The preview runtime, built once, on the first preview: its chunk is never loaded before. */
	const previews = () => {
		runtime ??= import('./preview.js').then((module) => {
			const seams = seamsOf(deps.kernel);
			loaded = module.createPreviewRuntime({
				store: deps.store,
				workspace: deps.workspace,
				limits: deps.limits,
				clock: seams?.clock ?? (() => Date.now()),
				host: seams?.host ?? (async () => undefined),
				runNow:
					seams?.runNow ??
					(async () =>
						fail('APP_WORKER_UNAVAILABLE', 'This kernel runs no preview', 'Use the shell')),
				runPreview:
					seams?.runPreview ??
					(async () =>
						fail('APP_WORKER_UNAVAILABLE', 'This kernel runs no preview', 'Use the shell')),
				isMutation: seams?.isMutation ?? (() => true),
				callable: seams?.callable ?? (() => new Set()),
				changed: deps.changed,
			});
			return { runtime: loaded, module };
		});
		return runtime;
	};

	const idSchema = z.string().check(zRegex(ARTIFACT_ID_PATTERN));
	const ID_JSON: JsonSchema = { type: 'string', pattern: ARTIFACT_ID_PATTERN.source };

	const previewInput = z.strictObject({
		artifact: z.optional(idSchema),
		revision: z.number().check(z.int(), z.minimum(1)),
	});
	const logInput = z.strictObject({
		artifact: z.optional(idSchema),
		since: z.optional(z.string().check(z.maxLength(64))),
	});

	/**
	 * Section 6's order for `app-preview`: the artifact the caller owns; a stale `revision` before the check is read
	 * (`APP_REVISION_CONFLICT`); a revision with no passing check (`APP_CHECK_FAILED`); an id or domain a loaded app or
	 * another artifact's open preview holds (`APP_INSTANCE_CONFLICT`, 5.3: the artifact is the one refused).
	 */
	const validatePreview = async (
		input: { artifact?: string | undefined; revision: number },
		context: CommandContext
	): Promise<{ refusal: CommandResult<never> } | { row: StoredAppArtifactV1; person: string }> => {
		const owned = await deps.owned(input.artifact, context);
		if ('refusal' in owned) return owned;
		const { row } = owned;
		if (row.revision !== input.revision)
			return {
				refusal: fail(
					'APP_REVISION_CONFLICT',
					`Revision ${input.revision} is not the draft's: it is at revision ${row.revision}`,
					'Read it with app-draft-read, run app-check on the current revision, and name that revision',
					{ revision: input.revision, currentRevision: row.revision }
				),
			};
		if (row.draft !== 'checked' || row.check?.ok !== true || !row.bundles?.handlers)
			return {
				refusal: fail(
					'APP_CHECK_FAILED',
					`Revision ${row.revision} of '${row.instance}' has no passing check`,
					'Run app-check and fix its refusals, then preview the revision it passed'
				),
			};
		const apps = deps.apps();
		const domains = new Set([
			row.instance,
			...(((row.check.manifest as { plugin?: { domains?: unknown } } | undefined)?.plugin
				?.domains ?? []) as string[]),
		]);
		// A loaded app's, or another artifact's open preview's, whose registry could not hold both.
		const held =
			apps
				.summaries()
				.find(
					(app) =>
						(domains.has(app.instance) || domains.has(app.app)) &&
						deps.installedOf?.(app.instance) !== row.id
				)?.instance ?? loaded?.holder(row.id, domains);
		if (held !== undefined)
			return {
				refusal: fail(
					'APP_INSTANCE_CONFLICT',
					`The id '${row.instance}' is held by the loaded app or open preview '${held}'`,
					'Rename the artifact in the builder'
				),
			};
		return owned;
	};

	const appPreview = kit.define<typeof previewInput, { instance: string; note: string }>({
		name: 'app-preview',
		title: 'Preview an app draft',
		description:
			'Open a checked revision of a draft on the console as a worker app, in this session only and outside projects; a write ends it. Once published, the app can be tried in a project',
		category: 'builder',
		mutation: false,
		executionTime: 'fast',
		expose: PREVIEW_EXPOSE,
		input: previewInput,
		jsonSchema: {
			type: 'object',
			properties: {
				artifact: ID_JSON,
				revision: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
			},
			required: ['revision'],
			additionalProperties: false,
		} as JsonSchema,
		// Under the artifacts' lock: no write ends a revision between its check and its start (3.7).
		handler: (input, context) =>
			deps.serial(async () => {
				const checked = await validatePreview(input, context);
				if ('refusal' in checked) return checked.refusal;
				const { row, person } = checked;
				const call = context as CommandContext & { confirmation?: string };
				// A person's own run, or an agent's the person confirmed, confirms it (3.7): only then is the baseline set and
				// may the preview reach the person; an agent's run at `act` opens it unconfirmed and sets nothing.
				const confirmed = call.confirmation !== undefined || call.actor?.kind !== 'agent';
				const { runtime: open, module } = await previews();
				const started = await open.start({ row, person, confirmed });
				// The baseline is the last preview the person confirmed that ran: none for one whose start was refused.
				if (confirmed && started.success) {
					const facts = module.previewFactsOf(row) as PreviewFactsV1;
					const id = baselineId(deps.workspace, row.id, person);
					const baseline: ArtifactBaselineV1 = {
						id,
						workspace: deps.workspace,
						artifact: row.id,
						person,
						grants: facts.grants.map((grant) => grant.name),
						commands: facts.commands.map((command) => command.name),
						digest: facts.digest,
						at: kit.callNow(context),
					};
					// A preview whose baseline was not kept is ended, whether the store refused the write or threw.
					const written = await runBatch(deps.store, [
						{ op: 'remove', table: ARTIFACT_BASELINE_TABLE, id },
						{
							op: 'put',
							table: ARTIFACT_BASELINE_TABLE,
							id,
							data: baseline as unknown as Record<string, unknown>,
						},
					]).then(
						({ summary }) => summary.failed === 0,
						() => false
					);
					if (!written) {
						open.end(row.id);
						throw new Error(`The store could not record the baseline of '${row.id}'`);
					}
				}
				return started;
			}),
	});

	const appDraftLogList = kit.define<
		typeof logInput,
		{ entries: Array<{ at: string; level: string; text: string }> }
	>({
		name: 'app-draft-log-list',
		title: "List a preview's console",
		description:
			"The open preview's console lines and the renderer's refusals, the last 200, oldest first; content from the draft",
		category: 'builder',
		mutation: false,
		executionTime: 'instant',
		expose: READ_EXPOSE,
		input: logInput,
		jsonSchema: {
			type: 'object',
			properties: { artifact: ID_JSON, since: { type: 'string', maxLength: 64 } },
			additionalProperties: false,
		} as JsonSchema,
		async handler(input, context) {
			const owned = await deps.owned(input.artifact, context);
			if ('refusal' in owned) return owned.refusal;
			// No preview has run: nothing was kept, and the runtime's chunk need not load to say so.
			if (!loaded) return kit.success({ entries: [] });
			return kit.success({ entries: loaded.log(owned.row.id, input.since) });
		},
	});

	/** The facts of `app-preview`'s target, when the caller owns a checked revision of it. */
	const factsOf = async (
		input: unknown,
		context: CommandContext
	): Promise<{ row: StoredAppArtifactV1; person: string; facts: PreviewFactsV1 } | undefined> => {
		const parsed = previewInput.safeParse(input);
		if (!parsed.success) return undefined;
		const checked = await validatePreview(parsed.data, context);
		if ('refusal' in checked) return undefined;
		const { module } = await previews();
		const facts = module.previewFactsOf(checked.row);
		return facts && { ...checked, facts };
	};

	return {
		commands: [appPreview, appDraftLogList] as unknown as ZodCommandDefinition[],
		/** Section 6's refusals before any question is asked of the person (the copilot's preflight). */
		async preflight(
			name: string,
			input: unknown,
			context: CommandContext
		): Promise<CommandResult<never> | undefined> {
			if (name === 'app-preview') {
				const parsed = previewInput.safeParse(input);
				if (!parsed.success) return undefined;
				const checked = await validatePreview(parsed.data, context);
				return 'refusal' in checked ? checked.refusal : undefined;
			}
			if (name === 'app-draft-log-list') {
				const parsed = logInput.safeParse(input);
				if (!parsed.success) return undefined;
				const owned = await deps.owned(parsed.data.artifact, context);
				return 'refusal' in owned ? owned.refusal : undefined;
			}
			return undefined;
		},
		/**
		 * Whether an agent's `app-preview` asks (3.7, section 6): its grants or commands differ from the person's confirmed
		 * baseline for the artifact, or, in a tainted session, its code does under a grant beyond `store`, `clock` and
		 * `random`. The ceiling's id, or undefined.
		 */
		async ceilingOf(
			name: string,
			input: unknown,
			context: CommandContext,
			tainted: boolean
		): Promise<string | undefined> {
			if (name !== 'app-preview') return undefined;
			const found = await factsOf(input, context);
			if (!found) return undefined;
			const { module } = await previews();
			const baseline = await deps.store.get<ArtifactBaselineV1>(
				ARTIFACT_BASELINE_TABLE,
				baselineId(deps.workspace, found.row.id, found.person)
			);
			const asks = module.previewAsks(found.facts, baseline ?? undefined, tainted);
			return asks === undefined ? undefined : `app-preview:${asks}`;
		},
		/** What `app-preview`'s confirmation shows (section 6): the grants with their reasons, and the commands. */
		async confirmationFacts(
			name: string,
			input: unknown,
			context: CommandContext
		): Promise<Pick<PreviewFactsV1, 'grants' | 'commands'> | undefined> {
			if (name !== 'app-preview') return undefined;
			const found = await factsOf(input, context);
			return found && { grants: found.facts.grants, commands: found.facts.commands };
		},
		/** A write, a restore or a delete ends the running preview (3.7, 7.2). */
		endPreview(artifact: string): void {
			loaded?.end(artifact);
		},
		/** A change of person ends every preview (7.2: this person's session only). */
		endPreviews(): void {
			loaded?.endAll();
		},
		/** Whether an open preview runs as `instance`. */
		holds: (instance: string): boolean => loaded?.holds(instance) === true,
		/** A preview's own command's result is the draft's code's output: content from `artifact:<id>` (3.7). */
		taintOf(name: string): string[] {
			const artifact = loaded?.artifactOf(name);
			return artifact === undefined ? [] : [`artifact:${artifact}`];
		},
		/** The open previews' commands, for the registry `copy: 'preview'` reaches. */
		definitions(): AnyZodCommandDefinition[] {
			return loaded?.definitions() ?? [];
		},
		/** An open preview's command by name, or undefined. */
		definitionOf(name: string): AnyZodCommandDefinition | undefined {
			return loaded?.definitionOf(name);
		},
		/** The stage's view of a preview (7.2), or why not. */
		previewView(artifact: string, scope: ScopeV1): WorkerViewBroker | CommandResult<never> {
			if (!loaded)
				return fail(
					'APP_NOT_READY',
					'No preview of this artifact is open',
					'Open it with app-preview'
				);
			return loaded.view(artifact, scope);
		},
	};
}

export type PreviewCommands = ReturnType<typeof createPreviewCommands>;
