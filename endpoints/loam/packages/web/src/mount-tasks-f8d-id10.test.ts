/**
 * @fileoverview Regression test for Mail F8d finding ID 10: task methods on `createMountTransport`
 * must be opt-in (`options.tasks === true`) and omitted when `options.tasks` is omitted.
 */

import {
	MODERN_PROTOCOL_VERSION,
	type StreamableHttpTransportOptions,
} from '@lushly-dev/afd-client/streamable-http';
import type { McpRequest, McpResponse } from '@lushly-dev/afd-core';
import { describe, expect, it } from 'vitest';
import { createMountTransport } from './mount.js';

class MinimalTransport {
	protocolVersion = MODERN_PROTOCOL_VERSION;
	constructor(_url: string, _options: StreamableHttpTransportOptions) {}
	async connect(): Promise<void> {}
	disconnect(): void {}
	async send(req: McpRequest): Promise<McpResponse> {
		return { jsonrpc: '2.0', id: req.id, result: {} };
	}
}

describe('Mail F8d ID 10: task methods are opt-in on createMountTransport', () => {
	it('omits callToolAsTask, getTask, and cancelTask when options.tasks is omitted', () => {
		const defaultTransport = createMountTransport(
			'https://loam.test/mounts/plain/mcp',
			MinimalTransport as never
		);
		expect(defaultTransport.callToolAsTask).toBeUndefined();
		expect(defaultTransport.getTask).toBeUndefined();
		expect(defaultTransport.cancelTask).toBeUndefined();

		const enabledTransport = createMountTransport(
			'https://loam.test/mounts/tasks/mcp',
			MinimalTransport as never,
			{ tasks: true }
		);
		expect(typeof enabledTransport.callToolAsTask).toBe('function');
		expect(typeof enabledTransport.getTask).toBe('function');
		expect(typeof enabledTransport.cancelTask).toBe('function');
	});
});
