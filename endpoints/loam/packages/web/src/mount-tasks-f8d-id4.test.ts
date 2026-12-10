/**
 * @fileoverview Regression test for Mail F8d finding ID 4: on a 2025-era server (not `2026-07-28`),
 * task calls on the browser mount must report `HOST_LOAM_TASK_NOT_SUPPORTED` instead of
 * `MOUNT_METHOD_REFUSED` and must never open the second transport (§5.2).
 */

import type { StreamableHttpTransportOptions } from '@lushly-dev/afd-client/streamable-http';
import type { McpRequest, McpResponse } from '@lushly-dev/afd-core';
import { describe, expect, it } from 'vitest';
import { createMountTransport } from './mount.js';

describe('Mail F8d ID 4: 2025-era server reports HOST_LOAM_TASK_NOT_SUPPORTED', () => {
	it('rejects with HOST_LOAM_TASK_NOT_SUPPORTED (not MOUNT_METHOD_REFUSED) without opening a second transport', async () => {
		let constructed = 0;
		class LegacyFakeTransport {
			protocolVersion: string | undefined;
			constructor(_url: string, _options: StreamableHttpTransportOptions) {
				constructed++;
			}
			async connect(): Promise<void> {
				this.protocolVersion = '2025-11-25';
			}
			disconnect(): void {}
			async send(req: McpRequest): Promise<McpResponse> {
				return { jsonrpc: '2.0', id: req.id, result: {} };
			}
		}

		const transport = createMountTransport(
			'https://loam.test/mounts/mail/mcp',
			LegacyFakeTransport as never,
			{ tasks: true }
		);
		expect(await transport.connect()).toEqual({ protocolVersion: '2025-11-25' });

		await expect(transport.callToolAsTask?.('mail-sync', {})).rejects.toMatchObject({
			code: 'HOST_LOAM_TASK_NOT_SUPPORTED',
		});
		await expect(transport.getTask?.('up_1')).rejects.toMatchObject({
			code: 'HOST_LOAM_TASK_NOT_SUPPORTED',
		});
		await expect(transport.cancelTask?.('up_1')).rejects.toMatchObject({
			code: 'HOST_LOAM_TASK_NOT_SUPPORTED',
		});
		expect(constructed).toBe(1);
	});
});
