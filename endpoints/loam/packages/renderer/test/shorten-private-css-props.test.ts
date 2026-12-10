import { describe, expect, it } from 'vitest';
import {
	deterministicShortPropName,
	shortenPrivateCssProps,
} from '../scripts/minify-css-templates.mjs';

describe('shortenPrivateCssProps production collision guard', () => {
	it('fails closed when a generated name collides with an existing short prop in a matching module', () => {
		const shortForTarget = deterministicShortPropName('--_target-size');
		const plugin = shortenPrivateCssProps() as unknown as {
			buildStart(): void;
			transform(code: string, id: string): { code: string; map: null } | null;
			generateBundle(): void;
		};
		plugin.buildStart();
		plugin.transform(
			`:host{--_target-size:1px;${shortForTarget}:2px;}`,
			'/pkg/violet-elements/dist/button/violet-button.js'
		);
		expect(() => plugin.generateBundle()).toThrow(/collides with an existing property/);
	});
});
