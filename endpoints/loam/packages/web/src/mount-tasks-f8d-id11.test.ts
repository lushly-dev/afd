/**
 * @fileoverview Regression test for Mail F8d finding ID 11 (overlap ID 19): the shared lazy
 * `candidate.connect()` in `ensureTasksTransport` must be decoupled from caller 1's `AbortSignal`
 * so aborting caller 1 does not abort caller 2's concurrent task request.
 */

import {
	MODERN_PROTOCOL_VERSION,
	type StreamableHttpTransportOptions,
} from '@lushly-dev/afd-client/streamable-http';
import type { McpRequest, McpResponse } from '@lushly-dev/afd-core';
import { describe, expect, it } from 'vitest';
import { createMountTransport } from './mount.js';

describe('Mail F8d ID 11: decoupled AbortSignal on shared ensureTasksTransport connect', () => {
	it('keeps caller 2 alive when caller 1 aborts while the lazy tasks transport is connecting', async () => {
		let count = 0;
		let finishTasksConnect!: () => void;
		let tasksConnectStarted!: () => void;
		const tasksConnectStartedP = new Promise<void>((resolve) => {
			tasksConnectStarted = resolve;
		});

		class ConcurrentFakeTransport {
			readonly index: number;
			protocolVersion: string | undefined;

			constructor(_url: string, _options: StreamableHttpTransportOptions) {
				this.index = count++;
			}

			async connect(signal?: AbortSignal): Promise<void> {
				if (this.index === 0) {
					this.protocolVersion = MODERN_PROTOCOL_VERSION;
					return;
				}
				tasksConnectStarted();
				await new Promise<void>((resolve, reject) => {
					const onAbort = () => reject(new Error('connect aborted'));
					if (signal?.aborted) return onAbort();
					signal?.addEventListener('abort', onAbort, { once: true });
					finishTasksConnect = () => {
						signal?.removeEventListener('abort', onAbort);
						this.protocolVersion = MODERN_PROTOCOL_VERSION;
						resolve();
					};
				});
			}

			disconnect(): void {}

			async send(req: McpRequest): Promise<McpResponse> {
				return {
					jsonrpc: '2.0',
					id: req.id,
					result: {
						taskId: 'up_concurrent',
						status: 'working',
						createdAt: '2026-12-08T09:00:00Z',
					},
				};
			}
		}

		const transport = createMountTransport(
			'https://loam.test/mounts/work/mcp',
			ConcurrentFakeTransport as never,
			{ tasks: true }
		);
		await transport.connect();

		const ctrl1 = new AbortController();
		const ctrl2 = new AbortController();
		const call1 = transport.callToolAsTask?.('work-rebuild', {}, ctrl1.signal);
		await tasksConnectStartedP;
		const call2 = transport.getTask?.('up_concurrent', ctrl2.signal);

		// Abort caller 1 while the lazy tasks transport connect is still pending.
		ctrl1.abort();
		await expect(call1).rejects.toMatchObject({ code: 'MOUNT_UNREACHABLE' });

		// Now finish the shared tasks transport connect -> caller 2 MUST succeed!
		finishTasksConnect();
		await expect(call2).resolves.toMatchObject({
			taskId: 'up_concurrent',
			status: 'working',
		});
	});
});
