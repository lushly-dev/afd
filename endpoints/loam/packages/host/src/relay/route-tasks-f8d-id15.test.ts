/**
 * @fileoverview Regression test for Mail F8d finding ID 15: `taskId` must be validated against
 * printable non-whitespace ASCII (`/^[\x21-\x7e]{1,128}$/`) in both `isValidTaskId` and
 * `parseMessage` so CR/LF, control bytes, whitespace, and non-Latin1 characters never reach `Mcp-Name`.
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
import { checkCreateTaskResult, isValidTaskId } from './tasks.js';

const MODERN_TASKS_META = {
	[PROTOCOL_VERSION_KEY]: APPROVER_PROTOCOL,
	[CLIENT_INFO_KEY]: { name: 'loam', version: '1' },
	[CLIENT_CAPABILITIES_KEY]: { extensions: { [TASKS_EXTENSION_ID]: {} } },
};

describe('Mail F8d ID 15: strict printable non-whitespace ASCII taskId validation', () => {
	const badIds = [
		'id\r\nX-Injected: 1',
		'id\nline2',
		'id\0null',
		'id with space',
		'id\twith-tab',
		'id-\u007f-del',
		'id-\u2603-snowman',
	];

	it('rejects control bytes, whitespace, and non-Latin1 in isValidTaskId and checkCreateTaskResult', () => {
		expect(isValidTaskId('valid_Task-Id:123.~')).toBe(true);
		for (const bad of badIds) {
			expect(isValidTaskId(bad), JSON.stringify(bad)).toBe(false);
			const checked = checkCreateTaskResult({
				resultType: 'task',
				taskId: bad,
				ttlMs: 60_000,
			});
			expect(checked, JSON.stringify(bad)).toEqual({ ok: false });
		}
	});

	it('rejects invalid taskId characters in parseMessage for tasks/get and tasks/cancel', () => {
		for (const method of ['tasks/get', 'tasks/cancel'] as const) {
			for (const bad of badIds) {
				const parsed = parseMessage(
					JSON.stringify({
						jsonrpc: '2.0',
						id: 1,
						method,
						params: { taskId: bad, _meta: MODERN_TASKS_META },
					}),
					{ depth: 64, workspace: 'acme', tasks: true }
				);
				expect(isRefusal(parsed), `${method} ${JSON.stringify(bad)}`).toBe(true);
				if (isRefusal(parsed)) {
					expect(parsed.code).toBe('REQUEST_INVALID');
				}
			}
		}
	});
});
