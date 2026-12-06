import { afterEach, describe, expect, it, vi } from 'vitest';
import { claim, person, script } from './evidence.js';

const target = {} as Element;
const global = globalThis as { __specimenClaim?: unknown; __specimenState?: unknown };

describe('claim()', () => {
	afterEach(() => {
		delete global.__specimenClaim;
	});

	it('does nothing without a check outside Specimen', () => {
		expect(claim(target, 'property:disabled=true', 'disabled')).toBeUndefined();
	});

	it('still runs a check when no Specimen hook is present, and rethrows its failure', async () => {
		const check = vi.fn();
		await claim(target, 'guide:button.name', 'named', check);
		expect(check).toHaveBeenCalledOnce();
		await expect(
			claim(target, 'guide:button.name', 'named', () => {
				throw new Error('It has no name.');
			})
		).rejects.toThrow('It has no name.');
	});

	it('records a guide claim only after its check holds, and says whether it had one', async () => {
		const hook = vi.fn();
		global.__specimenClaim = hook;
		let release = () => {};
		const pending = claim(
			target,
			'guide:button.name',
			'named',
			() => new Promise<void>((resolve) => (release = resolve))
		);
		await Promise.resolve();
		expect(hook).not.toHaveBeenCalled();
		release();
		await pending;
		expect(hook).toHaveBeenLastCalledWith(target, 'guide:button.name', 'named', true);
		claim(target, 'guide:button.name', 'said');
		expect(hook).toHaveBeenLastCalledWith(target, 'guide:button.name', 'said', false);
		// A partition claim keeps the call it always had.
		claim(target, 'property:disabled=true', 'disabled');
		expect(hook).toHaveBeenLastCalledWith(target, 'property:disabled=true', 'disabled');
	});

	it('takes a check that returns false as failing', async () => {
		const hook = vi.fn();
		global.__specimenClaim = hook;
		await expect(claim(target, 'guide:button.name', 'named', () => false)).rejects.toThrow(
			"The check for 'guide:button.name' (named) returned false."
		);
		expect(hook).not.toHaveBeenCalled();
	});

	it('records nothing when the check fails', async () => {
		const hook = vi.fn();
		global.__specimenClaim = hook;
		await expect(
			claim(target, 'guide:button.name', 'named', async () => {
				throw new Error('No.');
			})
		).rejects.toThrow('No.');
		expect(hook).not.toHaveBeenCalled();
	});
});

describe('person() and script()', () => {
	afterEach(() => {
		delete global.__specimenState;
		delete global.__specimenClaim;
	});

	it('run their argument and record nothing outside Specimen', async () => {
		const element = { value: 'a' } as unknown as Element & { value: string };
		const act = vi.fn(async () => {
			element.value = 'b';
		});
		await person(element, 'value', act);
		expect(act).toHaveBeenCalledOnce();
		expect(element.value).toBe('b');
		await script(element, 'value', 'c');
		expect(element.value).toBe('c');
	});

	it('rethrow what the act throws', async () => {
		await expect(
			person(target, 'value', () => {
				throw new Error('No click.');
			})
		).rejects.toThrow('No click.');
	});

	it("hand the window to Specimen's recorder, which assigns the value itself", async () => {
		const recorder = { person: vi.fn(async () => {}), script: vi.fn(async () => {}) };
		global.__specimenState = recorder;
		const element = { value: 'a' } as unknown as Element & { value: string };
		const act = () => {};
		await person(element, 'value', act);
		await script(element, 'value', 'b');
		expect(recorder.person).toHaveBeenCalledWith(element, 'value', act);
		expect(recorder.script).toHaveBeenCalledWith(element, 'value', 'b');
		expect(element.value).toBe('a');
	});

	it('records a state claim with whether it gave a check, as a guide claim', async () => {
		const hook = vi.fn();
		global.__specimenClaim = hook;
		await claim(target, 'state:value', 'shows-b', () => true);
		expect(hook).toHaveBeenLastCalledWith(target, 'state:value', 'shows-b', true);
		claim(target, 'state:value', 'said');
		expect(hook).toHaveBeenLastCalledWith(target, 'state:value', 'said', false);
	});
});
