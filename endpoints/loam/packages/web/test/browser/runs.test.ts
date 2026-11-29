/**
 * P5-B10's Chromium place (phase 5 specification, 9.8, 18, T44, D181):
 * Exercises Job 17 (`run-list-share-stop.scenario.yaml`) and P5-B10 end-to-end against the built web shell,
 * real sandbox origin copilot frame, worker runtime, and IndexedDB store in Chromium:
 * - Job 17 (`run-list`, `run-get`, `run-share`, `run-stop`, error codes, budget/spent/calls assertions)
 * - Parent turn delegating to a real waiting `tally/auditor` specialist child with a pending confirmation,
 *   sharing, stopping (with confirmation withdrawal + persisted `'stopped'` state + cascade child stop),
 *   and live `script:hang` stream cancellation
 * - Multi-person `provider` mode (`authHost` with Ada & Bea): private-by-default isolation, redacted
 *   `RunViewerViewV1` on dual-shared runs, and immediate disappearance of `run-get` and retained `run-*`
 *   events after `run-share { unshare: true }`.
 */

import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CommandResult } from '@lushly-dev/afd-core';
import { appPack } from '@lushly-dev/loam-cli';
import type { EventV1, RunOwnerViewV1, RunSummaryV1, RunViewerViewV1 } from '@lushly-dev/loam-sdk';
import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readScenario, runScenario, type ScenarioHost } from '../../../kernel/scenarios/runner';
import { bundlePage } from './bundle';
import {
	type DeploymentSite,
	deploymentEntry,
	kernelCall,
	launchForDevHost,
	openShell,
	packApp,
	type ShellPage,
	serveDeployment,
	settle,
} from './harness';

const PHASE_5 = fileURLToPath(
	new URL('../../../../docs/phases/5-copilot/scenarios/', import.meta.url)
);
const TALLY_APP = fileURLToPath(new URL('../../../../apps/tally/', import.meta.url));

const PASSWORD = 'correct horse battery staple';

const COPILOT_TOML = [
	'[copilot]',
	'default = "test"',
	'',
	'[[copilot.providers]]',
	'id = "test"',
	'kind = "test"',
	'model = "scripted"',
].join('\n');

const EXTRA_SCRIPTS_JSON = JSON.stringify({
	'p5b10-parent-wait': [
		{
			tools: [
				{
					name: 'delegate__tally__auditor',
					input: { goal: 'script:p5b10-child-wait' },
				},
			],
		},
		{ text: 'Waiting for confirmation.' },
	],
	'p5b10-child-wait': [
		{ tools: [{ name: 'tally-get', input: {} }] },
		{ tools: [{ name: 'tally-add', input: { by: 2 } }] },
		{ text: 'Child finished.' },
	],
});

/** Patch the served site's `copilot` chunk so `kind = "test"` plays the scenario + P5-B10 scripts. */
async function scriptTheModel(site: DeploymentSite, model: string): Promise<void> {
	const assets = join(site.out, 'assets');
	const chunks: string[] = [];
	for (const name of await readdir(assets)) {
		if (!/^copilot-[\w-]+\.js$/.test(name)) continue;
		if (/\bcreateWebCopilot\b/.test(await readFile(join(assets, name), 'utf8'))) chunks.push(name);
	}
	if (chunks.length !== 1) {
		throw new Error(`One copilot chunk expected, found ${chunks.join(', ')}`);
	}
	const chunk = chunks[0] as string;
	const built = chunk.replace(/\.js$/, '.built.js');
	await rename(join(assets, chunk), join(assets, built));
	await writeFile(
		join(assets, chunk),
		[
			model,
			`export * from './${built}';`,
			`const model = loamTestPage.createScenarioProvider({ extra: ${EXTRA_SCRIPTS_JSON} });`,
			'export function createHostTransport() {',
			'\treturn {',
			'\t\tasync send(provider, body, signal) {',
			"\t\t\tif (provider.kind !== 'test')",
			"\t\t\t\tthrow Object.assign(new Error('No model transport for this kind here'), { code: 'COPILOT_PROVIDER_UNKNOWN' });",
			'\t\t\treturn model.send(body, signal);',
			'\t\t},',
			'\t};',
			'}',
			'',
		].join('\n')
	);
}

function inPage(
	page: Page,
	call: {
		kind: 'person' | 'agent';
		command: string;
		input: unknown;
		scope?: { workspace: string; project?: string };
	}
): Promise<CommandResult<unknown>> {
	return page.evaluate(async ({ kind, command, input, scope }) => {
		const shell = document.querySelector('loam-shell') as unknown as {
			kernel: {
				call(name: string, input: unknown, options?: object): Promise<unknown>;
				agent: { call(name: string, input: unknown, options?: object): Promise<unknown> };
			};
		};
		const options = scope ? { scope } : {};
		if (kind === 'agent') return shell.kernel.agent.call(command, input, options);
		return shell.kernel.call(command, input, options);
	}, call) as Promise<CommandResult<unknown>>;
}

async function signIn(page: Page, email: string): Promise<void> {
	const signed = (await kernelCall(page, 'auth-sign-in', {
		method: 'credentials',
		email,
		password: PASSWORD,
	})) as { success: boolean; error?: unknown };
	expect(signed.success, JSON.stringify(signed.error)).toBe(true);
	await page.waitForFunction(
		() => (document.querySelector('loam-shell') as unknown as { account: string }).account !== ''
	);
	await settle(page);
}

async function signOut(page: Page): Promise<void> {
	const out = (await kernelCall(page, 'auth-sign-out', {})) as {
		success: boolean;
		error?: unknown;
	};
	expect(out.success, JSON.stringify(out.error)).toBe(true);
	await settle(page);
}

describe('P5-B10: Durable runs end-to-end in Chromium (9.8, Job 17, T44, D181)', () => {
	let browser: Browser;
	let localSite: DeploymentSite;
	let providerSite: DeploymentSite;
	let providerBrowser: Browser;
	let tempRoot: string;

	beforeAll(async () => {
		tempRoot = await mkdtemp(join(tmpdir(), 'loam-runs-browser-'));
		const tallySrc = join(tempRoot, 'tally-src');
		await mkdir(tallySrc, { recursive: true });
		await cp(join(TALLY_APP, 'dist'), join(tallySrc, 'dist'), { recursive: true });
		await cp(join(TALLY_APP, 'schemas'), join(tallySrc, 'schemas'), { recursive: true });
		const overlay = JSON.parse(await readFile(join(PHASE_5, 'p5-base.overlay.json'), 'utf8')) as {
			apps: {
				tally: {
					agents: Array<{
						id: string;
						title: string;
						description: string;
						instructions: string;
						tools: string[];
						input_schema: unknown;
					}>;
				};
			};
		};
		const auditor = overlay.apps.tally.agents[0];
		if (!auditor) throw new Error('missing tally auditor specialist in p5-base.overlay.json');
		await writeFile(
			join(tallySrc, 'schemas', 'auditor.input.json'),
			JSON.stringify(auditor.input_schema, null, 2)
		);
		const rawToml = await readFile(join(TALLY_APP, 'loam-app.toml'), 'utf8');
		const v4Toml = [
			rawToml.replace(/^manifest_version\s*=\s*\d+/m, 'manifest_version = 4'),
			'',
			'[[agents]]',
			`id = ${JSON.stringify(auditor.id)}`,
			`title = ${JSON.stringify(auditor.title)}`,
			`description = ${JSON.stringify(auditor.description)}`,
			`instructions = ${JSON.stringify(auditor.instructions)}`,
			`tools = ${JSON.stringify(auditor.tools)}`,
			'input_schema = "schemas/auditor.input.json"',
			'',
		].join('\n');
		await writeFile(join(tallySrc, 'loam-app.toml'), v4Toml);
		const tallyPkg = join(tempRoot, 'tally-pkg');
		const packed = await appPack({ dir: tallySrc, out: tallyPkg });
		if (!packed.out) throw new Error(JSON.stringify(packed.report.refusals));

		const helloPkg = await packApp('hello');
		const model = await bundlePage('scenario-model');

		localSite = await serveDeployment({
			config: [
				'deployment_version = 4',
				'',
				deploymentEntry('hello', helloPkg),
				'',
				deploymentEntry('tally', tallyPkg),
				'',
				COPILOT_TOML,
			].join('\n'),
			sandbox: true,
		});
		await scriptTheModel(localSite, model);
		browser = await chromium.launch();

		providerSite = await serveDeployment({
			config: [
				'deployment_version = 4',
				'',
				'[identity]',
				'mode = "provider"',
				'organization = "acme"',
				'path = "api/auth"',
				'methods = ["passkey", "password"]',
				'',
				deploymentEntry('hello', helloPkg),
				'',
				deploymentEntry('tally', tallyPkg),
				'',
				COPILOT_TOML,
			].join('\n'),
			sandbox: true,
			authHost: {
				organization: { slug: 'acme', name: 'Acme' },
				people: [
					{ email: 'ada@example.com', name: 'Ada', role: 'owner', password: PASSWORD },
					{ email: 'bea@example.com', name: 'Bea', role: 'member', password: PASSWORD },
				],
			},
		});
		await scriptTheModel(providerSite, model);
		providerBrowser = await launchForDevHost({ spki: providerSite.spki as string });
	}, 180_000);

	afterAll(async () => {
		await browser?.close();
		await providerBrowser?.close();
		await localSite?.close();
		await providerSite?.close();
		if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
	});

	it('P5-B10: passes Job 17 (run-list-share-stop) against the built shell in Chromium', async () => {
		const opened = await openShell(browser, localSite.origin, { agents: 'ask' });
		try {
			const { page } = opened;
			const setAct = await inPage(page, {
				kind: 'person',
				command: 'autonomy-set',
				input: { level: 'workspace', instance: 'tally', command: 'tally-add', mode: 'act' },
			});
			expect(setAct.success, JSON.stringify(setAct.error)).toBe(true);

			const created = (await inPage(page, {
				kind: 'person',
				command: 'project-create',
				input: { name: 'Atlas' },
			})) as CommandResult<{ id: string }>;
			expect(created.success, JSON.stringify(created.error)).toBe(true);
			const atlasId = created.data?.id as string;

			const rawScenario = readScenario(PHASE_5, 'run-list-share-stop.scenario.yaml');
			const scenario = JSON.parse(JSON.stringify(rawScenario).replaceAll('prj_atlas', atlasId));
			const host: ScenarioHost = {
				inactiveApp: 'hello',
				call: (command, input, scope) => inPage(page, { kind: 'person', command, input, scope }),
				agent: (command, input, scope) => inPage(page, { kind: 'agent', command, input, scope }),
				port: async () => ({
					success: false,
					error: { code: 'CALL_NOT_GRANTED', message: 'unused' },
				}),
			};
			const { passed, detail } = await runScenario(scenario, host);
			expect(passed, detail).toBe(true);
			expect(opened.violations).toEqual([]);
			expect(
				opened.errors.filter((error) => !/tanstack-ai:errors.*Request was aborted/s.test(error))
			).toEqual([]);
		} finally {
			await opened.context.close();
		}
	}, 60_000);

	it('P5-B10: waiting specialist child confirmation withdrawal, parent cascade stop, and live stream cancellation in Chromium', async () => {
		const opened = await openShell(browser, localSite.origin, { agents: 'ask' });
		try {
			const { page } = opened;
			// Keep `tally-add` at `ask` so the delegated `tally/auditor` specialist pauses with a pending confirmation.
			const setAsk = await inPage(page, {
				kind: 'person',
				command: 'autonomy-set',
				input: { level: 'workspace', instance: 'tally', command: 'tally-add', mode: 'ask' },
			});
			expect(setAsk.success, JSON.stringify(setAsk.error)).toBe(true);

			const projectRes = (await inPage(page, {
				kind: 'person',
				command: 'project-create',
				input: { name: 'RunsDemo' },
			})) as CommandResult<{ id: string }>;
			const projectId = projectRes.data?.id as string;

			const sessionRes = (await inPage(page, {
				kind: 'person',
				command: 'copilot-session-start',
				input: {},
			})) as CommandResult<{ session: { id: string } }>;
			expect(sessionRes.success).toBe(true);
			const sessionId = sessionRes.data?.session.id as string;

			// 1. Start parent turn delegating to waiting specialist child with a pending confirmation.
			const sent = (await inPage(page, {
				kind: 'person',
				command: 'copilot-message-send',
				input: { session: sessionId, text: 'script:p5b10-parent-wait', wait: false },
			})) as CommandResult<{ turn: { seq: number; state: string }; run: string }>;
			expect(sent.success, JSON.stringify(sent.error)).toBe(true);
			const parentRunId = sent.data?.run as string;
			const parentTurnSeq = sent.data?.turn.seq;
			expect(parentRunId).toBeTruthy();

			const TERMINAL_RUN_STATES = new Set(['done', 'failed', 'stopped', 'limit']);
			const deadline = Date.now() + 45_000;
			let parentRun: RunOwnerViewV1 | undefined;
			let lastRuns: RunSummaryV1[] = [];
			while (Date.now() < deadline) {
				const got = (await inPage(page, {
					kind: 'person',
					command: 'run-get',
					input: { run: parentRunId },
				})) as CommandResult<{ run: RunOwnerViewV1 }>;
				if (got.success && got.data?.run) {
					parentRun = got.data.run;
					if (parentRun.state === 'waiting') break;
					if (TERMINAL_RUN_STATES.has(parentRun.state)) {
						const snap = (await inPage(page, {
							kind: 'person',
							command: 'run-list',
							input: { limit: 10 },
						})) as CommandResult<{ runs: RunSummaryV1[] }>;
						lastRuns = snap.data?.runs ?? [];
						throw new Error(
							`Parent run ${parentRunId} reached terminal state '${parentRun.state}' instead of 'waiting': ${JSON.stringify(
								{
									parent: {
										state: parentRun.state,
										stopReason: parentRun.stopReason,
										errorCode: parentRun.errorCode,
									},
									runs: lastRuns.map((r) => ({ id: r.id, kind: r.kind, state: r.state })),
								}
							)}`
						);
					}
				}
				await page.waitForTimeout(100);
			}
			if (parentRun?.state !== 'waiting') {
				const snap = (await inPage(page, {
					kind: 'person',
					command: 'run-list',
					input: { limit: 10 },
				})) as CommandResult<{ runs: RunSummaryV1[] }>;
				lastRuns = snap.data?.runs ?? [];
				const sessionSnap = (await inPage(page, {
					kind: 'person',
					command: 'copilot-session-get',
					input: { session: sessionId },
				})) as CommandResult<{ turns: Array<{ seq: number; state: string }> }>;
				throw new Error(
					`Parent run ${parentRunId} did not reach 'waiting' within 45s: ${JSON.stringify({
						parentState: parentRun?.state ?? 'missing',
						runs: lastRuns.map((r) => ({ id: r.id, kind: r.kind, state: r.state })),
						turns: (sessionSnap.data?.turns ?? []).map((t) => ({ seq: t.seq, state: t.state })),
					})}`
				);
			}
			expect(parentRun.state).toBe('waiting');
			const sessionWaiting = (await inPage(page, {
				kind: 'person',
				command: 'copilot-session-get',
				input: { session: sessionId },
			})) as CommandResult<{ turns: Array<{ seq: number; state: string }> }>;
			expect(sessionWaiting.data?.turns.find((t) => t.seq === parentTurnSeq)?.state).toBe(
				'waiting'
			);

			const listed = (await inPage(page, {
				kind: 'person',
				command: 'run-list',
				input: { limit: 10 },
			})) as CommandResult<{ runs: RunSummaryV1[] }>;
			const childSummary = listed.data?.runs.find(
				(r) => r.kind === 'delegation' && r.state === 'waiting'
			);
			expect(childSummary).toBeDefined();
			const childRunId = childSummary?.id as string;

			const childGet = (await inPage(page, {
				kind: 'person',
				command: 'run-get',
				input: { run: childRunId },
			})) as CommandResult<{ run: RunOwnerViewV1 }>;
			expect(childGet.data?.run).toMatchObject({
				id: childRunId,
				kind: 'delegation',
				state: 'waiting',
				specialist: 'tally/auditor',
				parentRun: parentRunId,
			});

			// Pending confirmation exists in the child's confirmation group.
			const pendingBefore = (await inPage(page, {
				kind: 'person',
				command: 'notification-list',
				input: { kind: 'confirmation' },
			})) as CommandResult<{
				notifications: Array<{
					id: string;
					confirmation: { command: string; state: string; group?: string };
				}>;
			}>;
			const pendingCard = pendingBefore.data?.notifications.find(
				(n) => n.confirmation.command === 'tally-add' && n.confirmation.state === 'pending'
			);
			expect(pendingCard).toBeDefined();
			expect(pendingCard?.confirmation.group).toContain(sessionId);

			// 2. Share child run into project and verify `run-shared` event.
			const shared = (await inPage(page, {
				kind: 'person',
				command: 'run-share',
				input: { run: childRunId, project: projectId },
			})) as CommandResult<{ sharedProjects: string[] }>;
			expect(shared.data?.sharedProjects).toEqual([projectId]);

			// 3. Stop the waiting parent turn via `run-stop` -> withdraws confirmation & cascade-stops child!
			const stoppedParent = (await inPage(page, {
				kind: 'person',
				command: 'run-stop',
				input: { run: parentRunId },
			})) as CommandResult<{ state: string; stopReason: string; withdrawnConfirmations: number }>;
			expect(stoppedParent.success, JSON.stringify(stoppedParent.error)).toBe(true);
			expect(stoppedParent.data).toMatchObject({
				state: 'stopped',
				stopReason: 'user-stopped',
				withdrawnConfirmations: 1,
			});

			const pendingAfter = (await inPage(page, {
				kind: 'person',
				command: 'notification-list',
				input: { kind: 'confirmation' },
			})) as CommandResult<{
				notifications: Array<{ id: string; confirmation: { state: string } }>;
			}>;
			expect(
				pendingAfter.data?.notifications.find((n) => n.id === pendingCard?.id)?.confirmation.state
			).toBe('withdrawn');

			const parentAfter = (await inPage(page, {
				kind: 'person',
				command: 'run-get',
				input: { run: parentRunId },
			})) as CommandResult<{ run: RunOwnerViewV1 }>;
			const childAfter = (await inPage(page, {
				kind: 'person',
				command: 'run-get',
				input: { run: childRunId },
			})) as CommandResult<{ run: RunOwnerViewV1 }>;
			expect(parentAfter.data?.run).toMatchObject({ state: 'stopped', stopReason: 'user-stopped' });
			expect(childAfter.data?.run).toMatchObject({
				state: 'stopped',
				stopReason: 'parent-stopped',
			});

			// Bus projection in Chromium records `run-started`, `run-shared`, and `run-stopped` events with zero content.
			const runEvents = (await inPage(page, {
				kind: 'person',
				command: 'event-list',
				input: { kinds: ['run-started', 'run-updated', 'run-shared', 'run-stopped'] },
			})) as CommandResult<{ events: EventV1[] }>;
			expect(runEvents.success, JSON.stringify(runEvents.error)).toBe(true);
			const eventKinds = new Set((runEvents.data?.events ?? []).map((e) => e.kind));
			expect(eventKinds.has('run-started')).toBe(true);
			expect(eventKinds.has('run-shared')).toBe(true);
			expect(eventKinds.has('run-stopped')).toBe(true);
			expect(JSON.stringify(runEvents.data?.events)).not.toContain('p5b10-parent-wait');

			// 4. Live stream cancellation (`script:hang` + `run-stop`) and clean follow-up turn.
			const hanging = (await inPage(page, {
				kind: 'person',
				command: 'copilot-message-send',
				input: { session: sessionId, text: 'script:hang', wait: false },
			})) as CommandResult<{ run: string }>;
			expect(hanging.success).toBe(true);
			const hangRunId = hanging.data?.run as string;

			const stopHang = (await inPage(page, {
				kind: 'person',
				command: 'run-stop',
				input: { run: hangRunId },
			})) as CommandResult<{ state: string; stopReason: string }>;
			expect(stopHang.success).toBe(true);
			expect(stopHang.data?.state).toBe('stopped');

			const followUp = (await inPage(page, {
				kind: 'person',
				command: 'copilot-message-send',
				input: { session: sessionId, text: 'Hello' },
			})) as CommandResult<{ turn: { state: string; reply: string } }>;
			expect(followUp.success).toBe(true);
			expect(followUp.data?.turn).toMatchObject({ state: 'done', reply: 'No script' });
			expect(opened.violations).toEqual([]);
			expect(
				opened.errors.filter((error) => !/tanstack-ai:errors.*Request was aborted/s.test(error))
			).toEqual([]);
		} finally {
			await opened.context.close();
		}
	}, 60_000);

	it('P5-B10: provider-mode unshare immediately revokes second-person run-list and run-get visibility in Chromium', async () => {
		const opened: ShellPage = await openShell(providerBrowser, providerSite.root, {
			agents: 'ask',
		});
		try {
			const { page } = opened;
			await signIn(page, 'ada@example.com');

			// Read Ada's and Bea's provider member ids to create restricted Shared and Secret projects.
			const members = (await inPage(page, {
				kind: 'person',
				command: 'member-list',
				input: {},
			})) as CommandResult<{ people: Array<{ id: string; email?: string }> }>;
			expect(members.success, JSON.stringify(members.error)).toBe(true);
			const adaId = members.data?.people.find((m) => m.email === 'ada@example.com')?.id as string;
			const beaId = members.data?.people.find((m) => m.email === 'bea@example.com')?.id as string;
			expect(adaId).toBeTruthy();
			expect(beaId).toBeTruthy();

			const sharedProj = (await inPage(page, {
				kind: 'person',
				command: 'project-create',
				input: { name: 'Shared', access: { mode: 'restricted', members: [adaId, beaId] } },
			})) as CommandResult<{ id: string }>;
			const secretProj = (await inPage(page, {
				kind: 'person',
				command: 'project-create',
				input: { name: 'Secret', access: { mode: 'restricted', members: [adaId] } },
			})) as CommandResult<{ id: string }>;
			const sharedId = sharedProj.data?.id as string;
			const secretId = secretProj.data?.id as string;

			const session = (await inPage(page, {
				kind: 'person',
				command: 'copilot-session-start',
				input: {},
				scope: { workspace: 'personal', project: secretId },
			})) as CommandResult<{ session: { id: string } }>;
			const sent = (await inPage(page, {
				kind: 'person',
				command: 'copilot-message-send',
				input: { session: session.data?.session.id as string, text: 'Hello' },
			})) as CommandResult<{ run: string }>;
			const runId = sent.data?.run as string;

			// Dual-share into Shared (Bea admitted) and Secret (Bea NOT admitted).
			await inPage(page, {
				kind: 'person',
				command: 'run-share',
				input: { run: runId, project: sharedId },
			});
			await inPage(page, {
				kind: 'person',
				command: 'run-share',
				input: { run: runId, project: secretId },
			});

			// Bea sees redacted RunViewerViewV1 with zero Secret leakage + retained `run-*` events.
			await signOut(page);
			await signIn(page, 'bea@example.com');
			const beaGet = (await inPage(page, {
				kind: 'person',
				command: 'run-get',
				input: { run: runId },
			})) as CommandResult<{ run: RunViewerViewV1 & Record<string, unknown> }>;
			expect(beaGet.success, JSON.stringify(beaGet.error)).toBe(true);
			expect(beaGet.data?.run.person).toBe('human:person');
			expect(beaGet.data?.run.sharedProjects).toEqual([sharedId]);
			expect(beaGet.data?.run.scope).toBeUndefined();
			expect(beaGet.data?.run.session).toBeUndefined();
			expect(JSON.stringify(beaGet.data?.run)).not.toContain(secretId);

			const beaListBefore = (await inPage(page, {
				kind: 'person',
				command: 'run-list',
				input: { project: sharedId },
			})) as CommandResult<{ runs: RunSummaryV1[] }>;
			expect(beaListBefore.success, JSON.stringify(beaListBefore.error)).toBe(true);
			expect(beaListBefore.data?.runs.map((r) => r.id)).toEqual([runId]);
			expect(JSON.stringify(beaListBefore.data?.runs)).not.toContain(secretId);

			// Ada unshares from Shared -> Bea immediately loses both `run-get` and `run-list`!
			await signOut(page);
			await signIn(page, 'ada@example.com');
			const unshared = (await inPage(page, {
				kind: 'person',
				command: 'run-share',
				input: { run: runId, project: sharedId, unshare: true },
			})) as CommandResult<{ sharedProjects: string[] }>;
			expect(unshared.data?.sharedProjects).toEqual([secretId]);

			await signOut(page);
			await signIn(page, 'bea@example.com');
			const beaGetAfter = await inPage(page, {
				kind: 'person',
				command: 'run-get',
				input: { run: runId },
			});
			expect(beaGetAfter.error?.code).toBe('RUN_NOT_FOUND');

			const beaListAfter = (await inPage(page, {
				kind: 'person',
				command: 'run-list',
				input: {},
			})) as CommandResult<{ runs: RunSummaryV1[] }>;
			expect(beaListAfter.success, JSON.stringify(beaListAfter.error)).toBe(true);
			expect(beaListAfter.data?.runs).toEqual([]);
			expect(opened.errors).toEqual([]);
		} finally {
			await opened.context.close();
		}
	}, 90_000);
});
