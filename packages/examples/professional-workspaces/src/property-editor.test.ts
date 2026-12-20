import type { VioletSlider } from '@lushly-dev/violet-elements/slider';
import type { VioletTextField } from '@lushly-dev/violet-elements/text-field';
import { describe, expect, it } from 'vitest';
import { bindEditor } from './property-editor.js';
import { createSession } from './session.js';

describe.each(['opacity', 'gain'] as const)('%s draft', (id) => {
	it('explains an invalid value again on blur even when change is omitted', () => {
		// Only the public event contract is needed here. The browser trial drives real keys.
		const field = new EventTarget() as VioletTextField;
		const slider = new EventTarget() as VioletSlider;
		const session = createSession(id, () => {});
		const sync = bindEditor(slider, field, session);
		sync();

		for (const draft of ['', '2.25']) {
			field.value = draft;
			field.dispatchEvent(new Event('input'));
			field.dispatchEvent(new Event('change'));
			expect(field.invalid).toBe(true);
			field.value = `${draft}1`;
			field.dispatchEvent(new Event('input'));
			field.value = draft;
			field.dispatchEvent(new Event('input'));
			field.dispatchEvent(new Event('focusout'));
			expect(field.invalid).toBe(true);
			expect(field.errorText).toContain('steps of');
			expect(field.value).toBe(draft);
			expect(slider.value).toBe(String(session.value));
			expect(session.counts.requests).toBe(0);
		}
	});
});
