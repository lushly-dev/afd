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
		vi.unstubAllGlobals();
		delete global.__specimenState;
		delete global.__specimenClaim;
	});

	const flushMicrotasks = async () => {
		for (let i = 0; i < 6; i += 1) await Promise.resolve();
	};

	const stubFrames = () => {
		let queue: FrameRequestCallback[] = [];
		const raf = vi.fn((callback: FrameRequestCallback) => {
			queue.push(callback);
			return queue.length;
		});
		vi.stubGlobal('requestAnimationFrame', raf);
		const flushFrame = async () => {
			const batch = queue;
			queue = [];
			for (const callback of batch) {
				callback(0);
				// Browsers perform a microtask checkpoint after each animation frame callback.
				await flushMicrotasks();
			}
		};
		return { raf, flushFrame };
	};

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

	it('waits two animation frames after script() when no recorder is installed', async () => {
		const { raf, flushFrame } = stubFrames();
		let current = 'a';
		let drawn = 'a';
		const element = {
			get value() {
				return current;
			},
			set value(next: string) {
				current = next;
				queueMicrotask(() => {
					requestAnimationFrame(() => {
						requestAnimationFrame(() => {
							drawn = current;
						});
					});
				});
			},
		} as unknown as Element & { value: string };

		let drawnAtResolve = '';
		let settled = false;
		const pending = script(element, 'value', 'b').then(() => {
			settled = true;
			drawnAtResolve = drawn;
		});
		await flushMicrotasks();
		expect(element.value).toBe('b');
		expect(drawn).toBe('a');
		expect(settled).toBe(false);

		await flushFrame();
		expect(drawn).toBe('a');
		expect(settled).toBe(false);

		await flushFrame();
		await pending;
		expect(settled).toBe(true);
		expect(drawnAtResolve).toBe('b');

		raf.mockClear();
		const throwing = {
			set value(_next: string) {
				throw new Error('Read-only.');
			},
		} as unknown as Element;
		await expect(script(throwing, 'value', 'c')).rejects.toThrow('Read-only.');
		expect(raf).not.toHaveBeenCalled();
	});

	it('waits two animation frames after person() when no recorder is installed', async () => {
		const { raf, flushFrame } = stubFrames();
		let drawn = 'a';
		let finishAct = () => {};
		let settled = false;
		const pending = person(target, 'value', async () => {
			await new Promise<void>((resolve) => {
				finishAct = resolve;
			});
			requestAnimationFrame(() => {
				drawn = 'b';
			});
		}).then(() => {
			settled = true;
		});

		await flushMicrotasks();
		expect(raf).not.toHaveBeenCalled();
		expect(settled).toBe(false);

		finishAct();
		await flushMicrotasks();
		expect(drawn).toBe('a');
		expect(settled).toBe(false);

		await flushFrame();
		expect(drawn).toBe('b');
		expect(settled).toBe(false);

		await flushFrame();
		await pending;
		expect(settled).toBe(true);

		raf.mockClear();
		await expect(
			person(target, 'value', async () => {
				throw new Error('Act failed.');
			})
		).rejects.toThrow('Act failed.');
		expect(raf).not.toHaveBeenCalled();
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
