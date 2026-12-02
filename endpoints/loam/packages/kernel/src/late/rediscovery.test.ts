/**
 * Regression test for #3834 review finding: a concurrent non-auth command finishing while
 * `auth-sign-in`'s `change(to)` is awaiting must not consume `rediscoverAfterAuth` before
 * `sessions.afterAuth()` has armed the membership read.
 */

import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { MemoryJournalSink } from '@lushly-dev/afd-core';
import type { ManifestV1, ProjectionV3 } from '@lushly-dev/loam-manifest';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { describe, expect, it, vi } from 'vitest';
import { createKernelParts } from '../kernel.js';
import { createFixedEnvironment, createFixturePorts } from '../testing.js';
import type { AppInstance, KernelPorts, McpToolCallResult, MountTransport } from '../types.js';

const umbelManifest = (): ManifestV1 =>
	({
		manifest_version: 1,
		protocol: 1,
		plugin: {
			id: 'umbel',
			title: 'Umbel',
			version: '0.1.0',
			description: 'An Umbel host, for rediscovery tests.',
			kind: 'mounted',
			domains: ['umbel'],
		},
		mount: { prefix: 'umbel', transport: 'http' },
	}) as ManifestV1;

function singleCommandTransport(name: string): MountTransport {
	const asResult = (body: unknown): McpToolCallResult => ({ structuredContent: body });
	return {
		connect: async () => ({ protocolVersion: '2025-11-25' }),
		listTools: () => Promise.reject(new Error('Discovery lists no tools')),
		async callTool(tool, args) {
			if (tool === 'afd-help') {
				return asResult({
					success: true,
					data: { toolStrategy: 'hybrid', firstClassTools: [], commands: [{ name }] },
				});
			}
			if (tool === 'afd-detail') {
				const asked = (args as { command: string[] }).command;
				return asResult({
					success: true,
					data: asked.map((command) => ({
						name: command,
						found: true,
						callable: true,
						mutation: false,
						destructive: false,
					})),
				});
			}
			return asResult({ success: true, data: { tool, args } });
		},
		close: async () => {},
	};
}

describe('rediscoverAfterAuth command gating (#3834)', () => {
	it('does not let a concurrent command during auth-sign-in consume rediscoverAfterAuth before membership is armed', async () => {
		const alice = 'mock-user-alice@acme.example';
		const auth = new MockAuthAdapter();
		const asked: Array<string | undefined> = [];
		const currentPerson = () => {
			const state = auth.getSession();
			return state.status === 'authenticated' ? state.user.id : undefined;
		};
		const store = new MemoryAdapter();
		const realGet = store.get.bind(store);
		let armed = false;
		let releaseHydrate: (() => void) | undefined;
		vi.spyOn(store, 'get').mockImplementation(async (...args) => {
			if (armed && !releaseHydrate) {
				await new Promise<void>((resolve) => {
					releaseHydrate = resolve;
				});
			}
			return realGet(...args);
		});
		const ports: KernelPorts = {
			...createFixturePorts({ 'apps/work/': { manifest: umbelManifest() } }),
			readMembership: async () => {
				const person = currentPerson();
				return person === alice ? { role: 'owner', digest: `d-${alice}-owner` } : null;
			},
			async mountTransport() {
				const person = currentPerson();
				asked.push(person);
				return singleCommandTransport('alice-read');
			},
		};
		const { kernel } = await createKernelParts({
			store,
			storeKind: 'memory',
			journal: new MemoryJournalSink(),
			auth,
			identity: {
				mode: 'provider',
				organization: 'acme',
				path: 'api/auth',
				methods: ['password'],
			},
			environment: createFixedEnvironment(),
			host: 'test',
			deployment: {
				deployment_version: 2,
				generation: 'test',
				workspace: { id: 'personal', name: 'Personal' },
				sandbox_origin: null,
				apps: [
					{
						instance: 'work',
						app: 'umbel',
						package: 'apps/work/',
						prefix: 'work',
						audience: 'person',
						transport: 'http',
						route: 'mounts/work/mcp',
					},
				],
			} as unknown as ProjectionV3,
			ports,
		});
		try {
			await kernel.startInstances();
			expect(asked).toEqual([]);
			armed = true;
			const signingIn = kernel.call('auth-sign-in', {
				method: 'credentials',
				email: 'alice@acme.example',
				password: 'x',
			});
			await vi.waitFor(() => expect(releaseHydrate).toBeDefined());
			// A concurrent non-auth read finishes while `auth-sign-in`'s `change(to)` is still awaiting.
			expect((await kernel.call('app-list', {})).success).toBe(true);
			releaseHydrate?.();
			expect((await signingIn).success).toBe(true);
			// Rediscovery must still fire after `auth-sign-in` arms membership and reach `ready`.
			await vi.waitFor(async () => {
				const listed = await kernel.call<{ instances: AppInstance[] }>('app-instance-list');
				expect(listed.data?.instances.find((row) => row.instance === 'work')?.state).toBe('ready');
			});
			expect(asked).toEqual([alice]);
			expect((await kernel.call('work-alice-read', {})).success).toBe(true);
		} finally {
			await kernel.dispose();
		}
	});
});
