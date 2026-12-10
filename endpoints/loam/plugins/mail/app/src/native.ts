/** @fileoverview Mail's app as a native app: its view loads in `activate` (phase 1 specification, 5.1). */

import { defineApp } from '@lushly-dev/loam-sdk';

export default defineApp({
	sdk: 1,
	handlers: {},
	async activate(context) {
		await context.kit.define([
			'loam-batch-review',
			'violet-button',
			'violet-checkbox',
			'violet-empty-state',
			'violet-option',
			'violet-select',
			'violet-text-field',
			'violet-text-area',
		]);
		const { defineMailElements } = await import('./elements.js');
		await defineMailElements(context);
	},
});
