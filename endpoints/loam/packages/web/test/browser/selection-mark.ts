import type { Locator } from 'playwright';
import { expect } from 'vitest';

/** Read the settled paint, including on a control exposed through a shadow part. */
async function selectionPaint(selected: Locator) {
	return selected.evaluate(async (button) => {
		// Let the previous palette finish transitioning when forced colors change mid-test.
		await Promise.allSettled(
			button
				.getAnimations()
				.filter((motion) => motion instanceof CSSTransition)
				.map((transition) => transition.finished)
		);
		const row = getComputedStyle(button);
		const bar = getComputedStyle(button, '::before');
		return {
			content: bar.content,
			after: getComputedStyle(button, '::after').content,
			shadow: row.boxShadow,
			even:
				row.borderInlineStartWidth === row.borderInlineEndWidth &&
				row.borderInlineStartColor === row.borderInlineEndColor,
			height: Number.parseFloat(bar.height),
			width: Number.parseFloat(bar.width),
			available: button.clientHeight - 2 * Number.parseFloat(row.borderTopLeftRadius),
			pointer: bar.pointerEvents,
			color: bar.backgroundColor,
			foreground: row.color,
			forced: matchMedia('(forced-colors: active)').matches,
			surface: row.backgroundColor,
		};
	});
}

/** A layout toggle shows its state through the button surface and the glyph or label alone. */
export async function expectPressedToggle(toggle: Locator): Promise<void> {
	expect(await toggle.getAttribute('aria-pressed')).toBe('true');
	const paint = await selectionPaint(toggle);
	expect([paint.content, paint.after]).toEqual(['none', 'none']);
	expect(paint.even).toBe(true);
	expect(paint.shadow).toBe('none');
	expect(paint.surface).not.toBe('rgba(0, 0, 0, 0)');
	expect(paint.foreground).not.toBe(paint.surface);
}

/** A selected navigation row keeps its stroke clear of the corners. */
export async function expectSelectionMark(selected: Locator): Promise<void> {
	const mark = await selectionPaint(selected);
	expect(mark.content).toBe('""');
	expect(mark.even).toBe(true);
	expect(mark.height).toBeGreaterThan(mark.width);
	expect(mark.width).toBeGreaterThan(0);
	expect(mark.height).toBeLessThanOrEqual(mark.available);
	expect(mark.pointer).toBe('none');
	if (mark.forced) expect(mark.color).toBe(mark.foreground);
	expect(mark.color).not.toBe(mark.surface);
	expect(mark.color).not.toBe('rgba(0, 0, 0, 0)');
}
