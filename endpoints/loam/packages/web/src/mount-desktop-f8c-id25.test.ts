/**
 * @fileoverview Regression test for Mail F8c finding ID 25: JSON-RPC -32021 maps to
 * `MOUNT_TASK_REQUIRED` ONLY on inline `callTool`, never on `callToolAsTask` (spec §5.1).
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createDesktopMountTransport, DESKTOP_MODERN_VERSION } from './mount-desktop.js';

type Invoke = (command: string, args: Record<string, unknown>) => Promise<unknown>;
const held = globalThis as { __TAURI_INTERNALS__?: { invoke: Invoke } };

afterEach(() => {
	delete held.__TAURI_INTERNALS__;
});

describe('F8c ID 25: desktop mount -32021 error mapping', () => {
	it('maps -32021 to MOUNT_TASK_REQUIRED on callTool and to MOUNT_RESULT_INVALID on callToolAsTask', async () => {
		held.__TAURI_INTERNALS__ = {
			async invoke(command, args) {
				if (command === 'mount_open') return 1;
				if (command === 'mount_close') return null;
				const msg = args.message as { id?: number; method: string };
				if (msg.method === 'server/discover') {
					return {
						jsonrpc: '2.0',
						id: msg.id,
						result: { supportedVersions: [DESKTOP_MODERN_VERSION] },
					};
				}
				return {
					jsonrpc: '2.0',
					id: msg.id,
					error: { code: -32021, message: 'task required' },
				};
			},
		};

		const transport = createDesktopMountTransport('mail', { tasks: true });
		await transport.connect();

		await expect(transport.callTool('mail-sync', {})).rejects.toMatchObject({
			code: 'MOUNT_TASK_REQUIRED',
		});

		await expect(transport.callToolAsTask?.('mail-sync', {})).rejects.toMatchObject({
			code: 'MOUNT_RESULT_INVALID',
		});

		await transport.close();
	});
});
