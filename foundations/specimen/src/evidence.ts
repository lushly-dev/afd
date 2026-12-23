type Hook = (target: Element, obligation: string, expectation: string, checked?: boolean) => void;
const hook = () => (globalThis as { __specimenClaim?: Hook }).__specimenClaim;

/** What Specimen's page installs to record a play's state windows. */
interface StateHook {
	person(element: Element, property: string, act: () => unknown): Promise<void>;
	script(element: Element, property: string, value: unknown): Promise<void>;
}
const stateHook = () => (globalThis as { __specimenState?: StateHook }).__specimenState;

const frame = () =>
	new Promise<void>((resolve) => {
		requestAnimationFrame(() => resolve());
	});

/**
 * Wait for a component's queued render to draw when no state recorder is installed: yield one
 * microtask turn so a frame requested from a microtask is queued first, then wait two animation
 * frames (matching `browser/state.ts`'s frame settle) so a `claim()` right after `person()` or
 * `script()` sees the drawn DOM under `specimen run`, `page-check` and Storybook alike.
 */
const settleRender = async (): Promise<void> => {
	if (typeof requestAnimationFrame !== 'function') return;
	await Promise.resolve();
	await frame();
	await frame();
};

/**
 * For a retained story's play: link an assertion to the obligation it proves, so coverage can
 * count it. Call this after the assertion, since a failed assertion throws first and never
 * reaches it. Without this, a play keeps its test result and what it proves stays unknown.
 *
 *     await expect(button).toHaveAttribute('disabled');
 *     claim(button, 'property:disabled=true', 'disabled-attribute');
 *
 * It does nothing outside Specimen, so a story that uses it still runs under Storybook.
 */
export function claim(target: Element, obligation: string, expectation: string): void;
/**
 * With a check, `claim()` runs it: a guide statement (`guide:<id>`) is verified only by the check
 * its claim carries, so a `guide:` claim needs one. It records the claim only when the check
 * holds (it fails by throwing, or by returning `false`), and rethrows when it does not, so the
 * story fails. Outside Specimen it still runs the check, so the story keeps its assertion under
 * any runner.
 *
 *     await claim(combobox, 'guide:combobox.label-required', 'named-by-label', () =>
 *       expect(input).toHaveAccessibleName('Supplier'));
 */
export function claim(
	target: Element,
	obligation: string,
	expectation: string,
	check: () => unknown
): Promise<void>;
export function claim(
	target: Element,
	obligation: string,
	expectation: string,
	check?: () => unknown
): void | Promise<void> {
	// A guide statement and a declared state are verified only by the check a claim carries.
	const guide = obligation.startsWith('guide:') || obligation.startsWith('state:');
	if (check === undefined) {
		hook()?.(target, obligation, expectation, ...(guide ? [false] : []));
		return;
	}
	return (async () => {
		// A check fails by throwing, as `expect()` does; one that returns `false` fails too.
		if ((await check()) === false)
			throw new Error(`The check for '${obligation}' (${expectation}) returned false.`);
		hook()?.(target, obligation, expectation, ...(guide ? [true] : []));
	})();
}

/**
 * For a play: change a declared property as a person would, and let Specimen record what the
 * component announced (`component-state@1`). It runs `act`, such as a click or typing, and
 * records the property before and after, and every watched event from the host from the start
 * of `act` until the page has settled. `act` may wait for the component's own timer.
 *
 *     await person(select, 'value', () => userEvent.click(secondOption));
 *
 * Without a state recorder (such as under `specimen run` or Storybook), it runs `act` and waits
 * two animation frames for the component to draw.
 */
export async function person(
	element: Element,
	property: string,
	act: () => unknown
): Promise<void> {
	const recorder = stateHook();
	if (!recorder) {
		await act();
		await settleRender();
		return;
	}
	await recorder.person(element, property, act);
}

/**
 * For a play: assign a declared property from script, and let Specimen record that the component
 * applied it and stayed quiet, or, for a lifecycle entry, echoed it once (`component-state@1`).
 * It reads the property, assigns `value`, records every watched event from the host until the
 * page has settled, then reads the property back, with the form entries of a declared control.
 * Link the assertion on what is shown with `claim(element, 'state:<property>', …, check)`.
 *
 *     await script(select, 'value', 'b');
 *     await claim(select, 'state:value', 'shows-b', () => expect(trigger).toHaveTextContent('B'));
 *
 * Without a state recorder (such as under `specimen run` or Storybook), it assigns the value and
 * waits two animation frames for the component to draw.
 */
export async function script(element: Element, property: string, value: unknown): Promise<void> {
	const recorder = stateHook();
	if (!recorder) {
		Reflect.set(element, property, value);
		await settleRender();
		return;
	}
	await recorder.script(element, property, value);
}
