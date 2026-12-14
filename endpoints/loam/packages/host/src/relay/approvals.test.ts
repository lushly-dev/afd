import { HOLD_MS } from '@lushly-dev/loam-kernel/mounted';
import { describe, expect, it } from 'vitest';
import {
	APPROVAL_HANDLE,
	APPROVALS_PER_PERSON,
	type ApprovedCall,
	createApprovals,
} from './approvals.js';

const call = (extra: Partial<ApprovedCall> = {}): ApprovedCall => ({
	person: 'usr_bea',
	instance: 'work',
	command: 'notes-send',
	input: { id: 'n1', to: 'a@x.test' },
	scope: { workspace: 'acme', project: 'prj_atlas0000' },
	...extra,
});

describe('#3571: the approvals the relay holds (phase 5, 7.2)', () => {
	it('gives a handle that says nothing of the token, good once', () => {
		const approvals = createApprovals();
		const handle = approvals.hold(call(), 'afdap1.secret');
		expect(handle).toMatch(APPROVAL_HANDLE);
		expect(approvals.hold(call(), 'afdap1.secret')).not.toBe(handle);
		// The same input with its keys in another order is the same call.
		expect(approvals.take(call({ input: { to: 'a@x.test', id: 'n1' } }), handle)).toBe(
			'afdap1.secret'
		);
		expect(approvals.take(call(), handle)).toBeUndefined();
	});

	it.each([
		['instance', { instance: 'home' }],
		['command', { command: 'notes-delete' }],
		['input', { input: { id: 'n2', to: 'a@x.test' } }],
		['project', { scope: { workspace: 'acme', project: 'prj_vault0000' } }],
		['scope', { scope: undefined }],
		['caller kind', { agentRequest: true }],
		['workspace folder', { workspaceFolder: 'exports' }],
		['calling app', { claimedCaller: 'files' }],
	] as Array<[string, Partial<ApprovedCall>]>)(
		'refuses a handle on another %s, and spends it',
		(_what, other) => {
			const approvals = createApprovals();
			const handle = approvals.hold(call(), 't');
			expect(approvals.take(call(other), handle)).toBeUndefined();
			expect(approvals.take(call(), handle)).toBeUndefined();
		}
	);

	it("leaves a person's handle alone when another person names it", () => {
		const approvals = createApprovals();
		const handle = approvals.hold(call(), 't');
		expect(approvals.take(call({ person: 'usr_olu' }), handle)).toBeUndefined();
		expect(approvals.take(call(), handle)).toBe('t');
	});

	it('ends a handle after its minute, and keeps each person at most sixteen, the oldest gone first', () => {
		let now = 0;
		const approvals = createApprovals(() => now);
		const late = approvals.hold(call(), 't');
		now = HOLD_MS;
		expect(approvals.take(call(), late)).toBeUndefined();
		const other = approvals.hold(call({ person: 'usr_olu' }), 'o');
		const handles = Array.from({ length: APPROVALS_PER_PERSON + 1 }, (_, index) =>
			approvals.hold(call(), `t${index}`)
		);
		expect(approvals.take(call(), handles[0] as string)).toBeUndefined();
		expect(approvals.take(call(), handles[1] as string)).toBe('t1');
		expect(approvals.take(call({ person: 'usr_olu' }), other)).toBe('o');
	});
});
