/** What a running call's entry says it passed (#5933), on its own: `apps/replay-checks.test.ts` replays it. */

import type { CommandContext } from '@lushly-dev/afd-core';
import { describe, expect, it } from 'vitest';
import { createDocumentCallController } from '../apps/document-calls.js';
import type { AppsHost } from '../apps/types.js';
import { LOCAL_MEMBERSHIP } from './access.js';
import {
	again,
	changing,
	passedUnder,
	passes,
	selecting,
	settled,
	startChecks,
} from './passed-checks.js';
import type { ProjectV1, WorkspaceAppV1 } from './records.js';
import { createScopeRuntime } from './runtime.js';

function setup() {
	const scope = createScopeRuntime({ id: 'personal', name: 'Personal' }, LOCAL_MEMBERSHIP);
	const set = (status: 'active' | 'archived') =>
		scope.projects.put({ id: 'prj_a', status } as ProjectV1);
	set('active');
	const call = (traceId: string, given?: unknown) =>
		({ traceId, passed: given }) as unknown as CommandContext;
	return { scope, set, call };
}

describe('#5933: what an entry says a call passed', () => {
	it('names a check once it would refuse the call, and no longer when it would not', () => {
		const { scope, set, call } = setup();
		const write = call('t-1');
		startChecks(scope, write, false);
		expect(passes(write, 'status', 'prj_a', true)).toBe(true);
		expect(write.passed).toBeUndefined();
		set('archived');
		expect(write.passed).toEqual(['status:prj_a']);
		set('active');
		expect(write.passed).toBeUndefined();
	});

	it('counts a close whose journal turn has begun even while its append is pending', () => {
		const { scope, set, call } = setup();
		const read = Object.assign(call('t-1'), { interface: 'mcp' as const });
		const close = call('t-2');
		startChecks(scope, read, false);
		startChecks(scope, close, false);
		passes(read, 'status', 'prj_a', true);
		changing(scope, close, { id: 'prj_a', status: 'active' } as ProjectV1);
		set('archived');
		expect(read.passed).toBeUndefined();
		selecting(close);
		expect(read.passed).toEqual(['status:prj_a']);
	});

	it('names it too while the change back is not in the journal yet', () => {
		const { scope, set, call } = setup();
		const [write, restore, other] = [call('t-1'), call('t-2'), call('t-3')];
		for (const one of [write, restore, other]) startChecks(scope, one, false);
		passes(write, 'status', 'prj_a', true);
		changing(scope, restore, { id: 'prj_a', status: 'archived' } as ProjectV1);
		changing(scope, other, { id: 'prj_b', status: 'archived' } as ProjectV1);
		set('active');
		expect(write.passed).toEqual(['status:prj_a']);
		settled(scope, 't-3');
		expect(write.passed).toEqual(['status:prj_a']);
		settled(scope, 't-2');
		expect(write.passed).toBeUndefined();
	});

	it('waits for the answer’s entry when a notice’s action made the change', () => {
		const { scope, call } = setup();
		const [write, act, action] = [call('t-1'), call('t-2'), call('t-3')];
		startChecks(scope, write, false);
		startChecks(scope, action, false, startChecks(scope, act, false));
		passes(write, 'status', 'prj_a', true);
		changing(scope, action, { id: 'prj_a', status: 'archived' } as ProjectV1);
		settled(scope, 't-3');
		expect(write.passed).toEqual(['status:prj_a']);
		settled(scope, 't-2');
		expect(write.passed).toBeUndefined();
	});

	it('keeps no change a replay makes, which writes no journal', () => {
		const { scope, call } = setup();
		const [write, restore] = [call('t-1'), call('t-2')];
		for (const one of [write, restore]) startChecks(scope, one, true);
		passes(write, 'status', 'prj_a', true);
		changing(scope, restore, { id: 'prj_a', status: 'archived' } as ProjectV1);
		expect(write.passed).toBeUndefined();
	});

	it('takes back a check that refused the call later, so a refusal is never believed away', () => {
		const { scope, set, call } = setup();
		const write = call('t-1');
		startChecks(scope, write, false);
		passes(write, 'status', 'prj_a', true);
		set('archived');
		expect(passes(write, 'status', 'prj_a', false)).toBe(false);
		expect(write.passed).toBeUndefined();
		// Nor when the check would pass again.
		expect(passes(write, 'status', 'prj_a', true)).toBe(true);
		expect(write.passed).toBeUndefined();
	});

	it('keeps what let a call in when its check after the person’s answer refuses it', () => {
		const { scope, set, call } = setup();
		const answer = call('t-1');
		startChecks(scope, answer, false);
		passes(answer, 'status', 'prj_a', true);
		expect(passes(again(answer), 'status', 'prj_a', true)).toBe(true);
		set('archived');
		expect(answer.passed).toEqual(['status:prj_a', 'again/status:prj_a']);
		expect(passes(again(answer), 'status', 'prj_a', false)).toBe(false);
		expect(answer.passed).toEqual(['status:prj_a']);
		// A replay lets it in as it was, and refuses it where it was refused.
		const replayed = call('t-1', answer.passed);
		startChecks(scope, replayed, true);
		expect(passes(replayed, 'status', 'prj_a', false)).toBe(true);
		expect(passes(again(replayed), 'status', 'prj_a', false)).toBe(false);
	});

	it('names a check after the answer as the call’s own on the entry of what it ran under', () => {
		const { scope, set, call } = setup();
		const [act, action] = [call('t-1'), call('t-2')];
		startChecks(scope, action, false, startChecks(scope, act, false));
		passes(again(action), 'status', 'prj_a', true);
		set('archived');
		expect(act.passed).toEqual([passedUnder('t-2', 'again/status:prj_a')]);
	});

	it('drops what the context came with, and believes it in a replay alone', () => {
		const { scope, set, call } = setup();
		set('archived');
		const live = call('t-1', ['status:prj_a']);
		startChecks(scope, live, false);
		expect(live.passed).toBeUndefined();
		expect(passes(live, 'status', 'prj_a', false)).toBe(false);
		const replayed = call('t-1', ['status:prj_a']);
		startChecks(scope, replayed, true);
		expect(passes(replayed, 'status', 'prj_a', false)).toBe(true);
		expect(replayed.passed).toEqual(['status:prj_a']);
	});

	it('believes that an app was on, asked before the call’s checks start, in a replay alone', () => {
		const { scope, call } = setup();
		scope.workspaceApps.put({ id: 'desk', overrides: { enabled: false } } as WorkspaceAppV1);
		const calls = createDocumentCallController({
			records: new Map(),
			host: { scope } as unknown as AppsHost,
		});
		const live = call('t-1', ['app:desk']);
		expect(calls.isDisabled('desk', live)).toBe(true);
		const mark = { [Symbol.for('@lushly-dev/afd-server/journal-replay')]: {} };
		const replayed = Object.assign(call('t-1', ['app:desk']), mark);
		expect(calls.isDisabled('desk', replayed)).toBe(false);
		expect(calls.isDisabled('desk', Object.assign(call('t-1', ['app:work']), mark))).toBe(true);
	});

	it('believes the one check of the one project it names, and nothing for another call', () => {
		const { scope, call } = setup();
		const replayed = call('t-1', ['status:prj_a']);
		startChecks(scope, replayed, true);
		expect(passes(replayed, 'access', 'prj_a', false)).toBe(false);
		expect(passes(replayed, 'app', 'prj_a', false)).toBe(false);
		expect(passes(replayed, 'status', 'prj_b', false)).toBe(false);
		expect(passes(call('t-2', ['status:prj_a']), 'status', 'prj_a', false)).toBe(false);
	});

	it('leaves no trace on a copy of the context or its keys', () => {
		const { scope, set, call } = setup();
		const write = call('t-1');
		startChecks(scope, write, false);
		passes(write, 'status', 'prj_a', true);
		set('archived');
		expect(Object.keys(write)).not.toContain('passed');
		expect({ ...write }).not.toHaveProperty('passed');
	});

	it('tells the answer a call ran under too, by the call’s trace ID', () => {
		const { scope, set, call } = setup();
		const act = call('t-1');
		const action = call('t-2');
		startChecks(scope, action, false, startChecks(scope, act, false));
		passes(action, 'status', 'prj_a', true);
		// The action ended, and was journaled, before the archive. The answer is journaled after it.
		expect(action.passed).toBeUndefined();
		set('archived');
		expect(act.passed).toEqual([passedUnder('t-2', 'status:prj_a')]);
	});
});
