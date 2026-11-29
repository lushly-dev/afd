/**
 * @fileoverview Native Loam app entry for Health (`@lushly-dev/loam-app-health`).
 * Top-level code never touches the DOM or the global `customElements` registry.
 */
import { defineApp } from '@lushly-dev/loam-sdk';
import { handlers } from './handlers.js';

export default defineApp({
	sdk: 1,
	handlers,
	async activate(context) {
		await context.kit.define([
			'violet-badge',
			'violet-button',
			'violet-divider',
			'violet-empty-state',
			'violet-option',
			'violet-select',
			'violet-switch',
			'violet-text-area',
			'violet-text-field',
		]);
		const { defineHealthElements } = await import('./elements/index.js');
		await defineHealthElements(context);
	},
});
