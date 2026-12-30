/**
 * @fileoverview The model services a person can keep a key for, and what an app may ask of each (app keys amendment, 3).
 *
 * An app or a deployment can never add to this list: an app that named an address could have a key sent there. This folder
 * needs only Node, so that a companion can copy it from `dist` and use it without Loam's packages.
 */

export type ModelServiceId = 'anthropic' | 'openai' | 'gemini';

export interface ModelService {
	readonly id: ModelServiceId;
	readonly title: string;
	/** Who a person has the account with. */
	readonly company: string;
	/** Where a person makes a key. */
	readonly site: string;
	readonly host: string;
	/** The header that holds the key, and what stands before it there. */
	readonly header: readonly [name: string, before: string];
	/** The requests an app may send, all of them `POST`: each matches a whole raw target after `/<service>`. */
	readonly requests: readonly RegExp[];
	/** The service's own headers that an app may set. */
	readonly headers: readonly string[];
	/** A list of models, which costs nothing. It is for the host alone, to check a new key. */
	readonly check: { readonly path: string; readonly headers: Readonly<Record<string, string>> };
}

const MODEL = '[A-Za-z0-9._-]{1,128}';

export const MODEL_SERVICES: Readonly<Record<ModelServiceId, ModelService>> = {
	anthropic: {
		id: 'anthropic',
		title: 'Anthropic',
		company: 'Anthropic',
		site: 'https://platform.claude.com/settings/keys',
		host: 'api.anthropic.com',
		header: ['x-api-key', ''],
		requests: [/^\/v1\/messages$/],
		headers: ['anthropic-version', 'anthropic-workspace-id'],
		check: { path: '/v1/models?limit=1', headers: { 'anthropic-version': '2023-06-01' } },
	},
	gemini: {
		id: 'gemini',
		title: 'Google Gemini',
		company: 'Google',
		site: 'https://aistudio.google.com/apikey',
		host: 'generativelanguage.googleapis.com',
		header: ['x-goog-api-key', ''],
		requests: [
			/^\/v1beta\/interactions$/,
			new RegExp(`^/v1beta/models/${MODEL}:generateContent$`),
			new RegExp(`^/v1beta/models/${MODEL}:streamGenerateContent(?:\\?alt=sse)?$`),
		],
		headers: ['api-revision'],
		check: { path: '/v1beta/models?pageSize=1', headers: {} },
	},
	openai: {
		id: 'openai',
		title: 'OpenAI',
		company: 'OpenAI',
		site: 'https://platform.openai.com/api-keys',
		host: 'api.openai.com',
		header: ['authorization', 'Bearer '],
		requests: [/^\/v1\/responses$/],
		headers: [],
		check: { path: '/v1/models', headers: {} },
	},
};

export const modelService = (id: unknown): ModelService | undefined =>
	typeof id === 'string' && Object.hasOwn(MODEL_SERVICES, id)
		? MODEL_SERVICES[id as ModelServiceId]
		: undefined;

/** The longest key: Windows keeps 2,560 bytes, at two for each character. */
export const KEY_MAX = 1280;

/** A key: printable ASCII with no space, quote or backslash, as every service's keys are (`copilot-key.ts`). */
export const KEY = /^[!#-[\]-~]{8,1280}$/;

/**
 * Whether an answer says that the key is a bad one (5.4). A `403` does not: services send it for billing, a country or a
 * policy, and the person needs to read why.
 */
export const badKey = (service: ModelServiceId, status: number, body: string): boolean =>
	status === 401 ||
	(service === 'gemini' && status === 400 && /"reason"\s*:\s*"API_KEY_INVALID"/.test(body));

/** How much of a key an answer may repeat. */
const REPEATED = 12;

/** Whether `text` holds part of `key`, as some services' errors do. */
export function repeats(text: string, key: string): boolean {
	const plain = text.replaceAll('\\/', '/');
	const length = Math.min(REPEATED, key.length);
	for (let at = 0; at + length <= key.length; at += 1)
		if (plain.includes(key.slice(at, at + length))) return true;
	return false;
}
