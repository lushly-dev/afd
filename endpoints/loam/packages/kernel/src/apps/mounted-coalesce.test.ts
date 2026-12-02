/**
 * Regression test for #3861 review finding: on hosts with no `host.person` (principal-gated server
 * and local mode), concurrent refreshes from different actors (e.g. system `startInstances` with
 * `undefined` and a principal's `app-instance-refresh` with `'alice'`) must still coalesce onto
 * one discovery instead of aborting each other with `SESSION_CHANGED`.
 */

import type { ZodCommandDefinition } from '@lushly-dev/afd-server/define';
import type { ManifestV1 } from '@lushly-dev/loam-manifest';
import { describe, expect, it, vi } from 'vitest';
import { createFixturePorts } from '../testing.js';
import type { McpToolCallResult, MountTransport } from '../types.js';
import { createMountedHost } from './mounted.js';
import type { AppRecord } from './operations.js';
import type { AppsHost } from './types.js';

const umbelManifest = (): ManifestV1 =>
	({
		manifest_version: 1,
		protocol: 1,
		plugin: {
			id: 'umbel',
			title: 'Umbel',
			version: '0.1.0',
			description: 'An Umbel host, for coalescing tests.',
			kind: 'mounted',
			domains: ['umbel'],
		},
		mount: { prefix: 'umbel', transport: 'http' },
	}) as ManifestV1;

describe('mounted host refresh coalescing without host.person (#3861)', () => {
	it('coalesces concurrent refreshes across actors when host.person is undefined', async () => {
		let connects = 0;
		let release: (() => void) | undefined;
		let seenSignal: AbortSignal | undefined;
		const asResult = (body: unknown): McpToolCallResult => ({ structuredContent: body });
		const record = { instance: 'work', app: 'umbel', state: 'loading', commands: [] as string[] };
		const commands: ZodCommandDefinition[] = [];
		const host = {
			taken: new Set<string>(),
			setCommands() {},
			clock: () => 0,
			commandRows: () => [],
			runAs: async () => ({ success: true }),
			scope: {
				active: () => ({ workspace: 'personal' }),
				allows: () => true,
				projects: { get: () => undefined, all: () => [] },
				workspaceApps: { get: () => undefined },
			},
		};
		const mounted = createMountedHost({
			record: record as unknown as AppRecord,
			entry: {
				instance: 'work',
				app: 'umbel',
				package: 'apps/work/',
				prefix: 'work',
				audience: 'person',
				transport: 'http',
				route: 'mounts/work/mcp',
			} as never,
			manifest: umbelManifest() as never,
			host: host as unknown as AppsHost,
			ports: {
				...createFixturePorts({}),
				mountTransport: async (): Promise<MountTransport> => {
					connects++;
					return {
						connect: async () => ({ protocolVersion: '2025-11-25' }),
						listTools: () => Promise.reject(new Error('Discovery lists no tools')),
						async callTool(tool, args, signal) {
							if (tool === 'afd-help') {
								seenSignal = signal;
								await new Promise<void>((resolve, reject) => {
									release = resolve;
									signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
								});
								return asResult({
									success: true,
									data: {
										toolStrategy: 'hybrid',
										firstClassTools: [],
										commands: [{ name: 'ping' }],
									},
								});
							}
							if (tool === 'afd-detail') {
								const asked = (args as { command: string[] }).command;
								return asResult({
									success: true,
									data: asked.map((name) => ({
										name,
										found: true,
										callable: true,
										mutation: false,
										destructive: false,
									})),
								});
							}
							return asResult({ success: true, data: {} });
						},
						close: async () => {},
					};
				},
			},
			commands,
			owners: new Map(),
		});
		try {
			const systemRun = mounted.refresh(undefined);
			await vi.waitFor(() => expect(release).toBeDefined());
			const principalRun = mounted.refresh('alice');
			expect(seenSignal?.aborted).toBe(false);
			release?.();
			expect((await systemRun).success).toBe(true);
			expect((await principalRun).success).toBe(true);
			expect(connects).toBe(1);
		} finally {
			await mounted.dispose();
		}
	});
});
