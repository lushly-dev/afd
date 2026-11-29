import { runTestHostChild } from '../../src/testing/index.js';
import { type FixtureConfig, startFixture } from './provider.js';
import { secureEndpoint, secureProviderFetch } from './provider-fetch.js';

void runTestHostChild<FixtureConfig, { instanceId: string }>({
	envVar: 'AFD_BA_INTERNAL_CONFIG',
	async start(config) {
		globalThis.fetch = secureProviderFetch(globalThis.fetch, {
			localOAuthOrigin: config.localOAuthOrigin,
			discoveryURL: config.discoveryURL,
			expectedIssuer: config.issuer,
		});
		if (!config.localOAuthOrigin) {
			secureEndpoint(config.discoveryURL);
			secureEndpoint(config.issuer);
			if (!(await fetch(config.discoveryURL ?? '')).ok)
				throw new Error('OIDC discovery preflight failed');
		}
		const fixture = await startFixture(config);
		return {
			payload: { instanceId: fixture.instanceId },
			close: () => fixture.close(),
		};
	},
});
