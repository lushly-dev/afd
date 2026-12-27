/** Finding One-offs, or making it (#5769): once, by the person who asked, and never one that some cannot open. */

import type { LoamKernel } from '@lushly-dev/loam-kernel';
import { describe, expect, it, vi } from 'vitest';
import { oneOffs, openToAll } from './shared-project.js';

const project = (more: object = {}) => ({
	id: 'prj_1',
	slug: 'one-offs',
	status: 'active',
	access: { mode: 'workspace' },
	...more,
});
const ok = (data: object = project()) => ({ success: true as const, data });
const no = (code: string) => ({ success: false as const, error: { code, message: code } });

/** A call that gives these answers in turn, each a name and what it answers. */
function callOf(...answers: Array<[name: string, result: object]>) {
	const spy = vi.fn(async (name: string) => {
		const [expected, result] = answers.shift() ?? [];
		expect(name).toBe(expected);
		return result;
	});
	return { call: spy as unknown as LoamKernel['call'], spy };
}

describe('the project everybody shares', () => {
	it('is found, or made the first time, and is one however many ask at once', async () => {
		const found = callOf(['project-get', ok()]);
		expect(await oneOffs(found.call)).toEqual(ok());
		const made = callOf(['project-get', no('PROJECT_NOT_FOUND')], ['project-create', ok()]);
		expect(await oneOffs(made.call)).toEqual(ok());
		expect(made.spy).toHaveBeenLastCalledWith('project-create', {
			name: 'One-offs',
			slug: 'one-offs',
			purpose: expect.stringContaining('for everybody to see'),
		});
		const taken = callOf(
			['project-get', no('PROJECT_NOT_FOUND')],
			['project-create', no('PROJECT_SLUG_UNAVAILABLE')],
			['project-get', ok()]
		);
		expect(await oneOffs(taken.call)).toEqual(ok());
	});

	it('says why there is none: closed to the person, or what went wrong, making nothing', async () => {
		const closed = callOf(
			['project-get', no('PROJECT_NOT_FOUND')],
			['project-create', no('PROJECT_SLUG_UNAVAILABLE')],
			['project-get', no('PROJECT_NOT_FOUND')]
		);
		expect((await oneOffs(closed.call)).error).toEqual({
			code: 'ONE_OFFS_UNSEEN',
			message: 'One-offs was made in another window, or is closed to you',
			suggestion: 'Reload the page, or choose another project',
		});
		const down = callOf(['project-get', no('SERVER_UNAVAILABLE')]);
		expect((await oneOffs(down.call)).error?.code).toBe('SERVER_UNAVAILABLE');
		expect(down.spy).toHaveBeenCalledOnce();
		const refused = callOf(
			['project-get', no('PROJECT_NOT_FOUND')],
			['project-create', no('OWNER_REQUIRED')]
		);
		expect((await oneOffs(refused.call)).error?.code).toBe('OWNER_REQUIRED');
	});

	it('takes nothing new while it is archived or some of the team cannot open it', async () => {
		expect(await openToAll(callOf(['project-get', ok()]).call)).toEqual(ok());
		for (const more of [
			{ status: 'archived' },
			{ access: { mode: 'restricted', members: ['ines'] } },
		]) {
			const answer = ok(project({ name: 'Odds and ends', ...more }));
			expect((await openToAll(callOf(['project-get', answer]).call)).error).toMatchObject({
				code: 'ONE_OFFS_CLOSED',
				message: 'Odds and ends is archived, or not open to everybody',
			});
			// The Projects page still goes there, where it is restored.
			expect(await oneOffs(callOf(['project-get', answer]).call)).toEqual(answer);
		}
	});
});
