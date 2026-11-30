/**
 * V7 does not poll after a failed read (the F7c focused re-check's second improvement): a refusal such as
 * `MOUNT_UNREACHABLE` keeps the last state read, still `running`, but is not asked again every two seconds; the
 * person's Retry reads it again, and a read that succeeds polls again.
 */

import { describe, expect, it } from 'vitest';
import { Changes } from '../src/changes.js';
import { OperationView } from '../src/operation.js';
import { op } from './operations.js';
import { failed, ok, scripted } from './scripted.js';

describe('V7 after a failed read', () => {
	it('stops polling while its last read failed, and polls again once one succeeds', async () => {
		const { client } = scripted({
			'mail-operation-show': [
				ok(op(90, 'running')),
				failed('MOUNT_UNREACHABLE', 'no answer'),
				ok(op(90, 'running')),
			],
			'mail-operation-list': [ok({ operations: [], nextCursor: null })],
		});
		const view = new OperationView(client, new Changes(client));
		await view.open(90);
		expect(view.shouldPoll).toBe(true);
		await view.refresh();
		expect(view.notice?.code).toBe('MOUNT_UNREACHABLE');
		expect(view.running).toBe(true);
		expect(view.shouldPoll).toBe(false);
		await view.refresh();
		expect(view.shouldPoll).toBe(true);
	});
});
