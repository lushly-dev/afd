import type { MountTransport } from '@lushly-dev/loam-kernel';
import { APPROVER_PROTOCOL } from '@lushly-dev/loam-kernel/mounted';
import { describe, expect, it } from 'vitest';
import { RELAY_APPROVER_PROTOCOL, webPorts } from './ports.js';

const noMount = () => Promise.reject(new Error('not asked'));

/** What the port's transport says it connected as, for an entry, on a hosted deployment or another web host. */
async function connected(
	hosted: boolean,
	approvals: string | undefined,
	version = '2026-07-28',
	relayed: unknown[] = []
) {
	const transport = {
		connect: async () => ({ protocolVersion: version }),
		callTool: async () => ({ structuredContent: { success: true } }),
	} as unknown as MountTransport;
	const ports = webPorts(
		{} as Document,
		'https://shell.test/',
		null,
		noMount,
		async () => ({
			createMountTransport: (_url: string, flag?: boolean) => {
				relayed.push(flag);
				return transport;
			},
			createDesktopMountTransport: noMount as never,
		}),
		false,
		hosted
	);
	const made = await ports.mountTransport(
		{ instance: 'w', ...(approvals ? { approvals } : {}) } as never,
		'https://shell.test/mounts/w/mcp'
	);
	expect(await made.callTool('x', {})).toEqual({ structuredContent: { success: true } });
	return made.connect();
}

describe("#3571: the web lane's word that it carries an approval (phase 5, 7.2)", () => {
	it('says it on a hosted deployment, for an `approvals = "shell"` instance, on MCP 2026-07-28', async () => {
		expect(RELAY_APPROVER_PROTOCOL).toBe(APPROVER_PROTOCOL);
		expect(await connected(true, 'shell')).toEqual({
			protocolVersion: '2026-07-28',
			approvals: true,
		});
	});

	it('does not say it on another web host, for another instance, or on another era', async () => {
		expect(await connected(false, 'shell')).toEqual({ protocolVersion: '2026-07-28' });
		expect(await connected(true, 'none')).toEqual({ protocolVersion: '2026-07-28' });
		expect(await connected(true, undefined)).toEqual({ protocolVersion: '2026-07-28' });
		expect(await connected(true, 'shell', '2025-11-25')).toEqual({ protocolVersion: '2025-11-25' });
	});
});

describe("#3837: the mount transport reads the relay's mark only on a hosted deployment", () => {
	it('tells the mount chunk the route is the relay on a hosted deployment, and not on another web host', async () => {
		const relayed: unknown[] = [];
		await connected(true, undefined, '2026-07-28', relayed);
		await connected(false, undefined, '2026-07-28', relayed);
		expect(relayed).toEqual([true, false]);
	});
});
