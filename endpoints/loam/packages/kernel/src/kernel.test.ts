import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { type JournalEntry, MemoryJournalSink } from '@lushly-dev/afd-core';
import { defineCommand, success, type ZodCommandDefinition } from '@lushly-dev/afd-server/define';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { COPILOT_QUERIES } from './copilot/commands.js';
import { LoamKernelError } from './errors.js';
import { journalsCommand } from './journal-redact.js';
import {
	COMMAND_NAME_SUGGESTION,
	createKernel,
	createKernelParts,
	kernelJournalOptions,
	redactJournalRecord,
} from './kernel.js';
import { SHELL_KEY_ACTIONS } from './keybindings.js';
import { createDefaultLayout, type LayoutStateV0 } from './layout.js';
import { SHELL_COMMAND_NAMES } from './shell-command-names.js';
import { createFixedEnvironment, createSteppingClock } from './testing.js';
import type { KernelEvent, KernelOptions, LoamKernel } from './types.js';

const kernels: LoamKernel[] = [];

afterEach(async () => {
	await Promise.all(kernels.splice(0).map((kernel) => kernel.dispose()));
});

function options(overrides: Partial<KernelOptions> = {}): KernelOptions {
	return {
		store: new MemoryAdapter(),
		storeKind: 'memory',
		journal: new MemoryJournalSink(),
		auth: new MockAuthAdapter(),
		environment: createFixedEnvironment(),
		host: 'test',
		clock: createSteppingClock(),
		...overrides,
	};
}

async function kernel(overrides: Partial<KernelOptions> = {}) {
	const opts = options(overrides);
	const created = await createKernel(opts);
	kernels.push(created);
	return { kernel: created, journal: opts.journal as MemoryJournalSink, opts };
}

function command(name: string, extra: Record<string, unknown> = {}): ZodCommandDefinition {
	return defineCommand({
		name,
		description: `The ${name} command`,
		input: z.object({}),
		async handler() {
			return success({ ran: name });
		},
		...extra,
	}) as unknown as ZodCommandDefinition;
}

describe('P2-E13: E8: the kernel refuses a bad name', () => {
	it('rejects createKernel({ commands: [doThing] }) with COMMAND_NAME_INVALID', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const doThing = command('doThing');
		warn.mockRestore();
		const error = await createKernel(options({ commands: [doThing] })).catch(
			(caught: unknown) => caught
		);
		expect(error).toBeInstanceOf(LoamKernelError);
		const refusal = error as LoamKernelError;
		expect(refusal.code).toBe('COMMAND_NAME_INVALID');
		expect(refusal.suggestion).toBe(COMMAND_NAME_SUGGESTION);
		expect(refusal.suggestion).toBe('Rename it domain-action, e.g. reports-create');
		expect(refusal.details?.name).toBe('doThing');
		expect(String(refusal.details?.reason)).toContain('kebab-case');
		expect(refusal.message).toContain('doThing');
	});

	it.each(['reports', 'Reports-create', 'reports_create', ''])('refuses %j', async (name) => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const bad = command(name);
		warn.mockRestore();
		await expect(createKernel(options({ commands: [bad] }))).rejects.toMatchObject({
			code: 'COMMAND_NAME_INVALID',
		});
	});

	it('refuses a name given twice, including a shell name', async () => {
		await expect(
			createKernel(options({ commands: [command('layout-get')] }))
		).rejects.toMatchObject({ code: 'COMMAND_NAME_DUPLICATE', details: { name: 'layout-get' } });
	});

	it('accepts good extra names and runs them signed out', async () => {
		const { kernel: k } = await kernel({ commands: [command('reports-create')] });
		const result = await k.agent.call('reports-create');
		expect(result).toMatchObject({ success: true, data: { ran: 'reports-create' } });
	});
});

describe('registries and exposure', () => {
	it('lists every shell command on both interfaces, in order', async () => {
		const { kernel: k } = await kernel();
		expect(k.listCommands().map((summary) => summary.name)).toEqual([...SHELL_COMMAND_NAMES]);
		// The copilot's queries are the palette's alone (phase 5 specification, 3.5), and a person signs in:
		// afd-auth keeps `auth-sign-in` off the agent surface. `event-ack` is an app's call alone (phase 7's 13.4).
		expect(k.agent.listCommands().map((summary) => summary.name)).toEqual(
			SHELL_COMMAND_NAMES.filter(
				(name) =>
					!(COPILOT_QUERIES as readonly string[]).includes(name) &&
					!SHELL_KEY_ACTIONS.some((action) => action === name) &&
					name !== 'auth-sign-in' &&
					name !== 'event-ack' &&
					// An app's port alone lists its waiting confirmations (D237, #4358).
					name !== 'confirmation-list'
			)
		);
	});

	it('keeps shell key actions and local backup commands off MCP', async () => {
		const parts = await createKernelParts(
			options({
				localWorkspace: {
					persistence: Promise.resolve('persistent'),
					snapshot: async () => [],
					save() {},
				},
			})
		);
		kernels.push(parts.kernel);
		const palette = parts.kernel.listCommands().map(({ name }) => name);
		const mcp = parts.mcpOptions()?.commands.map(({ name }) => name);
		expect(mcp).toBeDefined();
		for (const name of [...SHELL_KEY_ACTIONS, 'storage-persistence-get', 'workspace-export']) {
			expect(palette).toContain(name);
			expect(mcp).not.toContain(name);
		}
	});

	it('flushes pending view-state and event projections before workspace-export snapshots (#3617)', async () => {
		const store = new MemoryAdapter();
		const realBatch = store.batchTyped.bind(store);
		let holdProjection = false;
		let releaseProjection!: () => void;
		let projectionBlocked!: () => void;
		const blocked = new Promise<void>((resolve) => {
			projectionBlocked = resolve;
		});
		store.batchTyped = async (ops) => {
			if (holdProjection && ops.some((op) => op.table === 'event_meta')) {
				holdProjection = false;
				projectionBlocked();
				await new Promise<void>((resolve) => {
					releaseProjection = resolve;
				});
			}
			return realBatch(ops);
		};
		const exported: {
			started: boolean;
			meta: { lastProjectedJournalSeq?: number } | null;
			layout: { value?: LayoutStateV0 } | null;
		} = {
			started: false,
			meta: null,
			layout: null,
		};
		const { kernel: k, journal } = await kernel({
			store,
			localWorkspace: {
				persistence: Promise.resolve('persistent'),
				async snapshot() {
					exported.started = true;
					exported.meta = await store.get('event_meta', 'personal');
					exported.layout = await store.get('settings', 'loam.layout');
					return [];
				},
				save() {},
			},
		});

		expect((await k.call('layout-set', { sidebar: { open: false } })).success).toBe(true);
		holdProjection = true;
		expect((await k.call('shell-info-get')).success).toBe(true);
		await blocked;

		const exporting = k.call('workspace-export');
		// Wait a real turn while event_meta projection is held so export would already have run
		// with the stale lastProjectedJournalSeq if bus.catchUp() were not awaited.
		await new Promise((resolve) => setTimeout(resolve, 25));
		expect(exported.started).toBe(false);

		releaseProjection();
		expect((await exporting).success).toBe(true);
		const lastSeq = (await journal.read()).at(-1)?.seq;
		expect(lastSeq).toBeGreaterThan(0);
		expect(exported.meta?.lastProjectedJournalSeq).toBe(lastSeq);
		expect(exported.layout?.value?.sidebar.open).toBe(false);
		expect(await store.get('event_meta', 'personal')).toEqual(exported.meta);
	});

	it('fails workspace-export with WORKSPACE_EXPORT_FAILED if catching up projections fails (#3617)', async () => {
		const store = new MemoryAdapter();
		const realBatch = store.batchTyped.bind(store);
		let failProjection = false;
		store.batchTyped = async (ops) => {
			if (failProjection && ops.some((op) => op.table === 'event_meta')) {
				throw new Error('projection write failed');
			}
			return realBatch(ops);
		};
		let exportCalled = false;
		const { kernel: k } = await kernel({
			store,
			localWorkspace: {
				persistence: Promise.resolve('persistent'),
				async snapshot() {
					exportCalled = true;
					return [];
				},
				save() {},
			},
		});

		failProjection = true;
		expect((await k.call('shell-info-get')).success).toBe(true);
		const result = await k.call('workspace-export');
		expect(result.success).toBe(false);
		expect(result.error?.code).toBe('WORKSPACE_EXPORT_FAILED');
		expect(result.error?.retryable).toBe(true);
		expect(exportCalled).toBe(false);
	});

	it('fails workspace-export with WORKSPACE_EXPORT_FAILED if flushing view-state reports failures (#3617)', async () => {
		const store = new MemoryAdapter();
		const realBatch = store.batch.bind(store);
		const realBatchTyped = store.batchTyped.bind(store);
		const realCreate = store.create.bind(store);
		const realUpdate = store.update.bind(store);
		let failSettingsWrite = false;
		store.batch = async (ops) => {
			if (failSettingsWrite && ops.some((op) => op.path.startsWith('/settings'))) {
				throw new Error('settings batch failed');
			}
			return realBatch(ops);
		};
		store.batchTyped = async (ops) => {
			if (failSettingsWrite && ops.some((op) => op.table === 'settings')) {
				throw new Error('settings batch failed');
			}
			return realBatchTyped(ops);
		};
		store.create = async (collection, data) => {
			if (failSettingsWrite && collection === 'settings') {
				throw new Error('settings create failed');
			}
			return realCreate(collection, data);
		};
		store.update = async (collection, id, data) => {
			if (failSettingsWrite && collection === 'settings') {
				throw new Error('settings update failed');
			}
			return realUpdate(collection, id, data);
		};
		let exportCalled = false;
		const { kernel: k } = await kernel({
			store,
			localWorkspace: {
				persistence: Promise.resolve('persistent'),
				async snapshot() {
					exportCalled = true;
					return [];
				},
				save() {},
			},
		});

		failSettingsWrite = true;
		expect((await k.call('layout-set', { sidebar: { open: false } })).success).toBe(true);
		const result = await k.call('workspace-export');
		expect(result.success).toBe(false);
		expect(result.error?.code).toBe('WORKSPACE_EXPORT_FAILED');
		expect(result.error?.retryable).toBe(true);
		expect(exportCalled).toBe(false);
	});

	it('summarizes needsInput, mutation, title and keybinding', async () => {
		const { kernel: k } = await kernel();
		const byName = new Map(k.listCommands().map((summary) => [summary.name, summary]));
		expect(byName.get('palette-open')).toEqual({
			name: 'palette-open',
			title: 'Open the command palette',
			description: 'Open the command palette, optionally with a query',
			mutation: false,
			needsInput: false,
			keybinding: 'Mod+K',
		});
		expect(byName.get('layout-set')).toMatchObject({ mutation: true, needsInput: false });
		expect(byName.get('layout-set')?.keybinding).toBeUndefined();
		expect(byName.get('palette-search')?.needsInput).toBe(true);
		expect(byName.get('view-state-get')?.needsInput).toBe(true);
		expect(byName.get('auth-sign-in')?.needsInput).toBe(true);
		expect(byName.get('auth-sign-out')?.needsInput).toBe(false);
		expect(byName.get('layout-get')?.title).toBeUndefined();
	});

	it('keeps an extra command to the interfaces it is exposed to', async () => {
		const { kernel: k } = await kernel({
			commands: [command('reports-sync', { expose: { palette: false, agent: true } })],
		});
		expect(k.listCommands().some((summary) => summary.name === 'reports-sync')).toBe(false);
		expect(k.agent.listCommands().some((summary) => summary.name === 'reports-sync')).toBe(true);
		expect((await k.call('reports-sync')).error?.code).toBe('COMMAND_NOT_EXPOSED');
	});

	it('returns COMMAND_NOT_FOUND for an unknown name, with a mutation-free event', async () => {
		const { kernel: k } = await kernel();
		const events: KernelEvent[] = [];
		k.subscribe((event) => events.push(event));
		expect((await k.call('nothing-here')).error?.code).toBe('COMMAND_NOT_FOUND');
		expect(events).toEqual([
			{ command: 'nothing-here', interface: 'palette', success: false, mutation: false },
		]);
	});

	it('reports shell info echoing the options', async () => {
		const { kernel: k } = await kernel({ host: 'browser', storeKind: 'indexeddb' });
		// Kernel interface version 3 (phase 3 specification, 12): the identity, `local` with no `[identity]`.
		expect((await k.call('shell-info-get')).data).toEqual({
			kernelInterface: 8,
			layoutState: 0,
			storeInterface: 1,
			tokenContract: 1,
			manifestVersion: 4,
			appProtocol: 1,
			surfaceCatalog: 1,
			compositionLibrary: 1,
			sdk: 1,
			host: 'browser',
			store: 'indexeddb',
			identity: { mode: 'local', organization: null },
		});
		expect(k.version).toBe(8);
	});
});

describe('the journal', () => {
	it('gives both registries one sequence, and events carry seq', async () => {
		const { kernel: k, journal } = await kernel();
		const scope = { workspace: 'personal' };
		const events: KernelEvent[] = [];
		const unsubscribe = k.subscribe((event) => events.push(event));
		await k.call('layout-set', { sidebar: { open: false } });
		await k.agent.call('layout-get');
		await k.call('palette-search', { query: 'layout' });
		await k.agent.call('layout-set', { sidebar: { width: 9 } });
		unsubscribe();
		await k.call('layout-get');
		expect(events).toEqual([
			{ command: 'layout-set', interface: 'palette', success: true, mutation: true, seq: 1, scope },
			{ command: 'layout-get', interface: 'agent', success: true, mutation: false, seq: 2, scope },
			{ command: 'palette-search', interface: 'palette', success: true, mutation: false, scope },
			{ command: 'layout-set', interface: 'agent', success: false, mutation: true, seq: 3, scope },
		]);
		const entries = await journal.read();
		expect(
			entries.map((entry) => [entry.seq, entry.command, entry.contextDigest.interface])
		).toEqual([
			[1, 'layout-set', 'palette'],
			[2, 'layout-get', 'agent'],
			[3, 'layout-set', 'agent'],
			[4, 'layout-get', 'palette'],
		]);
	});

	it('does not journal input-schema failures, which change nothing', async () => {
		const { kernel: k, journal } = await kernel();
		const result = await k.call('layout-set', { sidebar: { width: 'wide' } });
		expect(result.error?.code).toBe('VALIDATION_ERROR');
		expect(await journal.read()).toEqual([]);
	});

	it('P3-E15: journals sign-in without the password, and the next entry carries the actor', async () => {
		const { kernel: k, journal } = await kernel();
		const signedIn = await k.call('auth-sign-in', {
			method: 'credentials',
			email: 'person@example.com',
			password: 'hunter2',
		});
		expect(signedIn.success).toBe(true);
		await k.call('layout-get');
		const [signIn, next] = await journal.read();
		expect(signIn?.command).toBe('auth-sign-in');
		expect(signIn?.input).toEqual({ method: 'credentials', email: 'person@example.com' });
		expect(JSON.stringify(signIn)).not.toContain('hunter2');
		// D184: human journal entries carry an opaque id, never a mutable display name.
		expect(next?.actor).toMatchObject({ kind: 'human' });
		expect(typeof next?.actor?.id).toBe('string');
		expect(next?.actor && 'label' in next.actor).toBe(false);
		expect((await k.call('auth-session-get')).data).toMatchObject({ status: 'authenticated' });
		expect((await k.call('auth-sign-out')).success).toBe(true);
	});

	it('D184: strips human actor.label from journal records while preserving agent actor.label', () => {
		const base = {
			timestamp: '2026-01-01T00:00:00.000Z',
			contextDigest: { hash: 'sha256:0' },
			command: 'layout-get',
			input: {},
			result: { success: true },
			durationMs: 0,
		};
		const human = {
			...base,
			actor: { kind: 'human' as const, id: 'usr_abc', label: 'Alice Smith' },
		};
		const redactedHuman = redactJournalRecord(human);
		expect(redactedHuman.actor).toEqual({ kind: 'human', id: 'usr_abc' });
		expect(JSON.stringify(redactedHuman)).not.toContain('Alice Smith');
		// Original record is untouched.
		expect(human.actor.label).toBe('Alice Smith');

		const agent = {
			...base,
			actor: { kind: 'agent' as const, id: 'agt_123', label: 'Reviewer' },
		};
		expect(redactJournalRecord(agent)).toBe(agent);
	});

	it('runs every shell command signed out', async () => {
		const { kernel: k } = await kernel();
		for (const name of ['layout-get', 'appearance-get', 'palette-open', 'shell-info-get']) {
			expect((await k.call(name)).success).toBe(true);
		}
	});

	it('redacts only auth-sign-in passwords', () => {
		const base = {
			timestamp: '2026-01-01T00:00:00.000Z',
			contextDigest: { hash: 'sha256:0' },
			result: { success: true },
			durationMs: 0,
		};
		const other = { ...base, command: 'reports-create', input: { password: 'x' } };
		expect(redactJournalRecord(other)).toBe(other);
		const noPassword = { ...base, command: 'auth-sign-in', input: { email: 'a@b.c' } };
		expect(redactJournalRecord(noPassword)).toBe(noPassword);
		const nullInput = { ...base, command: 'auth-sign-in', input: null };
		expect(redactJournalRecord(nullInput)).toBe(nullInput);
		// A `secret` command with no rule for its secret keeps its entry, but neither input nor result.
		const secret = {
			...base,
			command: 'vault-unlock',
			input: { passphrase: 'x' },
			result: { success: true, data: { key: 'k' } },
		};
		expect(redactJournalRecord(secret, false, true)).toMatchObject({
			input: {},
			result: { success: true },
			lossy: true,
		});
		expect(JSON.stringify(redactJournalRecord(secret, false, true))).not.toMatch(/passphrase|"k"/);
	});

	it("journals a single sign-on redirect's authorize URL without its query (#2786)", () => {
		const url =
			'https://idp.example.com/oauth2/authorize?client_id=loam&state=st4te-n0nce&code_challenge=ch4llenge#frag';
		const record = {
			timestamp: '2026-01-01T00:00:00.000Z',
			contextDigest: { hash: 'sha256:0' },
			durationMs: 0,
			command: 'auth-sign-in',
			input: { method: 'oauth', provider: 'acme' },
			result: {
				success: true,
				warnings: [
					{ code: 'OTHER', message: 'kept', details: { url } },
					{ code: 'SIGN_IN_REDIRECT', message: 'continues', severity: 'info', details: { url } },
				],
			},
		};
		const clean = redactJournalRecord(record as never) as unknown as typeof record;
		expect(clean.result.warnings[1]).toEqual({
			code: 'SIGN_IN_REDIRECT',
			message: 'continues',
			severity: 'info',
			details: { url: 'https://idp.example.com/oauth2/authorize' },
		});
		// Only the redirect's URL is cut; the record keeps its input, and the original is not changed.
		expect(clean.result.warnings[0]).toEqual(record.result.warnings[0]);
		expect(clean.input).toEqual(record.input);
		expect(record.result.warnings[1]?.details.url).toBe(url);
		const unparsed = {
			...record,
			result: {
				success: true,
				warnings: [
					{ code: 'SIGN_IN_REDIRECT', message: '', details: { url: 'not a url?state=x' } },
				],
			},
		};
		const withheld = redactJournalRecord(unparsed as never) as unknown as typeof record;
		expect(withheld.result.warnings[0]?.details.url).toBe('withheld');
		// A scheme other than http or https keeps nothing either: `data:` holds its whole text in its path.
		const data = {
			...record,
			result: {
				success: true,
				warnings: [
					{ code: 'SIGN_IN_REDIRECT', message: '', details: { url: 'data:text/plain,state=x' } },
				],
			},
		};
		const dataCut = redactJournalRecord(data as never) as unknown as typeof record;
		expect(dataCut.result.warnings[0]?.details.url).toBe('withheld');
		// A null warning is passed over, not thrown on.
		const nulled = { ...record, result: { success: true, warnings: [null] } };
		expect(redactJournalRecord(nulled as never)).toBe(nulled);
		// A redirect with no URL, and any other command's warning, stay as they were.
		const bare = {
			...record,
			result: { success: true, warnings: [{ code: 'SIGN_IN_REDIRECT', message: '' }] },
		};
		expect(redactJournalRecord(bare as never)).toBe(bare);
		const other = { ...record, command: 'reports-create' };
		expect(redactJournalRecord(other as never)).toBe(other);
	});

	it('P3-E15: a real single sign-on auth-sign-in answers the whole authorize URL and journals it cut (#2786)', async () => {
		const url =
			'https://idp.example.com/oauth2/authorize?state=st4te-n0nce&code_challenge=ch4llenge';
		class RedirectingMock extends MockAuthAdapter {
			override async signIn(options: Parameters<MockAuthAdapter['signIn']>[0]) {
				if (options.method === 'oauth') return { kind: 'redirect' as const, url };
				return super.signIn(options);
			}
		}
		const { kernel: k, journal } = await kernel({ auth: new RedirectingMock() });
		const answer = await k.call('auth-sign-in', { method: 'oauth', provider: 'acme' });
		expect(answer.success).toBe(true);
		const live = answer.warnings?.find((warning) => warning.code === 'SIGN_IN_REDIRECT');
		expect(live?.details).toEqual({ url });
		const entry = (await journal.read()).find((each) => each.command === 'auth-sign-in');
		const kept = (entry?.result as { warnings?: { code: string; details?: unknown }[] } | undefined)
			?.warnings;
		expect(kept?.find((warning) => warning.code === 'SIGN_IN_REDIRECT')?.details).toEqual({
			url: 'https://idp.example.com/oauth2/authorize',
		});
		expect(JSON.stringify(entry)).not.toMatch(/st4te-n0nce|ch4llenge/);
	});

	it('records failures and filters unjournaled commands and standalone notification-list', () => {
		const journalOptions = kernelJournalOptions();
		expect(journalOptions.recordFailures).toBe(true);
		expect(journalOptions.filter?.('palette-search')).toBe(false);
		expect(journalOptions.filter?.('notification-list')).toBe(false);
		expect(journalOptions.filter?.('auth-sign-in')).toBe(true);
		expect(journalOptions.filter?.('layout-set')).toBe(true);
	});

	it('filters notification-list per caller: unjournaled for the shell, journaled for agents and apps (#2105)', () => {
		expect(journalsCommand('notification-list')).toBe(false);
		expect(journalsCommand('notification-list', { interface: 'palette' })).toBe(false);
		expect(
			journalsCommand('notification-list', { interface: 'palette', actor: { kind: 'user' } })
		).toBe(false);
		expect(journalsCommand('notification-list', { interface: 'agent' })).toBe(true);
		expect(journalsCommand('notification-list', { interface: 'mcp' })).toBe(true);
		expect(
			journalsCommand('notification-list', { interface: 'palette', actor: { kind: 'agent' } })
		).toBe(true);
		expect(journalsCommand('notification-list', { interface: 'palette', caller: 'hello' })).toBe(
			true
		);
		expect(journalsCommand('palette-search', { interface: 'agent' })).toBe(false);
		expect(journalsCommand('scope-get', { interface: 'palette', caller: 'hello' })).toBe(false);
	});

	it('passes an abort signal to the call', async () => {
		const seen: unknown[] = [];
		const watch = defineCommand({
			name: 'signal-watch',
			description: 'Report the signal',
			input: z.object({}),
			async handler(_input, context) {
				seen.push(context.signal);
				return success(null);
			},
		}) as unknown as ZodCommandDefinition;
		const { kernel: k } = await kernel({ commands: [watch] });
		const controller = new AbortController();
		await k.call('signal-watch', {}, { signal: controller.signal });
		await k.call('signal-watch');
		expect(seen).toEqual([controller.signal, undefined]);
	});

	it('keeps a throwing listener from changing the result or the other listeners', async () => {
		const { kernel: k } = await kernel();
		const events: KernelEvent[] = [];
		const reportError = vi.fn();
		vi.stubGlobal('reportError', reportError);
		try {
			k.subscribe(() => {
				throw new Error('listener');
			});
			k.subscribe((event) => events.push(event));
			expect((await k.call('layout-get')).success).toBe(true);
		} finally {
			vi.unstubAllGlobals();
		}
		expect(events).toHaveLength(1);
		expect(reportError).toHaveBeenCalledWith(expect.objectContaining({ message: 'listener' }));
	});
});

describe('P2-E13: E1 (kernel unit): every layout change goes through the shared validator', () => {
	it('refuses view-state-set with an out-of-range width, and journals the refusal', async () => {
		const { kernel: k, journal } = await kernel();
		const result = await k.agent.call('view-state-set', {
			id: 'loam.layout',
			state: { sidebar: { width: 4000 } },
		});
		expect(result.success).toBe(false);
		expect(result.error).toMatchObject({
			code: 'VALIDATION_ERROR',
			details: { field: 'sidebar.width', min: 200, max: 480, value: 4000 },
		});
		expect(result.error?.message).toContain('from 200 to 480');
		expect(result.error?.suggestion).toBeTruthy();
		expect((await k.call<LayoutStateV0>('layout-get')).data).toEqual(createDefaultLayout());
		const entries = await journal.read();
		expect(entries).toHaveLength(2);
		expect(entries[0]).toMatchObject({ command: 'view-state-set', result: { success: false } });
	});

	it('refuses an incomplete or invalid replacement through view-state-set', async () => {
		const { kernel: k } = await kernel();
		const incomplete = await k.agent.call('view-state-set', {
			id: 'loam.layout',
			state: { version: 0, sidebar: { open: true, width: 300 } },
			replace: true,
		});
		expect(incomplete.error).toMatchObject({
			code: 'VALIDATION_ERROR',
			details: { field: 'inspector.open' },
		});
		const appearance = await k.call('view-state-set', {
			// The person's: an agent's write of the appearance asks first (phase 5's 6.1).
			id: 'loam.appearance',
			state: { theme: 'dark' },
			replace: true,
		});
		expect(appearance.error).toMatchObject({
			code: 'VALIDATION_ERROR',
			details: { field: 'density' },
		});
	});

	it('applies a valid view-state-set, which layout-get then returns, with an exact undo', async () => {
		const { kernel: k } = await kernel();
		const result = await k.agent.call<{ state: LayoutStateV0 }>('view-state-set', {
			id: 'loam.layout',
			state: { panel: { open: true } },
		});
		expect(result.success).toBe(true);
		const layout = (await k.call<LayoutStateV0>('layout-get')).data;
		expect(layout?.panel.open).toBe(true);
		expect((await k.call('view-state-get', { id: 'loam.layout' })).data).toEqual({
			id: 'loam.layout',
			state: layout,
		});
		expect(result.undoCommand).toBe('view-state-set');
		await k.call('view-state-set', result.undoArgs);
		expect((await k.call<LayoutStateV0>('layout-get')).data).toEqual(createDefaultLayout());
	});

	it('leaves other view-state ids to the package', async () => {
		const { kernel: k } = await kernel();
		expect((await k.call('view-state-set', { id: 'nope', state: {} })).error?.code).toBe(
			'VIEW_STATE_NOT_FOUND'
		);
		// `loam.layout`, `loam.layout.~projects` (phase 2 specification, 7.7), `loam.layout.~documents` (5.1),
		// `loam.appearance`, `loam.apps`, `loam.scope`, and the active scope's `loam.editor`, which stage B
		// registers (documents specification, 6). A person's `loam.new.recent~<actor>` registers on their first
		// use of New (7).
		expect((await k.call<{ total: number }>('view-state-list')).data?.total).toBe(7);
	});

	it('sets, refuses and undoes with layout-set', async () => {
		const { kernel: k } = await kernel();
		const set = await k.call<LayoutStateV0>('layout-set', {
			sidebar: { width: 300 },
			panel: { open: true, height: 500 },
		});
		expect(set.data).toMatchObject({
			sidebar: { open: true, width: 300 },
			panel: { open: true, height: 500 },
		});
		expect(set.undoCommand).toBe('layout-set');
		expect(set.undoArgs).toEqual({ sidebar: { width: 260 }, panel: { open: false, height: 240 } });

		const refused = await k.call('layout-set', { panel: { height: 119 } });
		expect(refused.error).toMatchObject({
			code: 'VALIDATION_ERROR',
			details: { field: 'panel.height', min: 120, value: 119 },
		});
		expect(refused.error?.message).toContain('120 or more');

		await k.call('layout-set', set.undoArgs);
		expect((await k.call<LayoutStateV0>('layout-get')).data).toEqual(createDefaultLayout());
	});

	it('resets the layout, with an undo to the previous state', async () => {
		const { kernel: k } = await kernel();
		await k.call('layout-set', { inspector: { open: true, width: 400 }, compact: { sheet: true } });
		const reset = await k.call<LayoutStateV0>('layout-reset');
		expect(reset.data).toEqual(createDefaultLayout());
		expect(reset.undoCommand).toBe('layout-set');
		await k.call('layout-set', reset.undoArgs);
		const layout = (await k.call<LayoutStateV0>('layout-get')).data;
		expect(layout?.inspector).toEqual({ open: true, width: 400 });
		expect(layout?.compact.sheet).toBe(true);
	});
});

describe('appearance', () => {
	it('resolves system from the environment and sets theme and density with undo', async () => {
		const { kernel: k } = await kernel({
			environment: createFixedEnvironment(['(prefers-color-scheme: dark)']),
		});
		expect((await k.call('appearance-get')).data).toEqual({
			theme: 'system',
			density: 'comfortable',
			resolved: 'dark',
		});
		const set = await k.call('appearance-set', { theme: 'high-contrast' });
		expect(set.data).toEqual({
			theme: 'high-contrast',
			density: 'comfortable',
			resolved: 'high-contrast',
		});
		expect(set.undoCommand).toBe('appearance-set');
		expect(set.undoArgs).toEqual({ theme: 'system' });
		const density = await k.call('appearance-set', { density: 'compact' });
		expect(density.undoArgs).toEqual({ density: 'comfortable' });
		expect((await k.call('appearance-set', { theme: 'sepia' })).error?.code).toBe(
			'VALIDATION_ERROR'
		);
	});

	it('refuses an invalid appearance through view-state-set', async () => {
		const { kernel: k } = await kernel();
		const result = await k.call('view-state-set', {
			// The person's: an agent's write of the appearance asks first (phase 5's 6.1).
			id: 'loam.appearance',
			state: { density: 'tiny' },
		});
		expect(result.error).toMatchObject({ code: 'VALIDATION_ERROR', details: { field: 'density' } });
	});
});

describe('the palette commands', () => {
	it('opens and closes, and searches the palette registry', async () => {
		const { kernel: k } = await kernel({ commands: [command('reports-create')] });
		expect((await k.call('palette-open', { query: 'x' })).data).toEqual({ open: true });
		expect((await k.call('palette-close')).data).toEqual({ open: false });
		const search = await k.call<{ items: { name: string; field: string }[] }>('palette-search', {
			query: 'layset',
		});
		expect(search.data?.items[0]).toMatchObject({ name: 'layout-set', field: 'name' });
		const reports = await k.call<{ items: { name: string }[] }>('palette-search', {
			query: 'reports',
		});
		expect(reports.data?.items.map((item) => item.name)).toContain('reports-create');
		const limited = await k.call<{ items: unknown[] }>('palette-search', { query: '', limit: 3 });
		expect(limited.data?.items).toHaveLength(3);
		const all = await k.call<{ items: unknown[] }>('palette-search', { query: '' });
		expect(all.data?.items).toHaveLength(20);
		expect((await k.call('palette-search', { query: 'a', limit: 51 })).error?.code).toBe(
			'VALIDATION_ERROR'
		);
	});
});

describe('boot and persistence', () => {
	it('hydrates the layout and appearance from the store before resolving', async () => {
		const store = new MemoryAdapter();
		const first = await kernel({ store });
		await first.kernel.call('layout-set', { sidebar: { width: 222 }, inspector: { open: true } });
		await first.kernel.call('appearance-set', { theme: 'dark' });
		await first.kernel.dispose();

		const second = await kernel({ store });
		expect((await second.kernel.call<LayoutStateV0>('layout-get')).data).toMatchObject({
			sidebar: { width: 222 },
			inspector: { open: true },
		});
		expect((await second.kernel.call('appearance-get')).data).toMatchObject({ theme: 'dark' });
	});

	it('ignores an invalid persisted record and keeps the defaults', async () => {
		const store = new MemoryAdapter();
		await store.create('settings', {
			id: 'loam.layout',
			category: 'view-state',
			value: { version: 0, sidebar: { width: 5000 } },
			updatedAt: '2026-01-01T00:00:00.000Z',
		});
		await store.create('settings', {
			id: 'loam.appearance',
			category: 'view-state',
			value: { theme: 'dark', density: 'compact' },
			updatedAt: '2026-01-01T00:00:00.000Z',
		});
		const { kernel: k } = await kernel({ store });
		expect((await k.call('layout-get')).data).toEqual(createDefaultLayout());
		expect((await k.call('appearance-get')).data).toMatchObject({
			theme: 'dark',
			density: 'compact',
		});
	});

	it('refuses calls after dispose, and disposes once', async () => {
		const { kernel: k } = await kernel();
		await k.dispose();
		await k.dispose();
		const result = await k.call('layout-get');
		expect(result.error?.code).toBe('KERNEL_DISPOSED');
		expect((await k.agent.call('layout-get')).error?.code).toBe('KERNEL_DISPOSED');
	});

	it('works with the system clock and random source', async () => {
		const { kernel: k, journal } = await kernel({ clock: undefined, random: Math.random });
		expect((await k.call('layout-get')).success).toBe(true);
		const [entry] = (await journal.read()) as JournalEntry[];
		expect(entry?.traceId).toMatch(/^loam-[0-9a-z]+-1$/);
	});
});

describe('review findings', () => {
	it.each([
		[{ constructor: { keys: 1 } }, false],
		[{ sidebar: { toString: 'x' } }, false],
		[{ sidebar: { hasOwnProperty: 3 } }, false],
		[{ ...createDefaultLayout(), constructor: { keys: 1 } }, true],
		[{ ...createDefaultLayout(), sidebar: { open: true, width: 300, valueOf: 1 } }, true],
	])(
		'refuses inherited and unknown keys through view-state-set: %j (replace %s)',
		async (state, replace) => {
			const { kernel: k } = await kernel();
			const keys = Object.keys;
			const result = await k.agent.call('view-state-set', { id: 'loam.layout', state, replace });
			expect(result.error?.code).toBe('VALIDATION_ERROR');
			expect(Object.keys).toBe(keys);
			expect(({} as Record<string, unknown>).toString).toBe(Object.prototype.toString);
			expect((await k.call('layout-get')).data).toEqual(createDefaultLayout());
		}
	);

	it('drops __proto__ in the input schema, so it changes nothing', async () => {
		const { kernel: k } = await kernel();
		const state = JSON.parse('{"__proto__":{"toString":7}}');
		expect((await k.agent.call('view-state-set', { id: 'loam.layout', state })).success).toBe(true);
		expect(({} as Record<string, unknown>).toString).toBe(Object.prototype.toString);
		expect((await k.call('layout-get')).data).toEqual(createDefaultLayout());
	});

	it('refuses inherited keys for the appearance as a validation error', async () => {
		const { kernel: k } = await kernel();
		const result = await k.call('view-state-set', {
			// The person's: an agent's write of the appearance asks first (phase 5's 6.1).
			id: 'loam.appearance',
			state: { constructor: 'dark' },
		});
		expect(result.error).toMatchObject({
			code: 'VALIDATION_ERROR',
			details: { field: 'constructor' },
		});
	});

	it('skips undefined optional fields in process', async () => {
		const { kernel: k } = await kernel();
		const result = await k.call<LayoutStateV0>('layout-set', {
			sidebar: { width: undefined, open: false },
		});
		expect(result.data?.sidebar).toEqual({ open: false, width: 260 });
	});

	it('gives concurrent calls on both interfaces distinct seqs', async () => {
		const { kernel: k } = await kernel();
		const events: KernelEvent[] = [];
		k.subscribe((event) => events.push(event));
		await Promise.all(
			Array.from({ length: 20 }, (_, i) =>
				(i % 2 === 0 ? k : k.agent).call('layout-set', { panel: { height: 200 + i } })
			)
		);
		expect(events.map((event) => event.seq).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual(
			Array.from({ length: 20 }, (_, i) => i + 1)
		);
	});

	it('reports a failed journal append and leaves the result and the event without seq', async () => {
		const reportError = vi.fn();
		vi.stubGlobal('reportError', reportError);
		try {
			const failing = {
				append: async () => {
					throw Object.assign(new Error('locked'), { code: 'JOURNAL_LOCKED' });
				},
				read: async () => [],
			};
			const { kernel: k } = await kernel({ journal: failing as never });
			const events: KernelEvent[] = [];
			k.subscribe((event) => events.push(event));
			expect((await k.call('layout-get')).success).toBe(true);
			expect(events[0]?.seq).toBeUndefined();
			expect(reportError).toHaveBeenCalledWith(expect.objectContaining({ message: 'locked' }));
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it('flushes the first change immediately and flushes repeated debounced writes on flush()', async () => {
		const store = new MemoryAdapter();
		const { kernel: k } = await kernel({ store });
		vi.useFakeTimers();
		try {
			await k.call('layout-set', { sidebar: { width: 333 } });
			await vi.advanceTimersByTimeAsync(0);
			const first = await store.list<{ id: string; value: LayoutStateV0 }>('settings');
			expect(first.data.find((record) => record.id === 'loam.layout')?.value.sidebar.width).toBe(
				333
			);
			// A repeated change inside the 300 ms debounce window stays pending until flush() or the timer.
			await k.call('layout-set', { sidebar: { width: 344 } });
			const pending = await store.list<{ id: string; value: LayoutStateV0 }>('settings');
			expect(pending.data.find((record) => record.id === 'loam.layout')?.value.sidebar.width).toBe(
				333
			);
			await k.flush();
			const { data } = await store.list<{ id: string; value: LayoutStateV0 }>('settings');
			expect(data.find((record) => record.id === 'loam.layout')?.value.sidebar.width).toBe(344);
		} finally {
			vi.useRealTimers();
			await k.dispose();
			await k.flush();
		}
	});
});
