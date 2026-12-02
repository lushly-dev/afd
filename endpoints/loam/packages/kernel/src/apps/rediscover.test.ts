/**
 * #3834: a hosted `provider` shell's first discovery runs signed out after first paint, and the kernel refuses it before
 * any request. A change of person discovers the mounted instances again, for the person now signed in; a same-person
 * membership settle, which changes no person, does not.
 */

import type { IdentityV1, ManifestV1, ProjectionV3 } from '@lushly-dev/loam-manifest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MembershipV1 } from '../scope/access.js';
import {
	createScopedWorkspace,
	type ScopedWorkspace,
	scopedDeployment,
	scopedPackages,
} from '../scope/fixtures.js';
import { createFixturePorts } from '../testing-probe.js';
import type {
	AppInstance,
	KernelEvent,
	LoamKernel,
	McpToolCallResult,
	MountTransport,
} from '../types.js';

const BEA = 'mock-user-bea@example.com';
const OLU = 'mock-user-olu@example.com';
const PROVIDER: IdentityV1 = {
	mode: 'provider',
	organization: 'acme',
	path: 'api/auth',
	methods: ['passkey', 'password'],
};
const ACME: MembershipV1 = {
	mode: 'provider',
	members: new Map([
		[BEA, 'member'],
		[OLU, 'owner'],
	]),
	digest: 'd1',
};
const MANIFEST = {
	manifest_version: 1,
	protocol: 1,
	plugin: {
		id: 'umbel',
		title: 'Umbel',
		version: '0.1.0',
		description: 'A mounted server, for these tests.',
		kind: 'mounted',
		domains: ['umbel'],
	},
	mount: { prefix: 'umbel', transport: 'http' },
} as ManifestV1;

/** A server that answers discovery's two reads with one tool, counting each `afd-help`. */
function server() {
	let helps = 0;
	const asResult = (body: unknown): McpToolCallResult => ({ structuredContent: body });
	const transport: MountTransport = {
		connect: async () => ({ protocolVersion: '2025-11-25' }),
		listTools: () => Promise.reject(new Error('Discovery lists no tools')),
		async callTool(tool, args) {
			if (tool === 'afd-help') {
				helps++;
				return asResult({
					success: true,
					data: { toolStrategy: 'hybrid', firstClassTools: [], commands: [{ name: 'a-read' }] },
				});
			}
			if (tool === 'afd-detail')
				return asResult({
					success: true,
					data: (args as { command: string[] }).command.map((name) => ({
						name,
						found: true,
						callable: true,
						description: `Runs ${name}`,
						inputSchema: { type: 'object' },
					})),
				});
			return asResult({ success: true, data: {} });
		},
		async close() {},
	};
	return {
		transport,
		get helps() {
			return helps;
		},
	};
}

const kernels: LoamKernel[] = [];
afterEach(async () => {
	await Promise.all(kernels.splice(0).map((kernel) => kernel.dispose()));
});

async function hostedShell(
	readMembership?: () => Promise<{ role: 'owner' | 'admin' | 'member'; digest: string } | null>
): Promise<ScopedWorkspace & { mounted: ReturnType<typeof server> }> {
	const mounted = server();
	const base = scopedDeployment();
	const deployment = {
		...base,
		apps: [
			...base.apps,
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
	} as ProjectionV3;
	const ports = {
		...createFixturePorts({ ...scopedPackages(), 'apps/work/': { manifest: MANIFEST } } as never),
		mountTransport: async () => mounted.transport,
		...(readMembership ? { readMembership } : {}),
	};
	const made = await createScopedWorkspace({
		identity: PROVIDER,
		membership: ACME,
		empty: true,
		deployment,
		ports: ports as never,
	});
	kernels.push(made.kernel);
	return { ...made, mounted };
}

const signIn = (kernel: LoamKernel, email: string) =>
	kernel.call('auth-sign-in', { method: 'credentials', email, password: 'x' });
const stateOf = async (kernel: LoamKernel) =>
	(await kernel.call<{ instances: AppInstance[] }>('app-instance-list')).data?.instances.find(
		(row) => row.instance === 'work'
	)?.state;

describe('#3834: a change of person discovers the mounted instances again', () => {
	it('#3834: the signed-out first discovery reaches nothing; a sign-in discovers, for the person signed in', async () => {
		const made = await hostedShell();
		await made.kernel.startInstances();
		// Refused before any request: the instance is not discovered.
		expect(made.mounted.helps).toBe(0);
		expect(await stateOf(made.kernel)).not.toBe('ready');
		expect((await signIn(made.kernel, 'bea@example.com')).success).toBe(true);
		await vi.waitFor(() => expect(made.mounted.helps).toBe(1));
		await vi.waitFor(async () => expect(await stateOf(made.kernel)).toBe('ready'));
		// One discovery, journaled after the sign-in's settle, as the person signed in.
		const order = (await made.journal.read()).map((entry) => entry.command);
		expect(order.filter((name) => name === 'app-instance-refresh')).toHaveLength(1);
		expect(order.indexOf('app-instance-refresh')).toBeGreaterThan(order.indexOf('session-settle'));
	});

	it('#3834: a same-person membership settle notes no change of person, and discovers nothing again', async () => {
		const read = vi.fn(async () => ({ role: 'owner' as const, digest: 'd1' }));
		const made = await hostedShell(read);
		await made.kernel.startInstances();
		await signIn(made.kernel, 'olu@example.com');
		await vi.waitFor(() => expect(made.mounted.helps).toBe(1));
		const events: KernelEvent[] = [];
		made.kernel.subscribe((event) => events.push(event));
		// Olu's membership changes on the provider: the next owner's command settles it first, for the same person.
		read.mockImplementation(async () => ({ role: 'owner' as const, digest: 'd2' }));
		expect((await made.kernel.call('project-create', { name: 'Ledger' })).success).toBe(true);
		const settle = events.find((event) => event.command === 'session-settle');
		expect(settle).toMatchObject({ actorChanged: true });
		expect(settle?.personChanged).toBeUndefined();
		await made.kernel.call('app-instance-list');
		expect(made.mounted.helps).toBe(1);
	});

	it('#3834: a sign-out discovers nothing; another tab signing in discovers, by its session-settle', async () => {
		const made = await hostedShell();
		await made.kernel.startInstances();
		await signIn(made.kernel, 'bea@example.com');
		await vi.waitFor(() => expect(made.mounted.helps).toBe(1));
		const refreshes = async () =>
			(await made.journal.read()).filter((entry) => entry.command === 'app-instance-refresh')
				.length;
		const events: KernelEvent[] = [];
		made.kernel.subscribe((event) => events.push(event));
		expect((await made.kernel.call('auth-sign-out')).success).toBe(true);
		expect(events.find((event) => event.command === 'auth-sign-out')?.personChanged).toBe(true);
		await made.kernel.call('app-instance-list');
		expect(events.some((event) => event.command === 'app-instance-refresh')).toBe(false);
		expect(await refreshes()).toBe(1);
		// Another tab signs Olu in: no command here made the change, and its settle discovers for Olu.
		made.auth._setUser({ id: OLU, email: 'olu@example.com', name: 'olu' });
		await vi.waitFor(() => expect(made.mounted.helps).toBe(2));
		const settle = events.find(
			(event) => event.command === 'session-settle' && event.personChanged === true
		);
		expect(settle).toBeDefined();
		await vi.waitFor(async () => expect(await refreshes()).toBe(2));
	});

	it('#3834: nothing is discovered on a sign-in before the chrome starts the instances', async () => {
		const made = await hostedShell();
		await signIn(made.kernel, 'bea@example.com');
		await made.kernel.call('app-instance-list');
		expect(made.mounted.helps).toBe(0);
	});
});
