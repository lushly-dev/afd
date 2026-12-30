/**
 * @fileoverview Loam's scenario seeds (phase 4 specification, Jobs and scenarios; phase 5 specification, the same):
 * each builds a fresh kernel before a file runs. A file names its seed with a `seed:<name>` tag; the default is its
 * phase's, `p4-base` or `p5-base`.
 *
 * What `p4-base` holds since phase 4's step 2, and what waits:
 *
 * - a `local` workspace, signed in as one person (`mock-user-ada@example.com`), who is therefore an owner;
 * - projects `prj_atlas` (slug `atlas`) and `prj_beacon` (slug `beacon`), both created by that person, written to the
 *   store before the kernel starts, so their ids are fixed;
 * - the four apps of its seed file, `docs/phases/4-settings/scenarios/p4-base.seed.json`, enabled for both projects
 *   (no project disables an app), loaded from their sources through fixture ports (`apps.ts` says why);
 * - the file's documents, written to the store before the kernel starts, as the projects are, so their ids are fixed,
 *   and its calls, run after sign-in: the specification's count of 3 and its document in Atlas;
 * - hello's experiment `hello.inspector-v2`, `visible`, ending `2027-03-01`, from hello's own manifest (step 9).
 *
 * The seed file names the apps, so this file names none: the shell's sources name no app or document type.
 *
 * What `p5-base` holds from phase 5's step 3, and what waits:
 *
 * - `p4-base` whole: its `local` workspace and one person, an owner, its projects `prj_atlas` and `prj_beacon`, its
 *   four apps, tally's count of 3 and its documents;
 * - the copilot on the test provider (`kind = "test"`), its scripts `model-scripts.ts`, run in this process over
 *   real `MessagePort`s through the kernel's own port halves;
 * - the autonomy rows (6.1): workspace `act` for the shell's `project-create` and `document-create` and for
 *   `tally-add`, `suggest` for `tally-reset`, and from step 4 `act` for `mailfix-thread-archive` and
 *   `mailfix-draft-create`;
 * - from step 4, `mailfix` mounted in this process (`mailfix-mount.ts`) with `labels = "per-part"`, its reads acting by
 *   6.1's default, and `mailfixapp` with its `calls` grant (7.5);
 * - from step 5, `mailfix`'s `approvals = "shell"`, with `mailfix-draft-show` as the send's preview, its transport playing
 *   AFD's approver carrier (7.2). The `mailfix` server itself is `mailfix.ts`.
 *
 * - from milestone B's step 10, its overlay on the apps as read (9.4's second amendment), from
 *   `docs/phases/5-copilot/scenarios/p5-base.overlay.json`, leaving `p4-base`'s file alone: one app's command other apps
 *   may call, at manifest version 3, and another's `calls` grant naming it (9.1).
 *
 * `p5-two-mounts` is `p5-base` with a second `mailfix`, `mailfixb`, whose entry says `labels = "whole"` (P5-A4).
 *
 * `p5-no-provider` is `p5-base` with no `[copilot]` table.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { MemoryJournalSink } from '@lushly-dev/afd-core';
import { createInProcessLauncher } from '@lushly-dev/loam-copilot';
import type { ModelScriptV1, TestProviderV1 } from '@lushly-dev/loam-copilot/test-provider';
import type {
	IdentityV1,
	ManifestV6,
	PackManifestV1,
	ProjectionPackV5,
	ProjectionV4,
	ProjectionV5,
} from '@lushly-dev/loam-manifest';
import {
	type DataAdapter,
	MemoryAdapter,
	runBatch,
	type TypedBatchOperation,
} from '@lushly-dev/local-db';
import {
	type AppCheckPortV1,
	ARTIFACT_TABLE,
	type StoredAppArtifactV1,
} from '../src/builder/records.js';
import { type CopilotHostV1, createCopilotHost } from '../src/copilot/host.js';
import type { CopilotOptionsV1, CopilotProviderV1 } from '../src/copilot/types.js';
import { DOCUMENT_TABLE, documentContentKey } from '../src/documents/document-types.js';
import { createKernel } from '../src/kernel.js';
import type { MembershipV1 } from '../src/scope/access.js';
import { AUTONOMY_TABLE } from '../src/scope/phase4-records.js';
import type { AgentMemberV1, ProjectV1 } from '../src/scope/records.js';
import { scopeKeyOf, storeRecordId } from '../src/scope/store-id.js';
import { AGENT_MEMBER_TABLE } from '../src/scope/tables.js';
import { createFixedEnvironment } from '../src/testing.js';
import type { KernelPorts, LoamKernel } from '../src/types.js';
import { LOAM, type SeedAppV1, seedApps } from './apps.js';
import { f8Hosted } from './f8-hosted-fixture.js';
import { f8Base } from './f8-mail-fixture.js';
import { P5_AUTONOMY } from './host-seed.js';
import {
	MAILFIX_MANIFEST,
	MAILFIXAPP_DEFINITION,
	MAILFIXAPP_MANIFEST,
	mailfixEntry,
	mountedMailfix,
} from './mailfix-mount.js';
import { createScenarioProvider } from './model-scripts.js';
import { GROCERIES, P7_AUTONOMY, P7_OWNER, P7_SEEDS } from './p7-drafts.js';

export interface SeededKernel {
	kernel: LoamKernel;
	journal: MemoryJournalSink;
	/** The workspace's store, for a test to read what was kept. */
	store?: DataAdapter;
	/** `mailfix`, when the seed mounts it: its server and transport, for a test to read what it was sent. */
	mailfix?: ReturnType<typeof mountedMailfix>;
	/** The projection and ports the kernel was made with, for a replay of its journal. */
	deployment?: ProjectionV4 | ProjectionV5;
	ports?: KernelPorts;
	/** `mailfixb`, a second `mailfix` whose entry says `labels = "whole"`, when the seed mounts it. */
	mailfixb?: ReturnType<typeof mountedMailfix>;
	/** The copilot's host and the test provider, when the seed configures one. */
	copilot?: { host: CopilotHostV1; provider: TestProviderV1 };
	/** The Mock the kernel signs in through, for a test whose change of person no command makes (another tab's). */
	auth?: MockAuthAdapter;
	/**
	 * A hosted seed's (phase 7's 10.9): the browser kernel of the person a `[person: <name>]` step names, after a focus,
	 * which runs phase 3's 4.3 refresh.
	 */
	person?(name: string): Promise<LoamKernel>;
	/** Mail F8 (§9.3): reload the kernel over the same persisted store (`[reload]`). */
	reload?(): Promise<void>;
	/** Mail F8 (§9.3): restart a mounted fixture instance (`[restart: <instance>]`). */
	restart?(instance: string): Promise<void>;
	/** Mail F8: synchronize the seed's clock with the scenario clock before each step. */
	setClock?(ms: number): void;
	dispose(): Promise<void>;
}

/** The test provider as `[copilot]` would name it. */
export const TEST_PROVIDER: CopilotProviderV1 = { id: 'test', kind: 'test', model: 'scripted' };

/** `p4-base`'s one person, an owner of the `local` workspace (phase 4 specification, Jobs and scenarios). */
export const P4_PERSON = 'mock-user-ada@example.com';

/** A project as `project-create` writes it, with a fixed id, created by {@link P4_PERSON}. */
const project = (id: string, slug: string, name: string, at: number): ProjectV1 => ({
	id,
	workspace: 'personal',
	slug,
	name,
	icon: 'system/folder',
	status: 'active',
	access: { mode: 'workspace' },
	memberEpoch: 0,
	createdAt: at,
	updatedAt: at,
	createdBy: P4_PERSON,
	updatedBy: P4_PERSON,
});

/** `p4-base`'s projects, by fixed id (phase 4 specification: `project` in inputs is the project's id). */
export const P4_PROJECTS: readonly ProjectV1[] = Object.freeze([
	project('prj_atlas', 'atlas', 'Atlas', 1),
	project('prj_beacon', 'beacon', 'Beacon', 2),
]);

/** Step 11b's extra restricted project for `p5-base` alone: `P4_PERSON` is not in its members (T41). */
export const P5_RESTRICTED_PROJECT: ProjectV1 = Object.freeze({
	...project('prj_restricted', 'restricted', 'Restricted', 3),
	access: { mode: 'restricted' as const, members: ['mock-user-other@example.com'] },
});

/** Step 11b's seeded agent members for `p5-base` alone (9.5, Job 14). */
export const P5_AGENT_MEMBERS: readonly AgentMemberV1[] = Object.freeze([
	{
		id: 'agt_helper00000000000001',
		workspace: 'personal',
		kind: 'installed',
		name: 'Helper',
		sponsor: P4_PERSON,
		installedBy: P4_PERSON,
		access: { workspace: true, projects: ['prj_restricted'] },
		guidance: 'Follow workspace guidelines carefully.',
		status: 'active',
		createdAt: 4,
		updatedAt: 4,
		updatedBy: P4_PERSON,
	},
	{
		id: 'agt_suspended00000000002',
		workspace: 'personal',
		kind: 'installed',
		name: 'Suspended Helper',
		sponsor: P4_PERSON,
		installedBy: P4_PERSON,
		access: { workspace: true, projects: [] },
		status: 'suspended',
		suspended: 'sponsor-withdrew',
		createdAt: 4,
		updatedAt: 5,
		updatedBy: P4_PERSON,
	},
]);

/** What a seed file holds beyond the workspace, the person and the projects (`p4-base.seed.json`). */
export interface SeedFileV1 {
	apps: SeedAppV1[];
	documents: Array<{
		id: string;
		instance: string;
		type: string;
		title: string;
		project?: string;
		content: unknown;
	}>;
	calls: Array<{ command: string; input: unknown }>;
	/** What the seed's own test asserts: each call's `data`, matched as a subset, in the project named if any. */
	checks: Array<{ command: string; input: unknown; project?: string; data: unknown }>;
}

/** `p4-base`'s seed file, beside phase 4's scenarios, which names the apps and their records. */
export const P4_SEED: SeedFileV1 = JSON.parse(
	readFileSync(join(LOAM, 'docs/phases/4-settings/scenarios/p4-base.seed.json'), 'utf8')
);

/**
 * A document's record and its content, as `document-create` writes them (`recordOf` and its `AppStoreRecord` in
 * `src/late/documents.ts`), by the seed's person; kept equal to that shape by hand, and read back by the seed's test.
 */
function documentWrites(
	document: SeedFileV1['documents'][number],
	manifests: Record<string, ManifestV6>
): TypedBatchOperation[] {
	const manifest = manifests[document.instance];
	const type = (manifest?.ui?.documents ?? []).find((declared) => declared.id === document.type);
	if (!manifest || !type)
		throw new Error(`p4-base: no type '${document.type}' in '${document.instance}'`);
	const scope = {
		workspace: 'personal',
		...(document.project !== undefined ? { project: document.project } : {}),
	};
	const key = documentContentKey(document.id);
	const at = 3;
	return [
		{
			op: 'put',
			table: DOCUMENT_TABLE,
			id: document.id,
			data: {
				id: document.id,
				workspace: 'personal',
				type: document.type,
				instance: document.instance,
				title: document.title,
				scope,
				scopeKey: scopeKeyOf(scope),
				owner: P4_PERSON,
				tags: [],
				status: 'active',
				trashedAt: null,
				trashedFrom: null,
				contentVersion: type.content_version ?? 1,
				binding: { ...type.binding },
				epoch: 0,
				createdAt: at,
				updatedAt: at,
				createdBy: P4_PERSON,
				updatedBy: P4_PERSON,
			},
		},
		{
			op: 'put',
			table: `app-${document.instance}`,
			id: storeRecordId(scope, key),
			data: {
				id: storeRecordId(scope, key),
				key,
				value: document.content,
				app: manifest.plugin.id,
				instance: document.instance,
				workspace: 'personal',
				actor: null,
				updatedAt: at,
				scope,
				scopeKey: scopeKeyOf(scope),
			},
		},
	];
}

async function p4Base(
	extra: {
		copilot?: CopilotOptionsV1;
		mailfix?: ReturnType<typeof mountedMailfix>;
		mailfixb?: ReturnType<typeof mountedMailfix>;
		/** Keys over `mailfix`'s entry, for a test of another `approvals` or preview (7.2). */
		mailfixEntry?: Record<string, unknown>;
		/** Keys over a served app's entry, by instance, for a test of a native app's own `commands` (9.1). */
		entries?: Readonly<Record<string, Record<string, unknown>>>;
		/** Changes to the apps' manifests as read, by instance: `p5-base`'s milestone B overlay. */
		overlay?: Readonly<Record<string, (manifest: ManifestV6) => ManifestV6>>;
		/** `provider` identity on a desktop host, with its membership, for a test of a signed-in person's view. */
		identity?: { identity: IdentityV1; membership: MembershipV1 };
		/** `false`: a deployment with no sandbox origin, for a test of what needs one. */
		sandbox?: false;
		/** Extra projects written to the store before boot (`p5-base`'s restricted project). */
		extraProjects?: readonly ProjectV1[];
		/** Seeded agent members written to the store before boot (`p5-base`'s step 11b fixtures). */
		agentMembers?: readonly AgentMemberV1[];
		/** Seeded deployer-installed agent packs (`p5-base`'s step 12 fixtures). */
		packs?: ReadonlyArray<{ projection: ProjectionPackV5; manifest: PackManifestV1 }>;
		/** Phase 7's builder: the CLI's `app-check` (D213) and a handler worker in Node (`worker-host.ts`, step 6). */
		builder?: true;
		/** Awaited each time the builder's check is loaded, before it is given: a test's turn between two awaits. */
		appCheckGate?: () => Promise<void>;
		/** The host's save of a file that a mounted app's page made (#6471). */
		download?: KernelPorts['download'];
		modelKeys?: KernelPorts['modelKeys'];
	} = {}
): Promise<SeededKernel> {
	const { mailfix, mailfixb } = extra;
	const packPackages = Object.fromEntries(
		(extra.packs ?? []).map((pack) => [pack.projection.package, { packManifest: pack.manifest }])
	);
	const served = await seedApps(
		P4_SEED.apps,
		{
			...(mailfix ? MAILFIX_PACKAGES : {}),
			...(mailfixb ? { 'apps/mailfixb/': { manifest: MAILFIX_MANIFEST } } : {}),
			...packPackages,
		},
		extra.overlay
	);
	const mounts: Record<string, ReturnType<typeof mountedMailfix> | undefined> = {
		mailfix,
		mailfixb,
	};
	const ports = mailfix
		? {
				...served.ports,
				async mountTransport(entry: { instance: string }) {
					const mounted = mounts[entry.instance];
					if (!mounted) throw new Error(`No transport for ${entry.instance}`);
					return mounted.transport;
				},
			}
		: served.ports;
	const builder = extra.builder ? await builderOptions(extra.appCheckGate) : undefined;
	if (extra.download) Object.assign(ports, { download: extra.download });
	if (extra.modelKeys) Object.assign(ports, { modelKeys: extra.modelKeys });
	if (builder) Object.assign(ports, { openHandlerWorker: builder.openHandlerWorker });
	const store: DataAdapter = new MemoryAdapter();
	const { summary } = await runBatch(store, [
		...[...P4_PROJECTS, ...(extra.extraProjects ?? [])].map((record) => ({
			op: 'put' as const,
			table: 'project',
			id: record.id,
			data: record as unknown as Record<string, unknown>,
		})),
		...(extra.agentMembers ?? []).map((record) => ({
			op: 'put' as const,
			table: AGENT_MEMBER_TABLE,
			id: record.id,
			data: record as unknown as Record<string, unknown>,
		})),
		...P4_SEED.documents.flatMap((document) => documentWrites(document, served.manifests)),
	]);
	if (summary.failed > 0) throw new Error('p4-base: the store refused the seed');
	const journal = new MemoryJournalSink();
	const deployment = {
		deployment_version: extra.packs && extra.packs.length > 0 ? 5 : 2,
		generation: 'p4-base',
		workspace: { id: 'personal', name: 'Personal' },
		...(extra.sandbox === false ? {} : { sandbox_origin: 'https://sandbox.loam.test' }),
		...(extra.identity ? { host: { kind: 'desktop' } } : {}),
		...(extra.packs && extra.packs.length > 0
			? { packs: extra.packs.map((pack) => pack.projection) }
			: {}),
		apps: [
			...served.apps.map((app) => ({ ...app, ...extra.entries?.[app.instance] })),
			...(mailfix
				? [
						{ ...mailfixEntry(900), ...extra.mailfixEntry },
						{
							instance: 'mailfixapp',
							app: 'mailfixapp',
							package: 'apps/mailfixapp/',
							order: 910,
						},
					]
				: []),
			...(mailfixb ? [mailfixEntry(920, 'whole', 'mailfixb')] : []),
		] as never,
	} as ProjectionV4 | ProjectionV5;
	const auth = new MockAuthAdapter();
	const kernel = await createKernel({
		store,
		storeKind: 'memory',
		journal,
		auth,
		environment: createFixedEnvironment(),
		host: 'test',
		...(extra.copilot ? { copilot: extra.copilot } : {}),
		...(extra.identity ? extra.identity : {}),
		...(builder ? { appCheck: builder.appCheck } : {}),
		deployment,
		ports,
	});
	const steps = [
		{
			command: 'auth-sign-in',
			input: { method: 'credentials', email: P4_PERSON.slice('mock-user-'.length), password: 'x' },
		},
		...P4_SEED.calls,
	];
	for (const { command, input } of steps) {
		const done = await kernel.call(command, input);
		if (!done.success) throw new Error(`p4-base: ${command}: ${JSON.stringify(done.error)}`);
	}
	return {
		kernel,
		journal,
		store,
		...(mailfix ? { mailfix } : {}),
		...(mailfixb ? { mailfixb } : {}),
		deployment,
		ports,
		auth,
		dispose: () => kernel.dispose(),
	};
}

/** One instance's change in milestone B's overlay file: its version, commands others may call, grants, calls and agents. */
interface OverlayV1 {
	manifest_version?: 3 | 4;
	expose_apps?: string[];
	grants?: NonNullable<ManifestV6['grants']>;
	calls?: NonNullable<ManifestV6['calls']>;
	agents?: NonNullable<ManifestV6['agents']>;
}

/** Milestone B's overlay file, beside phase 5's scenarios, which names the apps and packs (9.4's second amendment, 9.6). */
const P5_OVERLAY_FILE: {
	apps: Record<string, OverlayV1>;
	packs?: Array<{ projection: ProjectionPackV5; manifest: PackManifestV1 }>;
} = JSON.parse(
	readFileSync(join(LOAM, 'docs/phases/5-copilot/scenarios/p5-base.overlay.json'), 'utf8')
);

/** The overlay's change of one manifest: generic, so this file names no app. */
const overlaid =
	(change: OverlayV1) =>
	(manifest: ManifestV6): ManifestV6 => ({
		...manifest,
		...(change.manifest_version !== undefined ? { manifest_version: change.manifest_version } : {}),
		commands: (manifest.commands ?? []).map((command) =>
			change.expose_apps?.includes(command.name)
				? { ...command, expose: { ...command.expose, apps: true } }
				: command
		),
		...(change.grants ? { grants: [...(manifest.grants ?? []), ...change.grants] } : {}),
		...(change.calls ? { calls: [...(manifest.calls ?? []), ...change.calls] } : {}),
		...(change.agents
			? { agents: [...(manifest.agents ?? []), ...change.agents] as ManifestV6['agents'] }
			: {}),
	});

/**
 * Milestone B's overlay on `p5-base`'s apps (phase 5 specification, 9.4's second amendment), from its file: one app at
 * manifest version 3 letting other apps call a command (`expose.apps`), and another's `calls` grant naming it (9.1).
 */
export const P5_OVERLAY: Readonly<Record<string, (manifest: ManifestV6) => ManifestV6>> =
	Object.freeze(
		Object.fromEntries(
			Object.entries(P5_OVERLAY_FILE.apps).map(([instance, change]) => [instance, overlaid(change)])
		)
	);

/** The instance the overlay gives a `calls` grant, and the commands it names, for a test that names no app. */
export const P5_CALLER: { instance: string; app: string; commands: string[] } = (() => {
	const [instance, change] = Object.entries(P5_OVERLAY_FILE.apps).find(
		([, each]) => each.calls !== undefined
	) as [string, OverlayV1];
	const [call] = change.calls ?? [];
	return { instance, app: call?.app ?? '', commands: [...(call?.commands ?? [])] };
})();

/** `mailfix`'s and `mailfixapp`'s packages, as the fixture ports serve them. */
const MAILFIX_PACKAGES = {
	'apps/mailfix/': { manifest: MAILFIX_MANIFEST },
	'apps/mailfixapp/': { manifest: MAILFIXAPP_MANIFEST, definition: MAILFIXAPP_DEFINITION },
};

/**
 * `p5-base` from phase 5's step 3: `p4-base` (its workspace, person, projects, apps and documents) with the copilot on
 * the test provider, and the autonomy rows the specification's seed names that exist before step 4's `mailfix`:
 * workspace `act` for the shell's `project-create` and `document-create` and for `tally-add`, and `suggest` for
 * `tally-reset`, each the person's own write, in `local` mode an owner's.
 */
export async function p5Base(options: {
	provider: boolean;
	mailfixb?: boolean;
	/** A unit test's own scripts, beside the scenarios'. */
	scripts?: Record<string, ModelScriptV1>;
	/** The unit composer's answer (7.3). Default: `echo-unit`. */
	compose?: (text: string) => string;
	/** The script that answers phase 7's grading requests (13.3): `p7-affordance`'s `grade-groceries`. */
	grade?: string;
	/**
	 * `mailfix` and its transport, for a test that changes what it answers, or one whose server names no approver
	 * (`mountedMailfix({ approver: false })`, 7.2). Default: a fresh one.
	 */
	mailfix?: ReturnType<typeof mountedMailfix>;
	/** Keys over `mailfix`'s entry, for a test of another `approvals` or preview (7.2). */
	mailfixEntry?: Record<string, unknown>;
	/** Keys over a served app's entry, by instance, for a test of a native app's own `commands` (9.1). */
	entries?: Readonly<Record<string, Record<string, unknown>>>;
	/** A test's own changes to the apps' manifests as read, after milestone B's overlay. */
	overlay?: Readonly<Record<string, (manifest: ManifestV6) => ManifestV6>>;
	/** `provider` identity on a desktop host, with its membership (the person signs in as in `p4-base`). */
	identity?: { identity: IdentityV1; membership: MembershipV1 };
	/** `false`: no sandbox origin. */
	sandbox?: false;
	/** Phase 7's builder (`p7-base`): the CLI's check and a Node handler worker. */
	builder?: true;
	/** `p4-base`'s: awaited each time the builder's check is loaded. */
	appCheckGate?: () => Promise<void>;
	/** `p4-base`'s: the host's save of a file that a mounted app's page made (#6471). */
	download?: KernelPorts['download'];
	/** The person's own keys, where the host keeps them (#6509). */
	modelKeys?: KernelPorts['modelKeys'];
}): Promise<SeededKernel> {
	const provider = createScenarioProvider({
		...(options.scripts ? { extra: options.scripts } : {}),
		...(options.compose ? { compose: options.compose } : {}),
		...(options.grade ? { grade: options.grade } : {}),
	});
	const host = createCopilotHost({
		launcher: createInProcessLauncher(),
		transport: {
			async send(_provider, body, signal) {
				return provider.send(body, signal);
			},
		},
	});
	const extra = options.overlay ?? {};
	const seeded = await p4Base({
		...(options.sandbox === false ? { sandbox: false as const } : {}),
		...(options.builder ? { builder: true as const } : {}),
		...(options.appCheckGate ? { appCheckGate: options.appCheckGate } : {}),
		...(options.download ? { download: options.download } : {}),
		...(options.modelKeys ? { modelKeys: options.modelKeys } : {}),
		extraProjects: [P5_RESTRICTED_PROJECT],
		agentMembers: P5_AGENT_MEMBERS,
		...(P5_OVERLAY_FILE.packs ? { packs: P5_OVERLAY_FILE.packs } : {}),
		overlay: Object.fromEntries(
			[...new Set([...Object.keys(P5_OVERLAY), ...Object.keys(extra)])].map((instance) => [
				instance,
				(manifest: ManifestV6) => {
					const first = P5_OVERLAY[instance]?.(manifest) ?? manifest;
					return extra[instance]?.(first) ?? first;
				},
			])
		),
		mailfix: options.mailfix ?? mountedMailfix(),
		...(options.mailfixEntry ? { mailfixEntry: options.mailfixEntry } : {}),
		...(options.entries ? { entries: options.entries } : {}),
		...(options.mailfixb ? { mailfixb: mountedMailfix() } : {}),
		...(options.identity ? { identity: options.identity } : {}),
		...(options.provider
			? {
					copilot: {
						providers: [TEST_PROVIDER],
						default: TEST_PROVIDER.id,
						runner: host,
						takeRunId: (session: string) => host.takeRunId(session),
					},
				}
			: {}),
	});
	// `mailfix`'s discovery, as boot starts it, settled before its rows name its commands.
	for (const instance of options.mailfixb ? ['mailfix', 'mailfixb'] : ['mailfix']) {
		const found = await seeded.kernel.call('app-instance-refresh', { instance });
		if (!found.success) throw new Error(`p5-base: ${instance}: ${JSON.stringify(found.error)}`);
	}
	for (const [instance, command, mode] of P5_AUTONOMY) {
		const set = await seeded.kernel.call('autonomy-set', {
			level: 'workspace',
			instance,
			command,
			mode,
		});
		if (!set.success) throw new Error(`p5-base: ${JSON.stringify(set.error)}`);
	}
	return {
		...seeded,
		...(options.provider ? { copilot: { host, provider } } : {}),
		async dispose() {
			host.reset();
			await seeded.dispose();
		},
	};
}

/** Phase 7's builder on a seed (step 6): the CLI's check, loaded by path (D213), and a Node handler worker. */
export async function builderOptions(gate?: () => Promise<void>): Promise<{
	appCheck: () => Promise<AppCheckPortV1>;
	openHandlerWorker: NonNullable<KernelPorts['openHandlerWorker']>;
}> {
	const [cli, { validateCommandSurface }, { openNodeHandlerWorker }] = await Promise.all([
		import(pathToFileURL(join(LOAM, 'packages/cli/src/check.ts')).href) as Promise<
			Pick<AppCheckPortV1, 'checkApp' | 'parseManifestToml'>
		>,
		import('@lushly-dev/afd-testing/browser'),
		import('./worker-host.js'),
	]);
	const port: AppCheckPortV1 = {
		checkApp: cli.checkApp,
		parseManifestToml: cli.parseManifestToml,
		surface: (commands) => validateCommandSurface(commands as never).findings as never,
	};
	return {
		appCheck: async () => {
			await gate?.();
			return port;
		},
		openHandlerWorker: (_instance, code, options) => openNodeHandlerWorker(code, options),
	};
}

/**
 * `p7-base` from phase 7's step 4: `p5-base` plus the seeded Groceries draft (`art_groceriesaaaaaaaaaaa`,
 * checked headless at revision 3, owned by Ada), with step 6's builder: the CLI's check runs on it as seeded, so its
 * report and bundles are the check's own, and a preview starts its handlers in a Node handler worker.
 */
export async function p7Base(
	options: {
		appCheckGate?: () => Promise<void>;
		grade?: string;
		provider?: boolean;
		/** Changes to the deployment apps' manifests as read (a local overlay seed's, 14.15). */
		overlay?: Readonly<Record<string, (manifest: ManifestV6) => ManifestV6>>;
	} = {}
): Promise<SeededKernel> {
	// `provider: false` is local mode's one person, Ada, for a unit that needs that lane (phase 7's step 12).
	const seeded = await p5Base({ provider: true, builder: true, ...options });
	if (!seeded.store) throw new Error('p7-base: p5-base provided no store');
	const at = new Date(3).toISOString();
	const groceries: StoredAppArtifactV1 = {
		id: GROCERIES.id,
		workspace: 'personal',
		instance: GROCERIES.instance,
		title: GROCERIES.title,
		owner: GROCERIES.owner,
		draft: 'checked',
		publication: 'none',
		revision: GROCERIES.revision,
		files: { ...GROCERIES.files },
		check: {
			ok: true,
			kind: 'view',
			refusals: [],
			warnings: [],
			exposure: {},
			bundles: {},
		},
		versions: 0,
		createdAt: at,
		updatedAt: at,
	};
	await seeded.store.create(ARTIFACT_TABLE, groceries as never);
	// The check as `app-check` runs it, which stays at revision 3: the report and the bundles a preview loads.
	const checked = await seeded.kernel.call('app-check', { artifact: GROCERIES.id });
	const report = (checked.data as { report?: { ok?: boolean } } | undefined)?.report;
	if (!checked.success || report?.ok !== true)
		throw new Error(`p7-base: app-check: ${JSON.stringify(checked.error ?? report)}`);
	// P7_AUTONOMY (step 8): the owner's row for Groceries' plugin, which `autonomy-set` cannot write while no version is
	// installed, so it is written as `autonomy-set` keeps it. It backs nothing until `app-publish` installs Groceries,
	// whose settle then finds it backed.
	for (const [instance, command, mode] of P7_AUTONOMY) {
		const rowId = `workspace/-/${instance}/${command}`;
		await seeded.store.create(AUTONOMY_TABLE, {
			id: `personal/${rowId}`,
			rowId,
			workspace: 'personal',
			level: 'workspace',
			instance,
			command,
			app: `plugin:${GROCERIES.instance}`,
			mode,
			updatedAt: 3,
			updatedBy: GROCERIES.owner,
		} as never);
	}
	return seeded;
}

export const SEEDS: Readonly<Record<string, () => Promise<SeededKernel>>> = Object.freeze({
	'p4-base': p4Base,
	'p5-base': () => p5Base({ provider: true }),
	'p5-no-provider': () => p5Base({ provider: false }),
	'p5-two-mounts': () => p5Base({ provider: true, mailfixb: true }),
	'p7-base': p7Base,
	'p7-events': () => p7Overlay('p7-events'),
	'p7-team': () => p7Team('p7-team'),
	'p7-team-approved': () => p7Team('p7-team-approved'),
	'p7-team-installed': () => p7Team('p7-team-installed'),
	'p7-doctype': () => p7Overlay('p7-doctype'),
	'p7-affordance': () => p7Affordance(),
	'f8-base': () => f8Base(P4_PERSON),
	'f8-hosted': () => f8Hosted(),
});

/**
 * `p7-affordance` from step 17 (13.3, 13.6): `p7-base` with Groceries written at revision 4, holding the four prompts
 * of `tests/affordance.json`, unchecked; the test provider answers its grading requests with the seed's script,
 * `grade-groceries`, one round per prompt.
 */
async function p7Affordance(): Promise<SeededKernel> {
	const seed = P7_SEEDS['p7-affordance'];
	const [draft] = seed?.drafts ?? [];
	if (!seed || !draft) throw new Error("No phase 7 seed 'p7-affordance'");
	const seeded = await p7Base({ ...(seed.scripts?.[0] ? { grade: seed.scripts[0] } : {}) });
	if (!seeded.store) throw new Error('p7-affordance: p7-base provided no store');
	const row = await seeded.store.get<StoredAppArtifactV1>(ARTIFACT_TABLE, draft.id);
	if (!row) throw new Error('p7-affordance: p7-base holds no Groceries');
	const { bundles: _bundles, remote: _remote, ...kept } = row;
	const { summary } = await runBatch(seeded.store, [
		{ op: 'remove', table: ARTIFACT_TABLE, id: draft.id },
		{
			op: 'put',
			table: ARTIFACT_TABLE,
			id: draft.id,
			data: {
				...kept,
				revision: draft.revision,
				files: { ...draft.files },
				draft: 'editing',
				check: null,
				updatedAt: new Date(4).toISOString(),
			},
		},
	]);
	if (summary.failed > 0) throw new Error('p7-affordance: the store refused revision 4');
	return seeded;
}

/**
 * A local seed of phase 7's milestone C over `p7-base` (its 13.6): each of its drafts written at its revision and checked,
 * then each it names published to its owner, so its version 1 is installed for them; and its deployment apps' actions
 * as read (`automationActions`, 13.2). Registered by the step that builds what the overlay declares: `p7-doctype` by
 * step 15, `p7-events` by step 16.
 */
export async function p7Overlay(name: string): Promise<SeededKernel> {
	const seed = P7_SEEDS[name];
	if (seed?.base !== 'p7-base') throw new Error(`No local phase 7 overlay '${name}'`);
	const overlay = Object.fromEntries(
		Object.entries(seed.automationActions ?? {}).map(([instance, actions]) => [
			instance,
			(manifest: ManifestV6) =>
				({
					...manifest,
					manifest_version: 5,
					ui: { ...manifest.ui, automations: { actions: [...actions] } },
				}) as ManifestV6,
		])
	);
	const seeded = await p7Base({ overlay });
	const { kernel } = seeded;
	for (const draft of seed.drafts) {
		const files: Record<string, string | null> = {};
		for (const [path, text] of Object.entries(draft.files))
			if (GROCERIES.files[path] !== text) files[path] = text;
		const written = await kernel.call('app-draft-write', {
			artifact: draft.id,
			expectedRevision: GROCERIES.revision,
			files,
		});
		const checked = await kernel.call<{ report?: { ok?: boolean } }>('app-check', {
			artifact: draft.id,
		});
		if (!written.success || checked.data?.report?.ok !== true)
			throw new Error(`${name}: ${JSON.stringify(written.error ?? checked.error ?? checked.data)}`);
	}
	for (const artifact of seed.publishedToSelf) {
		const revision = seed.drafts.find((draft) => draft.id === artifact)?.revision;
		const published = await kernel.call('app-publish', {
			artifact,
			revision,
			changelog: `${name}'s version.`,
		});
		if (!published.success) throw new Error(`${name}: ${JSON.stringify(published.error)}`);
	}
	return seeded;
}

/**
 * A hosted seed of phase 7's milestone B (its 10.9), from step 11: one server and a browser for each of its people, the
 * kernel a step with no `[person]` runs in being the owner's.
 */
async function p7Team(name: string): Promise<SeededKernel> {
	const seed = P7_SEEDS[name];
	if (!seed) throw new Error(`No phase 7 seed '${name}'`);
	const { confirmingInstalls, seedTeam } = await import('./team-harness.js');
	const harness = await seedTeam(seed);
	const owner = await harness.browser(seed.people?.[0]?.id ?? P7_OWNER);
	// A person confirms `app-install`'s grant review (10.7) at the palette, as the scenarios' destructive steps run.
	return {
		kernel: confirmingInstalls(owner.parts.kernel),
		journal: owner.journal,
		store: owner.store,
		async person(short) {
			const browser = await harness.browser(`mock-user-${short}@example.com`);
			await browser.focus();
			return confirmingInstalls(browser.parts.kernel);
		},
		dispose: () => harness.dispose(),
	};
}
