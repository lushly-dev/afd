import authEmail from '@convex-dev/auth/components/email/convex.config.js';
import authGithub from '@convex-dev/auth/components/github/convex.config.js';
import authPassword from '@convex-dev/auth/components/password/convex.config.js';
import auth from '@convex-dev/auth/convex.config.js';
import { defineApp } from 'convex/server';
import { v } from 'convex/values';

// The GitHub component requires its client credentials, so the deployment always sets these
// two variables. A run without OAuth sets them to placeholder values and leaves the
// OAuth scenario unconfigured on the runner (README.md).
const app = defineApp({
	env: {
		AUTH_GITHUB_CLIENT_ID: v.string(),
		AUTH_GITHUB_CLIENT_SECRET: v.string(),
	},
});

app.use(auth);
app.use(authEmail);
app.use(authPassword);
app.use(authGithub, {
	httpPrefix: '/oauth/github',
	env: {
		CLIENT_ID: app.env.AUTH_GITHUB_CLIENT_ID,
		CLIENT_SECRET: app.env.AUTH_GITHUB_CLIENT_SECRET,
	},
});

export default app;
