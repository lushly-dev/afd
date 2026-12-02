/**
 * Vercel Node runtime entry point for the Violet API.
 */

import { createApp } from './app.js';
import { initializeApiCore } from './core.js';
import { getProcessEnvBindings } from './env.js';

initializeApiCore();

const app = createApp();
type AppRequest = Parameters<typeof app.fetch>[0];

export default {
	fetch(request: AppRequest) {
		return app.fetch(request, getProcessEnvBindings());
	},
};

export { app };
