/**
 * The project a call acts on decides its autonomy (phase 5 specification, 6.1): a shell command that names a project, or
 * a record in one, meets that project's rule beside the rule of the scope it was called in, and the strictest applies.
 * The card names the project it acts on. The same for Loam's own agent and for one outside.
 */
import { type CommandResult, success } from '@lushly-dev/afd-core';
import { createInProcessLauncher } from '@lushly-dev/loam-copilot';
import { createTestProvider, type ModelScriptV1 } from '@lushly-dev/loam-copilot/test-provider';
import type { DocumentRecordV1, NotificationV1 } from '@lushly-dev/loam-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { actsElsewhere } from '../settings/confirmation-parts.js';
import {
	createScopedWorkspace,
	documentsDeployment,
	documentsPorts,
	replayKernel,
	type ScopedWorkspace,
} from '../testing.js';
import { createEnforcement, type EnforcementDeps } from './enforce.js';
import { createCopilotHost } from './host.js';
import type { CopilotTurnV1 } from './types.js';

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const dispose of disposers.splice(0)) await dispose();
});

const data = <T>(result: CommandResult<unknown>): T => {
	expect(result.success, JSON.stringify(result.error)).toBe(true);
	return result.data as T;
};

const WORKSPACE = { workspace: 'personal' };
const OUTSIDE = 'loam-inbound-sketcher';

async function open() {
	const scripts: Record<string, ModelScriptV1> = {};
	const provider = createTestProvider({ scripts });
	const host = createCopilotHost({
		launcher: createInProcessLauncher(),
		transport: { send: (_provider, body, signal) => provider.send(body, signal) },
	});
	const w = await createScopedWorkspace({
		deployment: documentsDeployment(),
		ports: documentsPorts(),
		copilot: {
			providers: [{ id: 'test', kind: 'test', model: 'scripted' }],
			runner: host,
			takeRunId: (session) => host.takeRunId(session),
		},
	});
	disposers.push(async () => {
		host.reset();
		await w.kernel.dispose();
	});
	return { ...w, scripts };
}
type Workspace = Awaited<ReturnType<typeof open>>;
type Slug = keyof ScopedWorkspace['projects'];

const rule = async (w: Workspace, project: Slug | null, mode: string, extra: object = {}) =>
	data(
		await w.kernel.call('autonomy-set', {
			...(project === null
				? { level: 'workspace' }
				: { level: 'project', project: w.projects[project].id }),
			mode,
			...extra,
		})
	);

const doc = async (w: Workspace, title: string, scope: object = WORKSPACE) =>
	data<DocumentRecordV1>(
		await w.kernel.call('document-create', { type: 'probe', title }, { scope } as never)
	).id;

/** An agent outside Loam. */
const outside = (w: Workspace, name: string, input: unknown, at: Slug | null = null) =>
	w.kernel.agent.call(name, input, {
		agent: OUTSIDE,
		scope: at === null ? 'workspace' : w.scopes[at],
	});

const questions = async (w: Workspace) =>
	data<{ notifications: NotificationV1[] }>(
		await w.kernel.call('notification-list', { kind: 'confirmation', body: true })
	).notifications;

const outcome = (result: CommandResult<unknown>) => (result.success ? 'ran' : result.error?.code);

/**
 * Every agent's shell command that names a project or a record in one, but those in `NOT_ASKED`, with an input that acts
 * on Atlas. What it needs is made as the person, before any rule is set.
 */
const ACTS_ON_ATLAS: Record<string, (w: Workspace) => Promise<Record<string, unknown>>> = {
	'document-create': async () => ({ type: 'probe', title: 'New', project: 'atlas' }),
	'document-import': async (w) => {
		const out = data<{ envelope?: unknown }>(
			await w.kernel.call('document-export', { document: await doc(w, 'Out') })
		);
		return { type: 'probe', envelope: out.envelope ?? out, project: 'atlas' };
	},
	'document-move': async (w) => ({ document: await doc(w, 'In'), project: 'atlas' }),
	'document-move, out of it': async (w) => ({
		document: await doc(w, 'Leaves', w.scopes.atlas),
		project: null,
	}),
	'document-trash': async (w) => ({ document: await doc(w, 'Old', w.scopes.atlas) }),
	'document-restore': async (w) => {
		const document = await doc(w, 'Back', w.scopes.atlas);
		data(await w.kernel.call('document-trash', { document }));
		return { document };
	},
	'document-link-add': async (w) => ({
		from: await doc(w, 'From'),
		to: await doc(w, 'To', w.scopes.atlas),
	}),
	'document-link-remove': async (w) => ({
		link: data<{ id: string }>(
			await w.kernel.call('document-link-add', {
				from: await doc(w, 'From'),
				to: await doc(w, 'To', w.scopes.atlas),
			})
		).id,
	}),
	'document-get': async (w) => ({ document: await doc(w, 'Read', w.scopes.atlas) }),
	'document-list': async () => ({ project: 'atlas' }),
	'document-list, of every project': async () => ({ project: 'all' }),
	'document-link-list': async (w) => ({ document: await doc(w, 'Linked', w.scopes.atlas) }),
	'document-link-list, of a document linked to it': async (w) => {
		const from = await doc(w, 'From');
		const to = await doc(w, 'To', w.scopes.atlas);
		data(await w.kernel.call('document-link-add', { from, to }));
		return { document: from, direction: 'out' };
	},
	'project-get': async () => ({ project: 'atlas' }),
	'project-get, by id': async (w) => ({ project: w.projects.atlas.id }),
	'project-summary-get': async () => ({ project: 'atlas' }),
	'project-review-get': async () => ({ project: 'atlas' }),
	'project-work-list': async () => ({}),
	'project-update': async () => ({ project: 'atlas', name: 'Renamed' }),
	'project-archive': async () => ({ project: 'atlas' }),
	'project-restore': async () => ({ project: 'atlas' }),
	'notification-read': async (w) => ({ notification: await notice(w) }),
	'notification-archive': async (w) => ({ notification: await notice(w) }),
	'notification-read, all': async () => ({ all: true }),
	'notification-archive, all': async () => ({ all: true }),
	'shell-open': async (w) => ({
		target: { kind: 'project', project: w.projects.atlas.id, scope: WORKSPACE },
	}),
	'shell-open, a document': async (w) => ({
		target: {
			kind: 'document',
			document: await doc(w, 'Shown', w.scopes.atlas),
			scope: WORKSPACE,
		},
	}),
};
const notice = async (w: Workspace) =>
	data<{ notification: NotificationV1 }>(
		await w.kernel.call('notification-push', { title: 'Filed' }, { scope: w.scopes.atlas })
	).notification.id;

/** Where the card of a call made in the workspace says it acts, when that is more than Atlas. */
const PLACES: Record<string, string> = {
	'document-list, of every project': 'Atlas, Beacon and the workspace',
	'project-work-list': 'Atlas, Beacon and the workspace',
	'notification-read, all': 'Atlas, Beacon and the workspace',
	'notification-archive, all': 'Atlas, Beacon and the workspace',
	'document-move': 'Atlas and the workspace',
	'document-move, out of it': 'Atlas and the workspace',
	'document-link-add': 'Atlas and the workspace',
	'document-link-remove': 'Atlas and the workspace',
	'document-link-list, of a document linked to it': 'Atlas and the workspace',
};

const commandOf = (label: string) => label.split(',')[0] as string;

/** Agents act in the workspace, and ask first in Atlas. */
async function stricterAtlas(label: string) {
	const w = await open();
	const input = await (ACTS_ON_ATLAS[label] as (w: Workspace) => Promise<Record<string, unknown>>)(
		w
	);
	await rule(w, null, 'act');
	await rule(w, 'atlas', 'ask');
	// An archived project takes no rule, so it is archived after.
	if (label === 'project-restore')
		data(await w.kernel.call('project-archive', { project: 'atlas' }));
	return { w, input };
}

describe('a call made in the workspace that acts on a stricter project', () => {
	for (const label of Object.keys(ACTS_ON_ATLAS)) {
		it(`asks first, as one made in the project does: ${label}`, async () => {
			const { w, input } = await stricterAtlas(label);
			expect(outcome(await outside(w, commandOf(label), input))).toBe('CONFIRMATION_PENDING');
			const [asked, ...more] = await questions(w);
			expect(more).toEqual([]);
			expect(asked?.confirmation?.asked?.chain[0]).toEqual({
				id: `project/${w.projects.atlas.id}/*/*`,
				mode: 'ask',
				as: 'mode',
			});
			expect(asked?.confirmation?.header).toBe(
				`Requested by ${OUTSIDE} for you, in ${PLACES[label] ?? 'Atlas'}`
			);
		});
	}

	it('asks when Loam’s own agent makes it', async () => {
		for (const label of ['document-create', 'document-move', 'project-update', 'document-get']) {
			const { w, input } = await stricterAtlas(label);
			w.scripts.one = [{ tools: [{ name: commandOf(label), input }] }, { text: 'Asked.' }];
			const { session } = data<{ session: { id: string } }>(
				await w.kernel.call('copilot-session-start', {})
			);
			const { turn } = data<{ turn: CopilotTurnV1 }>(
				await w.kernel.call('copilot-message-send', { session: session.id, text: 'script:one' })
			);
			expect(
				turn.calls.map((call) => [call.command, call.mode, call.outcome]),
				label
			).toEqual([[commandOf(label), 'ask', 'pending']]);
			expect((await questions(w))[0]?.confirmation?.header).toBe(
				`Copilot, for you, in ${PLACES[label] ?? 'Atlas'}`
			);
		}
	});

	it('runs once the person confirms it', async () => {
		const { w, input } = await stricterAtlas('document-create');
		await outside(w, 'document-create', input);
		const [asked] = await questions(w);
		data(await w.kernel.call('notification-act', { notification: asked?.id, answer: 'confirm' }));
		const made = data<{ documents: DocumentRecordV1[] }>(
			await w.kernel.call('document-list', { project: 'atlas' })
		).documents;
		expect(made.map((each) => each.title)).toEqual(['New']);
	});
});

async function replaysTheSame(w: Workspace) {
	const { report } = await replayKernel(await w.journal.read(), {
		deployment: documentsDeployment(),
		ports: documentsPorts(),
	});
	expect(report.entries.filter(({ status }) => status !== 'same')).toEqual([]);
}

it('replays a question about a project the call was not made in the same, as the agent reads it', async () => {
	const { w, input } = await stricterAtlas('document-move, out of it');
	expect(outcome(await outside(w, 'document-move', input))).toBe('CONFIRMATION_PENDING');
	const listed = data<{ notifications: NotificationV1[] }>(
		await outside(w, 'notification-list', { kind: 'confirmation', body: true })
	).notifications;
	expect(listed[0]?.confirmation?.header).toMatch(/in Atlas and the workspace$/);
	await replaysTheSame(w);
});

describe('a call made in a looser project that acts on the workspace', () => {
	const ON_WORKSPACE: Record<string, (w: Workspace) => Promise<Record<string, unknown>>> = {
		'notification-read': async (w) => ({ notification: await workspaceNotice(w) }),
		'notification-archive': async (w) => ({ notification: await workspaceNotice(w) }),
		'document-get': async (w) => ({ document: await doc(w, 'Shared') }),
		'document-create': async () => ({ type: 'probe', title: 'New', project: null }),
		'project-create': async () => ({ name: 'Dune' }),
		'automation-delete': async () => ({ automation: 'aut_aaaaaaaaaaaaaaaa' }),
		'shell-open': async () => ({
			target: { kind: 'section', section: 'documents', scope: WORKSPACE },
		}),
	};
	const workspaceNotice = async (w: Workspace) =>
		data<{ notification: NotificationV1 }>(
			await w.kernel.call('notification-push', { title: 'Filed' }, { scope: WORKSPACE })
		).notification.id;

	for (const name of Object.keys(ON_WORKSPACE)) {
		it(`meets the workspace’s rule, and its card says so: ${name}`, async () => {
			const w = await open();
			const input = await ON_WORKSPACE[name]?.(w);
			await rule(w, null, 'ask', { ceiling: 'act' });
			await rule(w, 'beacon', 'act');
			expect(outcome(await outside(w, name, input, 'beacon'))).toBe('CONFIRMATION_PENDING');
			expect((await questions(w))[0]?.confirmation?.header).toBe(
				`Requested by ${OUTSIDE} for you, in the workspace`
			);
		});
	}
});

describe('where a link opens', () => {
	const target = async (w: Workspace, link: object, at: Slug | null) => {
		await rule(w, null, 'ask', { ceiling: 'act' });
		await rule(w, 'atlas', 'act');
		return outcome(await outside(w, 'shell-open', { target: link }, at));
	};

	it('is the project itself, however its link names it', async () => {
		for (const scope of ['workspace', 'atlas'] as const) {
			const w = await open();
			const link = {
				kind: 'project',
				project: w.projects.atlas.id,
				scope: scope === 'atlas' ? w.scopes.atlas : WORKSPACE,
			};
			expect(await target(w, link, 'atlas'), scope).not.toBe('CONFIRMATION_PENDING');
		}
	});

	it('is a document’s own scope, whatever its link says', async () => {
		const w = await open();
		const document = await doc(w, 'Here', w.scopes.atlas);
		await rule(w, 'atlas', 'ask');
		const link = { kind: 'document', document, scope: w.scopes.beacon };
		await outside(w, 'shell-open', { target: link });
		expect((await questions(w))[0]?.confirmation?.header).toBe(
			`Requested by ${OUTSIDE} for you, in Atlas`
		);
	});
});

describe('a record that moves while its question waits', () => {
	async function moved() {
		const w = await open();
		const document = await doc(w, 'Moves', w.scopes.beacon);
		await rule(w, null, 'ask');
		await outside(w, 'document-trash', { document });
		const [asked] = await questions(w);
		expect(asked?.confirmation?.header).toMatch(/in Beacon$/);
		data(await w.kernel.call('document-move', { document, project: 'atlas' }));
		return { w, document, asked };
	}

	it('is not acted on by the answer to the old card', async () => {
		const { w, document, asked } = await moved();
		const act = await w.kernel.call('notification-act', {
			notification: asked?.id,
			answer: 'confirm',
		});
		expect(data(act)).toEqual({ state: 'declined', reason: 'access' });
		const { status } = data<DocumentRecordV1>(await w.kernel.call('document-get', { document }));
		expect(status).not.toBe('trashed');
		await replaysTheSame(w);
	});

	it('is asked about again, by a card that names where it is', async () => {
		const { w, document } = await moved();
		expect(outcome(await outside(w, 'document-trash', { document }))).toBe('CONFIRMATION_PENDING');
		expect((await questions(w)).map((each) => each.confirmation?.header)).toContain(
			`Requested by ${OUTSIDE} for you, in Atlas`
		);
	});
});

describe('the strictest of the rules a call meets', () => {
	it('only suggests where the project it acts on says so', async () => {
		const w = await open();
		await rule(w, null, 'act');
		await rule(w, 'atlas', 'suggest');
		const create = { type: 'probe', title: 'New', project: 'atlas' };
		expect(outcome(await outside(w, 'document-create', create))).toBe('AUTONOMY_SUGGEST_ONLY');
	});

	it('takes nothing from a looser project it is called in, nor from a looser one it acts on', async () => {
		const w = await open();
		await rule(w, null, 'ask', { ceiling: 'act' });
		await rule(w, 'beacon', 'act');
		const create = (project: string | null) => ({ type: 'probe', title: 'New', project });
		// Called in Beacon, which lets agents act: on Atlas, on the workspace, and on Beacon itself.
		expect(outcome(await outside(w, 'document-create', create('atlas'), 'beacon'))).toBe(
			'CONFIRMATION_PENDING'
		);
		expect(outcome(await outside(w, 'document-create', create(null), 'beacon'))).toBe(
			'CONFIRMATION_PENDING'
		);
		expect(outcome(await outside(w, 'document-create', create('beacon'), 'beacon'))).toBe('ran');
		// Called in the workspace, which asks, on Beacon.
		expect(outcome(await outside(w, 'document-create', create('beacon')))).toBe(
			'CONFIRMATION_PENDING'
		);
	});

	it('counts both ends of a move, and names both', async () => {
		for (const strict of ['atlas', 'beacon'] as const) {
			const w = await open();
			const document = await doc(w, 'Moves', w.scopes.atlas);
			await rule(w, null, 'act');
			await rule(w, strict, 'ask');
			const moved = await outside(w, 'document-move', { document, project: 'beacon' });
			expect(outcome(moved), strict).toBe('CONFIRMATION_PENDING');
			expect((await questions(w))[0]?.confirmation?.header).toBe(
				`Requested by ${OUTSIDE} for you, in Atlas and Beacon`
			);
		}
	});

	it('shows the start and end of both names, however long', async () => {
		const w = await open();
		const long = (end: string) =>
			`${'Payroll and personnel records of the northern offices '.repeat(2).slice(0, 70)} ${end}`;
		const [from, to] = await Promise.all(
			['one', 'two'].map(
				async (end) =>
					data<{ id: string }>(
						await w.kernel.call('project-create', { name: long(end), slug: end })
					).id
			)
		);
		const document = await doc(w, 'Moves', { workspace: 'personal', project: from });
		await rule(w, null, 'ask');
		await outside(w, 'document-move', { document, project: to });
		const header = (await questions(w))[0]?.confirmation?.header ?? '';
		expect(header.length).toBeLessThanOrEqual(200);
		expect(header).toMatch(/, in Payroll [^…]+…[^…]+ one and Payroll [^…]+…[^…]+ two$/);
	});

	it('counts the projects past two', async () => {
		const w = await open();
		data(await w.kernel.call('project-create', { name: 'Dune' }));
		await rule(w, null, 'act');
		await rule(w, 'atlas', 'ask');
		await outside(w, 'document-list', { project: 'all' });
		expect((await questions(w))[0]?.confirmation?.header).toBe(
			`Requested by ${OUTSIDE} for you, in 3 projects and the workspace`
		);
	});

	it('still acts where every rule it meets says act', async () => {
		const w = await open();
		const document = await doc(w, 'Moves', w.scopes.atlas);
		await rule(w, null, 'act');
		await rule(w, 'beacon', 'ask');
		const create = { type: 'probe', title: 'New', project: 'atlas' };
		expect(outcome(await outside(w, 'document-create', create))).toBe('ran');
		expect(outcome(await outside(w, 'document-create', { type: 'probe', title: 'New' }))).toBe(
			'ran'
		);
		expect(outcome(await outside(w, 'document-move', { document, project: null }))).toBe('ran');
		expect(await questions(w)).toEqual([]);
	});

	it('names the project it acts on when it is called in another', async () => {
		const w = await open();
		const create = { type: 'probe', title: 'New', project: 'atlas' };
		await outside(w, 'document-create', create, 'beacon');
		expect((await questions(w))[0]?.confirmation?.header).toBe(
			`Requested by ${OUTSIDE} for you, in Atlas`
		);
	});
});

describe('what no question comes before', () => {
	it('refuses a missing project and one the person may not enter alike', async () => {
		const w = await open();
		await rule(w, null, 'ask');
		for (const [name, more] of [
			['document-list', {}],
			['project-get', {}],
			['document-create', { type: 'probe', title: 'New' }],
		] as const) {
			const missing = await outside(w, name, { ...more, project: 'nowhere' });
			expect(missing.error?.code, name).toBe('PROJECT_NOT_FOUND');
			const closed = await outside(w, name, { ...more, project: 'citadel' });
			expect(closed.error, name).toEqual(missing.error);
		}
		expect(await questions(w)).toEqual([]);
	});
});

describe('a call whose project cannot be worked out', () => {
	const gateWith = (shellTargets: EnforcementDeps['shellTargets'], instance?: string) =>
		createEnforcement({
			store: {} as never,
			workspace: 'personal',
			health: { bump: async () => undefined } as never,
			resolve: async () => ({ mode: 'act', chain: [{ id: 'default', mode: 'act', as: 'mode' }] }),
			isMutation: () => true,
			isMounted: () => false,
			heldBy: () => undefined,
			preflight: () => undefined,
			shellTargets,
			journaled: () => true,
			declares: () => false,
			exempt: () => false,
			handOff: async () => undefined,
			instanceOf: () => instance,
			taintOf: async () => [],
			labelsOf: () => undefined,
			holdsHttp: () => false,
			personOf: () => 'local',
			now: () => 0,
			decided: () => undefined,
			nestedRaised: () => undefined,
			enterable: () => true,
			letGo: () => {},
			projectNotFound: () => ({ success: false }),
			kernelFailure: (code, message, suggestion) => ({
				success: false,
				error: { code, message, suggestion },
			}),
		} as EnforcementDeps).gate;
	const decided = async (gate: ReturnType<typeof gateWith>) => {
		const context: Record<string | symbol, unknown> = { interface: 'agent' };
		await gate('document-create', {}, context as never, async () => success({}));
		return context[Symbol.for('dev.loam/enforced')] as {
			ask: boolean;
			asked: { chain: unknown[] };
		};
	};

	it('asks first, and says why', async () => {
		for (const unknown of [
			async () => undefined,
			async () => {
				throw new Error('The store is gone');
			},
		]) {
			const { ask, asked } = await decided(gateWith(unknown));
			expect(ask).toBe(true);
			expect(asked.chain.at(-1)).toEqual({ id: 'target', mode: 'ask', as: 'ceiling' });
		}
	});

	it('is a shell command’s alone: an app’s command runs in its call’s scope', async () => {
		expect((await decided(gateWith(async () => undefined, 'probe'))).ask).toBe(false);
		expect((await decided(gateWith(async () => []))).ask).toBe(false);
	});
});

/** The words an input names a project, or a record that may be in one, by. */
const NAMES_ONE =
	/^(?:projects?|scopes?|documents?|from|to|links?|target|runs?|tasks?|notifications?|automations?|sessions?|confirmations?|artifact)$/;

/** Each command that names one and meets no project's rule for it, and why. */
const NOT_ASKED: Record<string, string> = {
	// The person's own view or session (`PERSON_SESSION`), and the channels to them, none asked for whatever it names.
	'scope-set': 'a person-session command',
	'section-open': 'a person-session command',
	'document-open': 'the person’s view',
	'editor-dirty-set': 'the person’s view',
	'toast-show': 'a channel to the person',
	'notification-push': 'a channel to the person',
	// How an agent learns its mode, and reads or withdraws its own question.
	'autonomy-get': 'an agent may always read its mode',
	'autonomy-list': 'an agent may always read its mode',
	'confirmation-get': 'the caller’s own question',
	'confirmation-withdraw': 'the caller’s own question',
	'notification-list': 'the caller’s own notices',
	// Reads the journal leaves out, which no question could be replayed for: never asked, in the project either.
	'pack-get': 'an unjournaled read',
	'pack-list': 'an unjournaled read',
	'run-get': 'an unjournaled read',
	'run-list': 'an unjournaled read',
	'task-get': 'an unjournaled read',
	// `late/tasks.test.ts` holds that this meets the rule of its task's project.
	'task-cancel': 'held there',
	// `documents/connected-documents.test.ts` holds that this meets its project's rule: no app here could be asked.
	'document-sync': 'held there',
	// A person's or an owner's: refused for every agent.
	'autonomy-set': 'a person’s command',
	'confirmation-group-act': 'a person’s command',
	'copilot-delegate': 'a person’s command',
	'copilot-message-send': 'a person’s command',
	'copilot-session-start': 'a person’s command',
	'copilot-turn-stop': 'a person’s command',
	'menu-run': 'a person’s command',
	'notification-act': 'a person’s command',
	'run-share': 'a person’s command',
	'run-stop': 'a person’s command',
	'session-revoke': 'a person’s command',
	// A document outside the call's scope is refused before any rule is read, so the call's scope is its project.
	'document-rename': 'SCOPE_MISMATCH elsewhere',
	'document-update': 'SCOPE_MISMATCH elsewhere',
	'document-export': 'SCOPE_MISMATCH elsewhere',
	'document-content-get': 'SCOPE_MISMATCH elsewhere',
	'document-content-set': 'SCOPE_MISMATCH elsewhere',
	'menu-list': 'SCOPE_MISMATCH elsewhere',
	// Held above, as a call that acts on the workspace.
	'automation-delete': 'held above',
	'keybinding-list': 'its target is a key’s, not a record',
};

it('knows every shell command whose input has a field that names a project or a record', async () => {
	const w = await open();
	type Shape = { properties?: object; oneOf?: Shape[]; anyOf?: Shape[] };
	const names = (shape?: Shape): string[] => [
		...Object.keys(shape?.properties ?? {}),
		...[...(shape?.oneOf ?? []), ...(shape?.anyOf ?? [])].flatMap(names),
	];
	const naming = w
		.inboundCommands()
		.shell.filter((command) =>
			names(command.jsonSchema as Shape).some((name) => NAMES_ONE.test(name))
		)
		.map((command) => command.name)
		// A builder's draft is its person's, in no project (phase 7's section 3), so none of its commands is listed.
		.filter((name) => !name.startsWith('app-'))
		.sort();
	const known = [...new Set(Object.keys(ACTS_ON_ATLAS).map(commandOf)), ...Object.keys(NOT_ASKED)]
		// Held above, though it names none: it reads them all.
		.filter((name) => name !== 'project-work-list');
	expect(naming).toEqual(known.sort());
});

it('leaves what is never asked as it was', async () => {
	const w = await open();
	await rule(w, null, 'act');
	await rule(w, 'atlas', 'ask');
	for (const [name, input] of [
		['autonomy-get', { command: 'document-create', project: w.projects.atlas.id }],
		['autonomy-list', { project: w.projects.atlas.id }],
		['scope-set', { project: 'atlas' }],
		['toast-show', { message: 'Hello' }],
		['notification-push', { title: 'Hello' }],
		['run-list', { project: 'atlas' }],
		['pack-list', { project: 'atlas' }],
	] as const)
		for (const at of [null, 'atlas'] as const)
			expect(outcome(await outside(w, name, input, at)), `${name} in ${at}`).toBe('ran');
	expect(await questions(w)).toEqual([]);
});

it('reads the projects of a confirmed call again live, and follows the entry in a replay', async () => {
	const confirmation = {
		command: 'document-trash',
		asked: { mode: 'ask', reason: 'policy', sources: [], chain: [], targets: ['prj_a', null] },
	} as const;
	const differs = (now: Array<string | null> | undefined, replaying = false) =>
		actsElsewhere(
			{ targetsOf: async () => now, replaying: () => replaying },
			structuredClone(confirmation) as never,
			{},
			{}
		);
	expect(await differs([null, 'prj_a'])).toBe(false);
	expect(await differs(['prj_a'])).toBe(true);
	expect(await differs(['prj_a', 'prj_b'])).toBe(true);
	expect(await differs(undefined)).toBe(true);
	expect(await differs(['prj_b'], true)).toBe(false);
});
