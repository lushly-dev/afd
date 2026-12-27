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
		// An older Loam has no frame for a message's HTML, and refuses the name: messages are then shown as text.
		await context.kit.define(['loam-content-frame']).catch(() => {});
		const { defineMailElements } = await import('./elements.js');
		await defineMailElements(context);
	},
});
