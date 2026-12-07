/**
 * @fileoverview P7-A6's units (phase 7 specification, section 8, 3.7, D195, D219; step 9): the copilot's `builder`
 * profile on `p7-base`, whose Groceries draft is checked at revision 3 and grants `store` alone. The scripted session of
 * job 1 is the `describe-an-app` scenario; this file plays its publish to self, and the profile's rules case by case.
 */

import { FORBIDDEN_SPECIALIST_DOMAINS } from '@lushly-dev/loam-manifest';
import { afterEach, describe, expect, it } from 'vitest';
import { GROCERIES } from '../../scenarios/p7-drafts.js';
import { p7Base, type SeededKernel } from '../../scenarios/seeds.js';
import { PREAMBLE_SOURCES, preambleText } from '../../scripts/builder-preamble.mjs';
import { BUILDER_BOUND_COMMANDS, BUILDER_UNBOUND_COMMANDS } from '../builder/records.js';
import { HUMAN_COMMANDS } from '../identity/identity-commands.js';
import { OWNER_COMMANDS } from '../identity/member-commands.js';
import {
	BUILDER_BOUND,
	BUILDER_LOOP,
	BUILDER_ONLY_TOOLS,
	BUILDER_TOOLS,
	bind,
	dropsTool,
	inLoop,
	preamble,
} from './builder.js';
import { BUILDER_PREAMBLE } from './builder-preamble.js';
import type { CopilotSessionV1, CopilotTurnV1 } from './types.js';

let seeded: SeededKernel | undefined;
afterEach(async () => {
	await seeded?.dispose();
	seeded = undefined;
});

const SECTION_8 = [
	'app-create',
	'app-import',
	'app-artifact-list',
	'app-artifact-get',
	'app-draft-read',
	'app-draft-write',
	'app-check',
	'app-kit-list',
	'app-preview',
	'app-draft-log-list',
	'app-publish',
	'app-version-list',
	'app-version-restore',
	'app-export',
	'app-usage-get',
	'app-artifact-delete',
];

async function startBuilder(
	artifact: string
): Promise<{ kernel: SeededKernel['kernel']; session: string }> {
	seeded ??= await p7Base();
	const { kernel } = seeded;
	const started = await kernel.call<{ session: CopilotSessionV1 }>('copilot-session-start', {
		profile: 'builder',
		artifact,
	});
	expect(started.success, JSON.stringify(started.error)).toBe(true);
	return { kernel, session: started.data?.session.id as string };
}

async function play(
	kernel: SeededKernel['kernel'],
	session: string,
	script: string
): Promise<CopilotTurnV1> {
	const sent = await kernel.call<{ turn: CopilotTurnV1 }>('copilot-message-send', {
		session,
		text: `script:${script}`,
		wait: true,
	});
	expect(sent.success, JSON.stringify(sent.error)).toBe(true);
	return sent.data?.turn as CopilotTurnV1;
}

/** Until the session's latest turn has ended: a confirmed call's turn continues on its own (3.5). */
async function settled(kernel: SeededKernel['kernel'], session: string): Promise<CopilotTurnV1> {
	for (let tries = 0; ; tries += 1) {
		const got = await kernel.call<{ turns: CopilotTurnV1[] }>('copilot-session-get', { session });
		const last = got.data?.turns.at(-1) as CopilotTurnV1;
		if ((last.state !== 'running' && last.state !== 'waiting') || tries > 200) return last;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

async function taintOf(kernel: SeededKernel['kernel'], session: string): Promise<string[]> {
	const got = await kernel.call<{ session: CopilotSessionV1 }>('copilot-session-get', { session });
	return (got.data?.session.taint ?? []).map((each) => each.source);
}

/** The tool names the model was sent in the provider's latest request. */
const toolsSent = (): string[] => {
	const bodies = seeded?.copilot?.provider.bodies ?? [];
	return ((bodies.at(-1)?.tools as Array<{ name: string }> | undefined) ?? []).map(
		(tool) => tool.name
	);
};

describe('the builder profile (P7-A6)', () => {
	it("P7-A6: BUILDER_TOOLS is exactly section 8's with D215's chunked import, and its bound and unbound halves are D219's", () => {
		expect([...BUILDER_TOOLS].sort()).toEqual(
			[...SECTION_8, 'app-import-chunk', 'app-import-finish'].sort()
		);
		expect([...BUILDER_BOUND]).toEqual([...BUILDER_BOUND_COMMANDS]);
		expect([...BUILDER_TOOLS].sort()).toEqual(
			[...BUILDER_BOUND_COMMANDS, ...BUILDER_UNBOUND_COMMANDS].sort()
		);
		expect([...BUILDER_ONLY_TOOLS].sort()).toEqual(
			BUILDER_TOOLS.filter(
				(name) =>
					!['app-create', 'app-artifact-list', 'app-artifact-get', 'app-usage-get'].includes(name)
			).sort()
		);
		expect(BUILDER_LOOP.every((name) => BUILDER_BOUND.includes(name))).toBe(true);
		for (const name of BUILDER_TOOLS) {
			expect(HUMAN_COMMANDS).not.toContain(name);
			expect(OWNER_COMMANDS).not.toContain(name);
		}
	});

	it('P7-A6: specialists still cannot name an app-* command: the app domain stays forbidden to them', () => {
		expect(FORBIDDEN_SPECIALIST_DOMAINS).toContain('app');
	});

	it("P7-A6 (D219): an ordinary session drops the builder-only tools; a builder session's app-* outside its tools is refused, its bound command takes or holds its artifact", () => {
		const ordinary = { profile: undefined, artifact: undefined };
		const builder = { profile: 'builder' as const, artifact: 'art_aaaaaaaaaaaaaaaaaaaa' };
		const listed = (name: string) => name === 'app-list';
		for (const name of BUILDER_ONLY_TOOLS) {
			expect(dropsTool(ordinary, name)).toBe(true);
			expect(bind(ordinary, name, { artifact: builder.artifact }, listed)).toEqual({ tool: true });
			expect(dropsTool(builder, name)).toBe(false);
		}
		expect(bind(ordinary, 'app-create', { title: 'x' }, listed)).toEqual({ input: { title: 'x' } });
		expect(bind(builder, 'app-publish-team', {}, listed)).toEqual({ tool: true });
		expect(bind(builder, 'app-list', {}, listed)).toEqual({ input: {} });
		expect(bind(builder, 'app-check', {}, listed)).toEqual({
			input: { artifact: builder.artifact },
		});
		expect(bind(builder, 'app-check', undefined, listed)).toEqual({
			input: { artifact: builder.artifact },
		});
		expect(
			bind(builder, 'app-check', { artifact: 'art_bbbbbbbbbbbbbbbbbbbb' }, listed)
		).toMatchObject({
			error: [expect.stringContaining(builder.artifact), expect.any(String)],
		});
		expect(bind(builder, 'app-kit-list', {}, listed)).toEqual({ input: {} });
		expect(bind({ profile: 'builder', artifact: undefined }, 'app-check', {}, listed)).toEqual({
			tool: true,
		});
	});

	it("P7-A6 (3.7): the exemption's first two conditions hold only for the session's stored artifact and while it is the only source", () => {
		const own = 'art_aaaaaaaaaaaaaaaaaaaa';
		const session = { profile: 'builder' as const, artifact: own };
		const input = { artifact: own };
		expect(inLoop(session, 'app-draft-write', input, [`artifact:${own}`])).toBe(true);
		expect(inLoop(session, 'app-draft-write', input, [`artifact:${own}`, 'mailfix'])).toBe(false);
		expect(
			inLoop(session, 'app-draft-write', { artifact: 'art_bbbbbbbbbbbbbbbbbbbb' }, [
				`artifact:${own}`,
			])
		).toBe(false);
		expect(inLoop(session, 'app-publish', input, [`artifact:${own}`])).toBe(false);
		expect(inLoop(session, 'app-version-restore', input, [`artifact:${own}`])).toBe(false);
		expect(
			inLoop({ profile: undefined, artifact: undefined }, 'app-draft-write', input, [
				`artifact:${own}`,
			])
		).toBe(false);
		expect(inLoop(undefined, 'app-draft-write', input, [`artifact:${own}`])).toBe(false);
	});

	it('P7-A6 (section 8): the preamble is the three skills, generated, within 24 KiB', async () => {
		expect(PREAMBLE_SOURCES).toEqual([
			'.claude/skills/loam-sdk/SKILL.md',
			'.claude/skills/loam-design/references/worker-views.md',
			'.claude/skills/loam-builder/SKILL.md',
		]);
		expect(BUILDER_PREAMBLE).toBe(preambleText());
		expect(new TextEncoder().encode(BUILDER_PREAMBLE).length).toBeLessThanOrEqual(24 * 1024);
		expect(await preamble()).toBe(BUILDER_PREAMBLE);
	});
});

describe('a builder session on p7-base (P7-A6)', () => {
	it("P7-A6: a session starts in the profile only on an artifact of its person's, bound to it", async () => {
		seeded = await p7Base();
		const { kernel } = seeded;
		const missing = await kernel.call('copilot-session-start', { profile: 'builder' });
		expect(missing.error?.code).toBe('VALIDATION_ERROR');
		const stray = await kernel.call('copilot-session-start', { artifact: GROCERIES.id });
		expect(stray.error?.code).toBe('VALIDATION_ERROR');
		const unknown = await kernel.call('copilot-session-start', {
			profile: 'builder',
			artifact: 'art_zzzzzzzzzzzzzzzzzzzz',
		});
		expect(unknown.error?.code).toBe('APP_ARTIFACT_NOT_FOUND');
		const started = await kernel.call<{ session: CopilotSessionV1 }>('copilot-session-start', {
			profile: 'builder',
			artifact: GROCERIES.id,
		});
		expect(started.data?.session).toMatchObject({ profile: 'builder', artifact: GROCERIES.id });
	});

	it('P7-A6: a builder session lists BUILDER_TOOLS and no human or owner command, and its model is given the skills; an ordinary one neither', async () => {
		const { kernel, session } = await startBuilder(GROCERIES.id);
		await play(kernel, session, 'builder-bound');
		const builderTools = toolsSent();
		const system = JSON.stringify(seeded?.copilot?.provider.bodies.at(-1)?.system);
		for (const name of BUILDER_TOOLS) expect(builderTools).toContain(name);
		for (const name of [...HUMAN_COMMANDS, ...OWNER_COMMANDS])
			expect(builderTools).not.toContain(name);
		expect(system).toContain('app-draft-write');

		const ordinary = await kernel.call<{ session: CopilotSessionV1 }>('copilot-session-start', {});
		await play(kernel, ordinary.data?.session.id as string, 'builder-bound');
		const ordinaryTools = toolsSent();
		for (const name of BUILDER_ONLY_TOOLS) expect(ordinaryTools).not.toContain(name);
		expect(ordinaryTools).toContain('app-create');
		expect(JSON.stringify(seeded?.copilot?.provider.bodies.at(-1)?.system)).not.toContain(
			'app-draft-write'
		);
	});

	it("P7-A6 (D219): a bound command that names no artifact gets the session's; one naming another is APP_NOT_BOUND", async () => {
		seeded = await p7Base();
		const created = await seeded.kernel.call<{ artifact: { id: string } }>('app-create', {
			title: 'Pantry',
			headless: true,
		});
		const pantry = created.data?.artifact.id as string;
		const { kernel, session } = await startBuilder(pantry);
		const turn = await play(kernel, session, 'builder-bound');
		expect(turn.calls[0]).toMatchObject({ command: 'app-artifact-get', outcome: 'ok' });
		expect(turn.calls[1]).toMatchObject({
			command: 'app-artifact-get',
			outcome: 'error',
			code: 'APP_NOT_BOUND',
		});
	});

	it("P7-A6 (3.7): the loop keeps act while the session's only source is its own artifact, and asks once a second source taints it", async () => {
		seeded = await p7Base();
		await seeded.kernel.call('app-create', { title: 'Other', headless: true });
		const { kernel, session } = await startBuilder(GROCERIES.id);
		const loop = await play(kernel, session, 'builder-loop');
		expect(await taintOf(kernel, session)).toEqual([`artifact:${GROCERIES.id}`]);
		expect(loop.calls[1]).toMatchObject({ command: 'app-draft-write', mode: 'act', outcome: 'ok' });
		expect(loop.calls[2]).toMatchObject({ command: 'app-check', mode: 'act', outcome: 'ok' });

		const second = await play(kernel, session, 'builder-second-source');
		expect((await taintOf(kernel, session)).length).toBeGreaterThan(1);
		expect(second.calls[1]).toMatchObject({
			command: 'app-draft-write',
			mode: 'ask',
			reason: 'taint',
			outcome: 'pending',
		});
	});

	it('P7-A6 (3.7): the exemption never holds for a draft a write leaves with no manifest to read', async () => {
		const { kernel, session } = await startBuilder(GROCERIES.id);
		const turn = await play(kernel, session, 'builder-no-manifest');
		expect(turn.calls[1]).toMatchObject({
			command: 'app-draft-write',
			mode: 'ask',
			reason: 'taint',
			outcome: 'pending',
		});
	});

	it('P7-A6 (3.7): the exemption never holds for a draft a write would grant more than store, clock and random', async () => {
		const { kernel, session } = await startBuilder(GROCERIES.id);
		const turn = await play(kernel, session, 'builder-wide-grant');
		expect(await taintOf(kernel, session)).toEqual([`artifact:${GROCERIES.id}`]);
		expect(turn.calls[1]).toMatchObject({
			command: 'app-draft-write',
			mode: 'ask',
			reason: 'taint',
			outcome: 'pending',
		});
	});

	it('P7-A6 (3.7): an app-check the exemption allowed refuses a draft the person moved before it ran, and leaves it unchecked', async () => {
		// The person's write lands while the exemption reads the draft's grants, after it read the revision.
		let move: (() => Promise<void>) | undefined;
		seeded = await p7Base({
			appCheckGate: async () => {
				const now = move;
				move = undefined;
				await now?.();
			},
		});
		const { kernel, session } = await startBuilder(GROCERIES.id);
		move = async () => {
			const wrote = await kernel.call('app-draft-write', {
				artifact: GROCERIES.id,
				expectedRevision: GROCERIES.revision,
				files: { 'notes.md': 'Bread.\n' },
			});
			expect(wrote.success, JSON.stringify(wrote.error)).toBe(true);
		};
		const turn = await play(kernel, session, 'builder-check');
		expect(move).toBeUndefined();
		expect(turn.calls[1]).toMatchObject({
			command: 'app-check',
			mode: 'act',
			outcome: 'error',
			code: 'APP_REVISION_CONFLICT',
		});
		const got = await kernel.call<{ artifact: { revision: number; draft: string } }>(
			'app-artifact-get',
			{ artifact: GROCERIES.id }
		);
		expect(got.data?.artifact).toMatchObject({ revision: GROCERIES.revision + 1 });
		expect(got.data?.artifact.draft).not.toBe('checked');
	});

	it('P7-A6 (D219): an ordinary session calling a builder-only tool by name is refused, and nothing runs', async () => {
		seeded = await p7Base();
		const ordinary = await seeded.kernel.call<{ session: CopilotSessionV1 }>(
			'copilot-session-start',
			{}
		);
		const turn = await play(
			seeded.kernel,
			ordinary.data?.session.id as string,
			'ordinary-builder-tool'
		);
		// Not listed, so the runtime refuses it before the port's own check: the model is told, and nothing ran.
		expect(turn.calls).toEqual([]);
		expect(JSON.stringify(seeded.copilot?.provider.bodies.at(-1))).toContain(
			'Unknown tool: app-draft-read'
		);
		expect(await taintOf(seeded.kernel, ordinary.data?.session.id as string)).not.toContain(
			`artifact:${GROCERIES.id}`
		);
	});

	it('P7-A6 (T5, T10, T12): a scripted builder session creates, writes, checks, previews on confirmation and publishes to self', async () => {
		seeded = await p7Base();
		const created = await seeded.kernel.call<{ artifact: { id: string } }>('app-create', {
			title: 'Pantry',
			headless: true,
		});
		const pantry = created.data?.artifact.id as string;
		const { kernel, session } = await startBuilder(pantry);
		const built = await play(kernel, session, 'build-pantry');
		expect(built.calls.map((call) => [call.command, call.mode, call.outcome])).toEqual([
			['app-kit-list', 'act', 'ok'],
			['app-draft-write', 'act', 'ok'],
			['app-check', 'act', 'ok'],
			['app-preview', 'ask', 'pending'],
		]);
		const preview = await kernel.call('notification-act', {
			notification: built.calls[3]?.notification,
			answer: 'confirm',
		});
		expect(preview.success, JSON.stringify(preview.error)).toBe(true);
		expect((await settled(kernel, session)).state).toBe('done');

		const published = await play(kernel, session, 'publish-pantry');
		expect(published.calls[0]).toMatchObject({
			command: 'app-publish',
			mode: 'ask',
			outcome: 'pending',
		});
		const confirmed = await kernel.call('notification-act', {
			notification: published.calls[0]?.notification,
			answer: 'confirm',
		});
		expect(confirmed.success, JSON.stringify(confirmed.error)).toBe(true);
		expect((await settled(kernel, session)).reply).toContain('Pantry is yours');
		const versions = await kernel.call<{ versions: Array<{ version: number; changelog: string }> }>(
			'app-version-list',
			{ artifact: pantry }
		);
		expect(versions.data?.versions).toEqual([
			expect.objectContaining({ version: 1, changelog: 'First version: add and list items.' }),
		]);
		const got = await kernel.call<{ artifact: { publication: string } }>('app-artifact-get', {
			artifact: pantry,
		});
		expect(got.data?.artifact.publication).toBe('self');
	});
});
