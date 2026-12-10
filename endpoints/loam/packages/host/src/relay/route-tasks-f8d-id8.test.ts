/**
 * @fileoverview Regression test for Mail F8d finding ID 8: `tasks/get` and `tasks/cancel` must
 * require MCP `2026-07-28` and the declared Tasks extension, matching `tools/call` task handling.
 */

import { APPROVER_PROTOCOL } from '@lushly-dev/loam-kernel/mounted';
import { describe, expect, it } from 'vitest';
import {
	CLIENT_CAPABILITIES_KEY,
	CLIENT_INFO_KEY,
	PROTOCOL_VERSION_KEY,
	parseMessage,
	TASKS_EXTENSION_ID,
} from './message.js';
import { isRefusal } from './refusals.js';

describe('Mail F8d ID 8: tasks/get and tasks/cancel require MCP 2026-07-28 + Tasks extension', () => {
	const parseOpts = { depth: 64, workspace: 'acme', tasks: true };

	it('refuses tasks/get and tasks/cancel without MCP 2026-07-28 or without the Tasks extension', () => {
		const invalidMetas: Array<{ label: string; _meta?: Record<string, unknown> }> = [
			{ label: 'no _meta', _meta: undefined },
			{
				label: 'legacy protocol version',
				_meta: {
					[PROTOCOL_VERSION_KEY]: '2025-11-25',
					[CLIENT_INFO_KEY]: { name: 'loam', version: '1' },
					[CLIENT_CAPABILITIES_KEY]: { extensions: { [TASKS_EXTENSION_ID]: {} } },
				},
			},
			{
				label: 'modern protocol without tasks extension',
				_meta: {
					[PROTOCOL_VERSION_KEY]: APPROVER_PROTOCOL,
					[CLIENT_INFO_KEY]: { name: 'loam', version: '1' },
					[CLIENT_CAPABILITIES_KEY]: {},
				},
			},
		];

		for (const method of ['tasks/get', 'tasks/cancel'] as const) {
			for (const { label, _meta } of invalidMetas) {
				const parsed = parseMessage(
					JSON.stringify({
						jsonrpc: '2.0',
						id: 1,
						method,
						params: { taskId: 'valid-task-1', ...(_meta ? { _meta } : {}) },
					}),
					parseOpts
				);
				expect(isRefusal(parsed), `${method} (${label})`).toBe(true);
				if (isRefusal(parsed)) {
					expect(parsed.code).toBe('REQUEST_INVALID');
				}
			}

			// Valid MCP 2026-07-28 + Tasks extension passes.
			const ok = parseMessage(
				JSON.stringify({
					jsonrpc: '2.0',
					id: 2,
					method,
					params: {
						taskId: 'valid-task-1',
						_meta: {
							[PROTOCOL_VERSION_KEY]: APPROVER_PROTOCOL,
							[CLIENT_INFO_KEY]: { name: 'loam', version: '1' },
							[CLIENT_CAPABILITIES_KEY]: { extensions: { [TASKS_EXTENSION_ID]: {} } },
						},
					},
				}),
				parseOpts
			);
			expect(isRefusal(ok), `${method} valid`).toBe(false);
		}
	});
});
