/**
 * @fileoverview MCP resources and the Skills extension's methods (`spec/mcp-resources.md`).
 *
 * A server given `resources` serves a {@link ResourceProvider}'s entries; one given `skills`
 * serves a {@link SkillCatalog} through `skills/list`, `skills/get` and the skill files as
 * resources. A server given either declares the `resources` capability (`listChanged: false`, and
 * `subscribe: false` unless the opt-in `resource-subscriptions` profile is enabled on a supported
 * transport; see `spec/resource-subscriptions.md`), and one given a catalog also declares
 * `io.modelcontextprotocol/skills`.
 *
 * A read runs no command, middleware, confirmation, approval or journal entry, and
 * `createContext` does not run for it; failures are JSON-RPC errors, never `CommandResult`s. An
 * unknown URI is `-32602` with `data.uri` on both MCP eras.
 */

import { ProtocolError, ProtocolErrorCode, type Server } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Credentials } from './mcp-auth-rules.js';
import { checkMetaEntry } from './meta-keys.js';
import type { ResourceSubscriptionConfig } from './resource-subscriptions-types.js';
import type { ScopeView } from './scope-view.js';
import { DIGEST_META_KEY, SKILLS_EXTENSION_ID, type SkillCatalog, sha256Digest } from './skills.js';

/** The MIME type MCP Apps requires of a `ui://` resource. */
export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';

/**
 * One item of `resources/list` (`spec/mcp-resources.md`, R2).
 *
 * The server checks the entries when it is built and each time it lists them, and refuses the
 * whole list with `-32603` when one breaks a rule.
 */
export interface ResourceEntry {
	/** An absolute URI with a scheme and no whitespace or control character, unique in the server. */
	uri: string;
	/** Non-empty. */
	name: string;
	title?: string;
	description?: string;
	icons?: unknown[];
	annotations?: Record<string, unknown>;
	/** SHOULD be set. A `ui://` entry needs {@link MCP_APP_MIME_TYPE}. */
	mimeType?: string;
	/**
	 * The length in bytes of what a read returns. Filled in from `content` when that is given; when
	 * both are, they must agree.
	 */
	size?: number;
	/**
	 * Extra `_meta` entries under the key rule (T2), where `ui` is not allowed. The server adds
	 * `dev.afd/digest` for an entry with `content`.
	 */
	_meta?: Record<string, unknown>;
	/**
	 * The resource's bytes, when the provider has them up front: the server serves them, lists the
	 * `size` and sets `dev.afd/digest`. A string is stored as UTF-8. Without it, a read calls
	 * {@link ResourceProvider.read}.
	 */
	content?: string | Uint8Array;
}

/**
 * One item of `resources/templates/list` (`spec/mcp-resources.md`, R5): the form of URIs the
 * provider reads without listing each one.
 */
export interface ResourceTemplate {
	/**
	 * An RFC 6570 URI template that starts with a literal scheme, unique in the server, such as
	 * `notes://image/{id}`. It tells a client which URIs to ask for; the server does not match a
	 * read against it, so {@link ResourceProvider.read} still checks every URI it is given.
	 */
	uriTemplate: string;
	/** Non-empty. */
	name: string;
	title?: string;
	description?: string;
	icons?: unknown[];
	annotations?: Record<string, unknown>;
	/** Set only when every URI of this form has this type. A `ui://` template needs {@link MCP_APP_MIME_TYPE}. */
	mimeType?: string;
	/** Extra `_meta` entries under the key rule (T2), where `ui` is not allowed. */
	_meta?: Record<string, unknown>;
}

/** What {@link ResourceProvider.read} returns: the bytes of one resource. */
export interface ResourceContents {
	/** Sent as `text` when valid UTF-8, otherwise as `blob` (standard base64). */
	content: string | Uint8Array;
	/** Used only when the resource has no listed entry (the entry's is used otherwise). */
	mimeType?: string;
	/**
	 * `_meta` of the content item under the key rule, where `ui` is allowed so an MCP Apps view can
	 * carry its `_meta.ui` (`csp`, `permissions`, `domain`, `prefersBorder`).
	 */
	_meta?: Record<string, unknown>;
}

/**
 * Who is listing or reading resources: what a {@link ResourceProvider} may gate on
 * (`spec/authorization.md`, M6, "Other methods"; `spec/mcp-resources.md`, R3/R4). Fields can be
 * added without breaking providers.
 */
export interface ResourceCaller {
	/**
	 * The verified credentials of the request on a server configured with MCP authorization;
	 * `undefined` on unauthenticated servers and over stdio.
	 */
	readonly credentials?: Credentials;
}

/**
 * What a server is given to serve resources (`spec/mcp-resources.md`, "Terms").
 *
 * `list` is called with no `caller` at server startup (to check static entries) and with a
 * {@link ResourceCaller} on each `resources/list` and `resources/read` request so a provider may
 * filter entries per caller on an authorized server. The list MUST NOT vary by connection, 2025
 * session or `_meta["dev.afd/context"]`. An entry with `content` is served by the server; any
 * other is read through `read`.
 */
export interface ResourceProvider {
	/** The entries, in the order `resources/list` returns them. */
	list(caller?: ResourceCaller): readonly ResourceEntry[];
	/**
	 * The templates `resources/templates/list` answers, in this order. They are read and checked
	 * once, when the server is built, and are the same for every caller: name nothing in them that
	 * a caller may not know.
	 */
	readonly templates?: readonly ResourceTemplate[];
	/**
	 * The content at `uri`, or `undefined` when the provider serves nothing there (`-32602`). A
	 * server MAY serve a URI it does not list, so this is called for every URI that is not a skill
	 * file and not an entry with `content`. Return `undefined` for a resource `caller` may not
	 * read so that it answers identically to an absent URI. A throw is `-32603`, reported to
	 * `onError`.
	 */
	read?(
		uri: string,
		caller?: ResourceCaller
	): ResourceContents | undefined | Promise<ResourceContents | undefined>;
	/**
	 * Optional opt-in resource subscription configuration (`spec/resource-subscriptions.md`, RS1).
	 * Equivalent to passing `resourceSubscriptions` on `createMcpServer` / `createMcpHandler`;
	 * specify one or the other, not both.
	 */
	readonly subscriptions?: ResourceSubscriptionConfig;
}

/** What `createMcpServer` and `createMcpHandler` take as `resources`: a provider, or static entries. */
export type ResourcesOption = ResourceProvider | readonly ResourceEntry[];

const utf8 = new TextEncoder();

function bytesOf(content: string | Uint8Array): Uint8Array {
	return typeof content === 'string' ? utf8.encode(content) : content;
}

/** The scheme of an absolute URI, when `uri` has one that RFC 3986 allows and no whitespace or control character (R2). */
export function resourceUriScheme(uri: string): string | undefined {
	const match = /^([A-Za-z][A-Za-z0-9+.-]*):(.*)$/su.exec(uri);
	if (!match || /[\p{White_Space}\p{Cc}]/u.test(match[2] as string)) return undefined;
	return match[1];
}

/** The rules a resource entry and a resource template share (R2, R5). @throws What `fail` makes. */
function checkDescription(
	item: ResourceEntry | ResourceTemplate,
	scheme: string,
	fail: (rule: string) => Error
): void {
	if (typeof item.name !== 'string' || item.name === '') throw fail('the name must not be empty');
	for (const field of ['title', 'description', 'mimeType'] as const) {
		if (item[field] !== undefined && typeof item[field] !== 'string') {
			throw fail(`${field} must be a string`);
		}
	}
	if (scheme.toLowerCase() === 'skill') {
		throw fail('the skill:// scheme belongs to the skill catalog (the skills option)');
	}
	if (scheme.toLowerCase() === 'ui' && item.mimeType !== MCP_APP_MIME_TYPE) {
		throw fail(`a ui:// resource must have the mimeType ${MCP_APP_MIME_TYPE}`);
	}
	if (item._meta === undefined) return;
	if (item._meta === null || typeof item._meta !== 'object' || Array.isArray(item._meta)) {
		throw fail('_meta must be an object');
	}
	for (const [key, value] of Object.entries(item._meta)) {
		const reason = checkMetaEntry(key, value, false);
		if (reason) throw fail(reason);
	}
}

const VARNAME = '(?:\\w|%[0-9A-Fa-f]{2})(?:\\.?(?:\\w|%[0-9A-Fa-f]{2}))*';
const VARSPEC = `${VARNAME}(?::[1-9]\\d{0,3}|\\*)?`;
/** RFC 6570 with its erratum 6937, which allows `'`: literals, and expressions with the operators of levels 1 to 4. */
const URI_TEMPLATE = new RegExp(
	`^(?:[^\\p{Cc}\\p{Cs}\\p{White_Space}"%<>\\\\^\`{|}]|%[0-9A-Fa-f]{2}|\\{[+#./;?&]?${VARSPEC}(?:,${VARSPEC})*\\})*$`,
	'u'
);

/** Check a provider's templates against R5. @throws An error naming the template. */
function checkTemplates(templates: readonly ResourceTemplate[]): void {
	if (!Array.isArray(templates)) throw new Error('resources: templates must be an array');
	const seen = new Set<string>();
	for (const template of templates) {
		const uri = (template as { uriTemplate?: unknown } | null)?.uriTemplate;
		const fail = (rule: string) => new Error(`resource template "${String(uri)}": ${rule}`);
		if (typeof uri !== 'string') throw fail('the uriTemplate must be a string');
		if (!URI_TEMPLATE.test(uri)) throw fail('the uriTemplate must be an RFC 6570 URI template');
		const scheme = resourceUriScheme(uri);
		if (scheme === undefined) throw fail('the uriTemplate must start with a literal scheme');
		if (seen.has(uri)) throw fail('the uriTemplate is used by another template');
		seen.add(uri);
		checkDescription(template, scheme, fail);
	}
}

/** The fields a resource entry and a resource template share, as their lists send them. */
function descriptionOf(item: ResourceEntry | ResourceTemplate): Record<string, unknown> {
	return {
		name: item.name,
		...(item.title !== undefined && { title: item.title }),
		...(item.description !== undefined && { description: item.description }),
		...(item.icons !== undefined && { icons: item.icons }),
		...(item.annotations !== undefined && { annotations: item.annotations }),
		...(item.mimeType !== undefined && { mimeType: item.mimeType }),
	};
}

/** The `resources/templates/list` item of a template: a copy, so nothing changes it once it is checked. */
function templateItem(template: ResourceTemplate): Record<string, unknown> {
	return structuredClone({
		uriTemplate: template.uriTemplate,
		...descriptionOf(template),
		...(template._meta && Object.keys(template._meta).length > 0 && { _meta: template._meta }),
	});
}

/** Check a provider's entries against R2. @throws An error naming the entry. */
export function checkEntries(entries: readonly ResourceEntry[]): void {
	if (!Array.isArray(entries)) throw new Error('resources: list() must return an array of entries');
	const seen = new Set<string>();
	for (const entry of entries) {
		const uri = (entry as { uri?: unknown } | null)?.uri;
		const fail = (rule: string) => new Error(`resource "${String(uri)}": ${rule}`);
		if (typeof uri !== 'string') throw fail('the uri must be a string');
		const scheme = resourceUriScheme(uri);
		if (scheme === undefined) throw fail('the uri must be an absolute URI with a scheme');
		if (seen.has(uri)) throw fail('the uri is used by another entry');
		seen.add(uri);
		checkDescription(entry, scheme, fail);
		if (entry.size !== undefined && !(Number.isSafeInteger(entry.size) && entry.size >= 0)) {
			throw fail('the size must be a non-negative integer');
		}
		if (entry.content !== undefined) {
			if (typeof entry.content !== 'string' && !(entry.content instanceof Uint8Array)) {
				throw fail('content must be a string or a Uint8Array');
			}
			if (entry.size !== undefined && entry.size !== bytesOf(entry.content).length) {
				throw fail("the size must equal the length of the content's bytes");
			}
		}
	}
}

/** One `contents` item: `text` when the bytes are valid UTF-8, otherwise `blob`. */
function contentItem(
	uri: string,
	mimeType: string | undefined,
	bytes: Uint8Array,
	meta?: Record<string, unknown>
): Record<string, unknown> {
	const item: Record<string, unknown> = { uri };
	if (mimeType !== undefined) item.mimeType = mimeType;
	try {
		item.text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
	} catch {
		item.blob = Buffer.from(bytes).toString('base64');
	}
	if (meta && Object.keys(meta).length > 0) item._meta = meta;
	return item;
}

/** The `resources/list` item of an entry: its fields, the size and digest of its bytes, and `_meta`. */
function listItem(entry: ResourceEntry): Record<string, unknown> {
	const bytes = entry.content === undefined ? undefined : bytesOf(entry.content);
	const meta = {
		...entry._meta,
		...(bytes && { [DIGEST_META_KEY]: sha256Digest(bytes) }),
	};
	return {
		uri: entry.uri,
		...descriptionOf(entry),
		...((bytes ?? entry.size) !== undefined && { size: bytes ? bytes.length : entry.size }),
		...(Object.keys(meta).length > 0 && { _meta: meta }),
	};
}

function notFound(uri: string): ProtocolError {
	return new ProtocolError(ProtocolErrorCode.InvalidParams, 'Resource not found', { uri });
}

function refuseCursor(cursor: unknown): void {
	if (cursor === undefined) return;
	throw new ProtocolError(
		ProtocolErrorCode.InvalidParams,
		'This server returns one page and never issues a cursor'
	);
}

/** The cache fields of a modern-era result (R3/S3): private & uncached when `authorize` gates admission. */
function hints(modern: boolean, ttlMs: number, hasAuthorize = false): Record<string, unknown> {
	if (!modern) return {};
	return hasAuthorize ? { ttlMs: 0, cacheScope: 'private' } : { ttlMs, cacheScope: 'public' };
}

/** What a server serves beyond tools. */
export interface ResourceService {
	/** The capabilities to declare in `server/discover` and `initialize` (R1, S1). */
	readonly capabilities: Record<string, unknown>;
	/** Whether this service has a {@link ResourceProvider} attached (as opposed to skills only). */
	readonly hasProvider: boolean;
	/** The attached {@link ResourceProvider}, when one was supplied. */
	readonly provider?: ResourceProvider;
	/** Install the handlers on one `Server` instance. */
	install(server: Server, options: ResourceServing): void;
}

/** Decision returned by {@link ResourceAuthorizer}. */
export type ResourceAuthorization = { ok: true } | { ok: false; code: string; message: string };

/**
 * Optional per-request authorization check for MCP resources, skills, and HTTP resource
 * subscriptions (`resources/list`, `resources/templates/list`, `resources/read`, `skills/list`,
 * `skills/get`, `resources/directory/read`, and `subscriptions/listen` admission plus per-delivery
 * revocation re-checks), invoked with the request's verified {@link Credentials} after bearer
 * verification and scope checks.
 */
export type ResourceAuthorizer = (
	credentials: Credentials
) => ResourceAuthorization | Promise<ResourceAuthorization>;

/** How one `Server` instance serves resources. */
export interface ResourceServing {
	/** Whether the instance serves MCP 2026-07-28 (cache fields on results). */
	modern: boolean;
	/** The error a failure while serving becomes (`-32603`, reported to `onError`). */
	internalError(error: unknown): ProtocolError;
	/** The current request's scope view, when MCP authorization is configured on HTTP. */
	requestView?: () => ScopeView | undefined;
	/** Whether MCP authorization is configured on this server (R3/R4 `cacheScope`). */
	authConfigured?: boolean;
	/** Whether requests must carry an admitted scope view (HTTP with `auth`, M1 fail-closed). */
	requireView?: boolean;
	/** Optional per-request authorization hook on verified credentials for resources and skills. */
	authorize?: ResourceAuthorizer;
}

/** Look up the provider's entries, checked again each time because a provider may change them. */
function providerOf(option: ResourcesOption | undefined): ResourceProvider | undefined {
	if (option === undefined) return undefined;
	if (Array.isArray(option)) {
		const entries = [...(option as readonly ResourceEntry[])];
		return { list: () => entries };
	}
	return option as ResourceProvider;
}

/**
 * Build the resource service, or `undefined` when the server was given neither a provider nor a
 * catalog.
 *
 * @throws An error naming the entry or template, when one breaks a rule of R2 or R5.
 */
export function createResourceService(
	option: ResourcesOption | undefined,
	skills: SkillCatalog | undefined,
	ttlMs: number
): ResourceService | undefined {
	const provider = providerOf(option);
	if (!provider && !skills) return undefined;
	if (provider && typeof provider.list !== 'function') {
		throw new Error('resources: expected an array of entries or an object with list()');
	}
	if (provider) checkEntries(provider.list());
	const declared = provider?.templates ?? [];
	checkTemplates(declared);
	const templates = declared.map(templateItem);

	const entriesOf = (caller: ResourceCaller): readonly ResourceEntry[] => {
		if (!provider) return [];
		const entries = provider.list(caller);
		checkEntries(entries);
		return entries;
	};

	async function readItem(
		uri: string,
		caller: ResourceCaller
	): Promise<{ item: Record<string, unknown>; fromProvider: boolean }> {
		const file = skills?.file(uri);
		if (file) return { item: contentItem(uri, file.mimeType, file.bytes), fromProvider: false };
		// The `skill://` scheme is the catalog's alone (R2): a provider is never asked for it.
		if (!provider || resourceUriScheme(uri)?.toLowerCase() === 'skill') throw notFound(uri);
		const entry = entriesOf(caller).find((item) => item.uri === uri);
		if (entry?.content !== undefined) {
			return {
				item: contentItem(uri, entry.mimeType, bytesOf(entry.content)),
				fromProvider: true,
			};
		}
		const contents = await provider.read?.(uri, caller);
		if (!contents) throw notFound(uri);
		if (contents._meta !== undefined) {
			for (const [key, value] of Object.entries(contents._meta)) {
				const reason = checkMetaEntry(key, value, true);
				if (reason) throw new Error(`resource "${uri}": ${reason}`);
			}
		}
		const bytes = bytesOf(contents.content);
		if (entry?.size !== undefined && entry.size !== bytes.length) {
			throw new Error(
				`resource "${uri}": the listed size is ${entry.size} but the read returned ${bytes.length} bytes`
			);
		}
		return {
			item: contentItem(uri, entry?.mimeType ?? contents.mimeType, bytes, contents._meta),
			fromProvider: true,
		};
	}

	const uriParams = z.looseObject({ uri: z.string() });
	const listParams = z.looseObject({ cursor: z.string().optional() });

	return {
		capabilities: {
			resources: { subscribe: false, listChanged: false },
			...(skills && {
				extensions: {
					[SKILLS_EXTENSION_ID]: skills.directoryRead ? { directoryRead: true } : {},
				},
			}),
		},
		hasProvider: provider !== undefined,
		provider,
		install(
			server,
			{ modern, internalError, requestView, authConfigured, requireView, authorize }
		) {
			const checkRequestScope = (): ScopeView | undefined => {
				const view = requestView?.();
				if (requireView && !view?.credentials) {
					// M1 fail-closed: an authorized HTTP lane never serves resources without admitted credentials.
					throw new ProtocolError(
						ProtocolErrorCode.InvalidRequest,
						'This server requires a verified access token',
						{ code: 'UNAUTHORIZED' }
					);
				}
				const decision = view?.decideRequest();
				if (view && decision && decision !== 'proceed') {
					const error = view.insufficientScope(decision.forbidden);
					throw new ProtocolError(ProtocolErrorCode.InvalidRequest, error.message, {
						code: error.code,
						suggestion: error.suggestion,
						scopes: error.details?.scopes ?? decision.forbidden,
					});
				}
				return view;
			};
			const callerFor = (view: ScopeView | undefined): ResourceCaller =>
				Object.freeze(view?.credentials ? { credentials: view.credentials } : {});
			// R3/R4: fail safe to "private" whenever a provider is attached on an authorized server
			// or a request carries verified credentials; static SkillCatalog reads stay "public".
			const providerIsPrivate = (caller: ResourceCaller): boolean =>
				provider !== undefined && (authConfigured === true || caller.credentials !== undefined);
			const guarded = async <T>(
				work: (view: ScopeView | undefined) => T | Promise<T>
			): Promise<T> => {
				try {
					const view = checkRequestScope();
					if (authorize) {
						if (!view?.credentials) {
							throw new ProtocolError(
								ProtocolErrorCode.InvalidRequest,
								'This server requires a verified access token',
								{ code: 'UNAUTHORIZED' }
							);
						}
						const authorized = await authorize(view.credentials);
						if (!authorized || typeof authorized !== 'object') {
							throw new Error('authorize hook returned an invalid decision');
						}
						if (authorized.ok !== true) {
							if (
								authorized.ok === false &&
								typeof authorized.code === 'string' &&
								authorized.code.length > 0 &&
								typeof authorized.message === 'string' &&
								authorized.message.length > 0
							) {
								throw new ProtocolError(ProtocolErrorCode.InvalidRequest, authorized.message, {
									code: authorized.code,
								});
							}
							throw new Error('authorize hook returned an invalid decision');
						}
					}
					return await work(view);
				} catch (error) {
					throw error instanceof ProtocolError ? error : internalError(error);
				}
			};
			const complete = <T extends Record<string, unknown>>(
				result: T
			): T & Record<string, unknown> => ({
				...result,
				...hints(modern, ttlMs, Boolean(authorize)),
			});

			server.setRequestHandler('resources/list', (request) =>
				guarded((view) => {
					refuseCursor(request.params?.cursor);
					const caller = callerFor(view);
					const cache = authorize
						? { ttlMs: 0, cacheScope: 'private' as const }
						: {
								ttlMs,
								cacheScope: providerIsPrivate(caller) ? ('private' as const) : ('public' as const),
							};
					return {
						resources: [...entriesOf(caller).map(listItem), ...(skills?.resources() ?? [])],
						...(modern && cache),
					} as never;
				})
			);
			server.setRequestHandler('resources/templates/list', (request) =>
				guarded(() => {
					refuseCursor(request.params?.cursor);
					return {
						resourceTemplates: templates,
						...(modern && authorize && { ttlMs: 0, cacheScope: 'private' }),
					} as never;
				})
			);
			server.setRequestHandler('resources/read', (request) =>
				guarded(async (view) => {
					const caller = callerFor(view);
					const { item, fromProvider } = await readItem(request.params.uri, caller);
					const cache = authorize
						? { ttlMs: 0, cacheScope: 'private' as const }
						: {
								ttlMs,
								cacheScope:
									fromProvider && providerIsPrivate(caller)
										? ('private' as const)
										: ('public' as const),
							};
					return {
						contents: [item],
						...(modern && cache),
					} as never;
				})
			);

			if (!skills) return;
			server.setRequestHandler('skills/list', { params: listParams }, (params) =>
				guarded(() => {
					refuseCursor(params.cursor);
					return complete({ skills: skills.entries() });
				})
			);
			server.setRequestHandler('skills/get', { params: uriParams }, (params) =>
				guarded(() => {
					const entry = skills.entry(params.uri);
					if (!entry) throw notFound(params.uri);
					return complete({ skill: entry });
				})
			);
			if (skills.directoryRead) {
				server.setRequestHandler('resources/directory/read', { params: uriParams }, (params) =>
					guarded(() => {
						const children = skills.directory(params.uri);
						if (!children) throw notFound(params.uri);
						return complete({ resources: children });
					})
				);
			}
		},
	};
}

/** The cache hints the SDK applies to the standard resource results of a modern-era server. */
export function resourceCacheHints(ttlMs: number, privateProvider = false, hasAuthorize = false) {
	if (hasAuthorize) {
		const gated = { ttlMs: 0, cacheScope: 'private' } as const;
		return {
			'resources/list': gated,
			'resources/templates/list': gated,
			'resources/read': gated,
		} as const;
	}
	const publicHint = { ttlMs, cacheScope: 'public' } as const;
	const providerHint = { ttlMs, cacheScope: privateProvider ? 'private' : 'public' } as const;
	return {
		'resources/list': providerHint,
		'resources/templates/list': publicHint,
		'resources/read': providerHint,
	} as const;
}
