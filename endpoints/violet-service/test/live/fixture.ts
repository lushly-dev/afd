/**
 * What the live gate (#3714) seeds into the running service and expects back.
 *
 * `serve.ts` seeds it; `service.live.test.ts` reads it. The keys are fixed
 * because the service they open listens only on 127.0.0.1 over a database
 * created for the run and dropped when it stops.
 */

/** One key per caller, each with only the scopes that caller documents. */
export const LIVE_KEYS = {
	/** Seeds the fixture through the REST routes. */
	admin: { token: 'vlt_live_gate_admin', scopes: ['nodes:write', 'tokens:write'] },
	/** What a page gives violet-runtime: GET /api/v1/nodes/{id}/tokens. */
	runtime: { token: 'vlt_live_gate_runtime', scopes: ['tokens:read'] },
	/** What tokens-sync.yml's VIOLET_API_KEY secret holds: "a key with the export:read scope". */
	sync: { token: 'vlt_live_gate_sync', scopes: ['export:read'] },
	/** An author's key for `violet --service` (#3715): imports a tree and changes and reads its tokens. */
	author: {
		token: 'vlt_live_gate_author',
		scopes: ['nodes:write', 'tokens:write', 'tokens:read'],
	},
	/**
	 * A page's key (#3631, phase B3): `theme:read` alone, bound to the base node, usable only from
	 * `LIVE_PAGE_ORIGIN`. Every visitor of the page can read it.
	 */
	page: {
		token: 'vlt_live_gate_page',
		scopes: ['theme:read'],
		node: 'live-gate-base',
		origins: ['https://app.example'],
	},
} as const;

/** The origin the page's key lists, and one it does not. */
export const LIVE_PAGE_ORIGIN = 'https://app.example';
export const LIVE_OTHER_ORIGIN = 'https://other.example';

/** A root and a theme under it that overrides one token and inherits the other. */
export const LIVE_NODES = {
	base: {
		id: 'live-gate-base',
		type: 'root',
		tokens: { 'color.surface': '#FFFFFF', 'color.brand': '#5B2EE5' },
	},
	dark: {
		id: 'live-gate-dark',
		type: 'theme',
		parentId: 'live-gate-base',
		tokens: {},
		overrides: { 'color.surface': '#101014' },
	},
} as const;

/** The tree an author loads through the service with `violet --service ... import tree` (#3715). */
export const LIVE_IMPORT = {
	files: [
		{
			name: 'live-cli-brand.tokens.json',
			content: JSON.stringify({ color: { accent: { $type: 'color', $value: '#0B6E4F' } } }),
		},
		{
			name: 'live-cli-brand-dark.tokens.json',
			content: JSON.stringify({
				$extensions: { 'dev.lushly.violet': { parent: 'live-cli-brand', type: 'theme' } },
				color: { text: { $type: 'color', $value: '#F4F4F5' } },
			}),
		},
	],
	override: { nodeId: 'live-cli-brand-dark', tokenId: 'color.accent', value: '#34D399' },
} as const;

/** The variable holding the service's base URL: `serve.ts` prints it as `VIOLET_LIVE_URL=<url>` once seeded. */
export const LIVE_URL_ENV = 'VIOLET_LIVE_URL';
