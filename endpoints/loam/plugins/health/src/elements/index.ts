/**
 * @fileoverview Defines `health-dashboard-main` in the app's scoped `CustomElementRegistry`
 * (never the global `customElements` registry).
 */
import { FASTElement } from '@lushly-dev/fast-element';
import type { AppContextV1 } from '@lushly-dev/loam-sdk';
import { HealthDashboardMain, healthDashboardMainDefinition } from './health-dashboard-main.js';

export { HealthDashboardMain };

export async function defineHealthElements(context: AppContextV1): Promise<void> {
	const { registry } = context;
	const shadowOptions = { mode: 'open' as const, customElementRegistry: registry };
	await FASTElement.define(HealthDashboardMain, {
		...healthDashboardMainDefinition,
		registry,
		shadowOptions,
	});
}
