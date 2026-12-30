/**
 * @fileoverview The page's half of a person's own keys (app keys amendment, 5.1): what the Keys section asks the host that
 * serves this page. A chunk of its own, which loads when somebody opens that section. No key ever passes through here: a
 * person types one in a window of the host's.
 */

import type { ModelKeyListV1, ModelKeysV1 } from '@lushly-dev/loam-kernel';

const LOST = {
	code: 'KEYS_UNAVAILABLE',
	message: 'Loam did not answer.',
	suggestion: 'Try again. If it keeps happening, start Loam again.',
};

export function modelKeys(base: string, window: Window): ModelKeysV1 {
	const at = new URL('api/keys', base).href;
	const ask: (method: string, path?: string, body?: unknown) => ReturnType<ModelKeysV1['read']> =
		async (method, path = '', body) => {
			try {
				const response = await window.fetch(`${at}${path}`, {
					method,
					cache: 'no-store',
					redirect: 'error',
					...(body === undefined ? {} : { body: JSON.stringify(body) }),
				});
				const said = (await response.json()) as ModelKeyListV1 & { error?: typeof LOST };
				if (response.ok && said.version === 1) return { success: true, data: said };
				if (said.error) return { success: false, error: said.error };
			} catch {}
			return { success: false, error: LOST };
		};
	return {
		read: () => ask('GET'),
		choose: (instance, uses) => ask('PUT', `/apps/${encodeURIComponent(instance)}`, { uses }),
		remove: (service) => ask('DELETE', `/${encodeURIComponent(service)}`),
		add(service) {
			// With `noopener` the two windows can't reach each other, and nobody here learns whether it opened.
			window.open(
				`${at}/add/${encodeURIComponent(service)}`,
				'_blank',
				'popup,noopener,width=520,height=420'
			);
		},
	};
}
