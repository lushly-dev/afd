/**
 * @fileoverview Conformance vector runner for `spec/vectors/resource-subscriptions.json`
 * (`spec/resource-subscriptions.md`, RS1 to RS6).
 *
 * Executes every vector section against real HTTP (`createMcpHandler` on loopback) and real
 * dual-era stdio (`serveModernStdio` on `InMemoryTransport`) lanes plus the exported rule helpers.
 */

import { success } from '@lushly-dev/afd-core';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { postJsonRpc, postModern, useCleanups } from '../../core/test-support/mcp-http.js';
import { loadVectors } from '../../core/test-support/vectors.js';
import { serveMcp, stdioWire } from '../test-support/mcp-clients.js';
import type { ContextField } from './context-fields.js';
import type { TokenVerifier } from './mcp-auth-jwt.js';
import type { Credentials } from './mcp-auth-rules.js';
import {
	DEFAULT_MAX_PENDING_EVENTS,
	DEFAULT_MAX_STREAM_LIFETIME_MS,
	DEFAULT_MAX_SUBSCRIPTIONS,
	DEFAULT_MAX_SUBSCRIPTIONS_PER_PRINCIPAL,
	DEFAULT_MAX_URIS_PER_SUBSCRIPTION,
	effectiveStreamLifetimeMs,
	matchesAudienceDescriptor,
	type ResourceSubscriptionCaller,
	type ResourceSubscriptionConfig,
	validateAudienceDescriptor,
	validateNotificationUri,
} from './resource-subscriptions-types.js';
import type { ResourceProvider } from './resources.js';
import { defineCommand } from './schema.js';
import { createMcpHandler, createSharedHttpRuntime } from './server.js';
import type { McpHandlerOptions } from './server-types.js';
import { SkillCatalog } from './skills.js';

interface SpecVectors {
	defaults: {
		maxSubscriptions: number;
		maxSubscriptionsPerPrincipal: number;
		maxUrisPerSubscription: number;
		maxStreamLifetimeMs: number;
		maxPendingEvents: number;
	};
	capabilityAdvertisement: Array<{
		id: string;
		description: string;
		setup: {
			hasResourceProvider: boolean;
			hasSkillCatalog: boolean;
			subscriptionsEnabled: boolean;
			era: '2026-07-28' | '2025-11-25' | '2024-11-05';
			transport: 'http' | 'stdio' | 'sse';
		};
		expect: {
			resourcesCapabilityDeclared?: boolean;
			subscribe: boolean;
			listChanged: boolean;
			advertisesProfile: boolean;
			profileVersion?: string;
		};
	}>;
	configValidation: Array<{
		id: string;
		description: string;
		config: Record<string, unknown>;
		expect: { accepted: boolean; field?: string };
	}>;
	notifyUriValidation: Array<{
		id: string;
		uri: string;
		expect: { accepted: boolean; reason?: 'invalid-uri' | 'skill-uri-forbidden' };
	}>;
	listenRequests: {
		setup: {
			maxSubscriptions: number;
			maxSubscriptionsPerPrincipal: number;
			maxUrisPerSubscription: number;
			listedUris: string[];
			unlistedTemplateUri: string;
			otherProjectUri: string;
			contextFieldDeclared: boolean;
			caseDefaults: {
				authConfigured: boolean;
				hasCredentials: boolean;
				hasCanSubscribe: boolean;
				contextFieldRequired: boolean;
				preExistingOpenSubscriptions: number;
				preExistingPrincipalSubscriptions: number;
			};
		};
		cases: Array<{
			id: string;
			description: string;
			transport: 'any' | 'http' | 'stdio';
			authConfigured?: boolean;
			hasCredentials?: boolean;
			hasCanSubscribe?: boolean;
			canSubscribeRule?: string;
			contextFieldRequired?: boolean;
			preExistingOpenSubscriptions?: number;
			preExistingPrincipalSubscriptions?: number;
			params: Record<string, unknown>;
			expect: {
				accepted: boolean;
				acknowledgedUris?: string[];
				errorCode?: number;
				streamOpened: boolean;
			};
		}>;
	};
	legacyStdioSubscribe: Array<{
		id: string;
		description: string;
		method: 'resources/subscribe' | 'resources/unsubscribe';
		transport: 'stdio' | 'http';
		subscriptionsEnabled: boolean;
		hasCanSubscribe?: boolean;
		canSubscribeRule?: string;
		params: Record<string, unknown>;
		expect: {
			accepted: boolean;
			result?: Record<string, unknown>;
			errorCode?: number;
			errorDataUri?: string;
		};
	}>;
	audienceDescriptors: {
		validation: Array<{
			id: string;
			descriptor: unknown;
			expect: { accepted: boolean };
		}>;
		matching: Array<{
			id: string;
			descriptor: Record<string, unknown>;
			credentials: {
				issuer: string;
				subject: string;
				clientId: string;
				scopes: string[];
			} | null;
			expect: { deliver: boolean };
		}>;
	};
	streamExpiry: Array<{
		id: string;
		nowMs: number;
		maxStreamLifetimeMs: number;
		expiresAtSec: number | null;
		expect: { admit: boolean; effectiveLifetimeMs: number };
	}>;
}

const spec = loadVectors<SpecVectors>('resource-subscriptions');
const cleanups = useCleanups();

const RESOURCE_AUDIENCE = 'https://subscriptions.example.test/mcp';
const ISSUER = 'https://idp.example.test';
const MODERN_VERSION = '2026-07-28';
const MODERN_META = {
	'io.modelcontextprotocol/protocolVersion': MODERN_VERSION,
	'io.modelcontextprotocol/clientCapabilities': {},
};

const ping = defineCommand({
	name: 'sub-ping',
	description: 'Ping',
	expose: { mcp: true },
	input: z.object({}),
	handler: async () => success({ ok: true }),
});

const SKILL_CATALOG = new SkillCatalog([
	{
		path: 'demo',
		files: { 'SKILL.md': '---\nname: demo\ndescription: Demo\n---\nBody\n' },
	},
]);

function makeProvider(
	uris: readonly string[] = ['doc://proj-a/1', 'doc://proj-a/2']
): ResourceProvider {
	return {
		list: () =>
			uris.map((uri, i) => ({
				uri,
				name: `Doc ${i + 1}`,
				mimeType: 'text/plain',
				content: `content-${uri}`,
			})),
		read: (uri) => ({ content: `read-${uri}`, mimeType: 'text/plain' }),
	};
}

function makeContextField(required: boolean): ContextField {
	return {
		name: 'scope',
		meta: 'dev.loam/scope',
		required,
		schema: z.strictObject({ projectId: z.string().min(1) }),
	};
}

function makeCanSubscribe(rule: string | undefined): ResourceSubscriptionConfig['canSubscribe'] {
	if (!rule) return undefined;
	if (rule.startsWith('prefix:')) {
		const prefix = rule.slice('prefix:'.length);
		return (uri: string) => uri.startsWith(prefix);
	}
	if (rule === 'matches-scope-projectId') {
		return (uri: string, caller: ResourceSubscriptionCaller) => {
			const scope = caller.contextFields?.scope as { projectId?: unknown } | undefined;
			return (
				typeof scope?.projectId === 'string' &&
				scope.projectId.length > 0 &&
				uri.startsWith(`doc://${scope.projectId}/`)
			);
		};
	}
	throw new Error(`Unknown vector canSubscribeRule: ${rule}`);
}

function makeCredentials(
	subject: string,
	clientId = 'client-1',
	scopes: string[] = ['read']
): Credentials {
	const nowS = Math.floor(Date.now() / 1000);
	return {
		issuer: ISSUER,
		subject,
		clientId,
		scopes,
		resource: RESOURCE_AUDIENCE,
		issuedAt: nowS - 10,
		expiresAt: nowS + 3600,
	};
}

function makeMockAuth(tokens: Record<string, Credentials>) {
	const verifier: TokenVerifier = {
		issuers: [ISSUER],
		async verify(token) {
			const creds = tokens[token];
			if (!creds) return { ok: false, rule: 'signature', issuer: ISSUER };
			return { ok: true, credentials: creds };
		},
	};
	return {
		resource: RESOURCE_AUDIENCE,
		authorizationServers: [ISSUER],
		verifier,
	};
}

/** Send one raw HTTP `subscriptions/listen` request and inspect either JSON error or SSE ack frame. */
async function sendHttpListen(
	url: string,
	params: Record<string, unknown>,
	options: { token?: string; id?: string | number } = {}
): Promise<{
	status: number;
	streamOpened: boolean;
	ackUris?: string[];
	errorCode?: number;
	abort: () => void;
}> {
	const controller = new AbortController();
	const id = options.id ?? 1;
	const mergedParams: Record<string, unknown> = {
		...params,
		_meta: {
			...MODERN_META,
			...(typeof params._meta === 'object' && params._meta !== null
				? (params._meta as Record<string, unknown>)
				: {}),
		},
	};
	const headers: Record<string, string> = {
		'Content-Type': 'application/json',
		Accept: 'application/json, text/event-stream',
		'MCP-Protocol-Version': MODERN_VERSION,
		'Mcp-Method': 'subscriptions/listen',
	};
	if (options.token) headers.Authorization = `Bearer ${options.token}`;

	const res = await fetch(url, {
		method: 'POST',
		headers,
		body: JSON.stringify({
			jsonrpc: '2.0',
			id,
			method: 'subscriptions/listen',
			params: mergedParams,
		}),
		signal: controller.signal,
	});
	const contentType = res.headers.get('content-type') ?? '';
	if (!contentType.includes('text/event-stream')) {
		const body = (await res.json()) as { error?: { code?: number } };
		return {
			status: res.status,
			streamOpened: false,
			errorCode: body.error?.code,
			abort: () => controller.abort(),
		};
	}

	if (!res.body) throw new Error('Expected SSE response body');
	const reader = res.body.getReader();
	const decoder = new TextDecoder();
	let buf = '';
	let ackUris: string[] | undefined;
	while (ackUris === undefined) {
		const chunk = await reader.read();
		if (chunk.done) break;
		buf += decoder.decode(chunk.value, { stream: true });
		const sep = buf.indexOf('\n\n');
		if (sep >= 0) {
			const frame = buf.slice(0, sep);
			const dataLine = frame.split('\n').find((line) => line.startsWith('data:'));
			if (dataLine) {
				const msg = JSON.parse(dataLine.slice('data:'.length).trim()) as {
					method?: string;
					params?: {
						notifications?: { resourceSubscriptions?: string[] };
						_meta?: Record<string, unknown>;
					};
				};
				expect(msg.method).toBe('notifications/subscriptions/acknowledged');
				expect(msg.params?._meta?.['io.modelcontextprotocol/subscriptionId']).toBe(id);
				ackUris = msg.params?.notifications?.resourceSubscriptions ?? [];
			}
		}
	}
	return {
		status: res.status,
		streamOpened: true,
		ackUris,
		abort: () => {
			controller.abort();
			void reader.cancel().catch(() => {});
		},
	};
}

/** Send one raw stdio `subscriptions/listen` and wait for either ack notification or JSON-RPC error. */
async function sendStdioListen(
	deps: ReturnType<typeof createSharedHttpRuntime>['modernDeps'],
	params: Record<string, unknown>,
	preOpenCount = 0
): Promise<{
	streamOpened: boolean;
	ackUris?: string[];
	errorCode?: number;
}> {
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	const { serveModernStdio } = await import('./mcp-modern.js');
	const handle = serveModernStdio(deps, undefined, serverSide);
	const received: Array<Record<string, unknown>> = [];
	clientSide.onmessage = (msg) => received.push(msg as unknown as Record<string, unknown>);
	await clientSide.start();
	cleanups.push(async () => {
		await clientSide.close();
		await handle.close();
	});

	const waitFor = async (
		predicate: (msg: Record<string, unknown>) => boolean,
		timeoutMs = 2000
	): Promise<Record<string, unknown>> => {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			const found = received.find(predicate);
			if (found) return found;
			await new Promise((r) => setTimeout(r, 10));
		}
		throw new Error(`Timed out waiting for stdio message; received: ${JSON.stringify(received)}`);
	};

	for (let i = 0; i < preOpenCount; i++) {
		const preId = `pre-${i}`;
		await clientSide.send({
			jsonrpc: '2.0',
			id: preId,
			method: 'subscriptions/listen',
			params: {
				notifications: { resourceSubscriptions: ['doc://proj-a/1'] },
				_meta: MODERN_META,
			},
		} as never);
		await waitFor(
			(m) =>
				m.method === 'notifications/subscriptions/acknowledged' &&
				(m.params as { _meta?: Record<string, unknown> } | undefined)?._meta?.[
					'io.modelcontextprotocol/subscriptionId'
				] === preId
		);
	}

	const id = 'listen-case';
	await clientSide.send({
		jsonrpc: '2.0',
		id,
		method: 'subscriptions/listen',
		params: {
			...params,
			_meta: {
				...MODERN_META,
				...(typeof params._meta === 'object' && params._meta !== null
					? (params._meta as Record<string, unknown>)
					: {}),
			},
		},
	} as never);

	const reply = await waitFor(
		(m) =>
			m.id === id ||
			(m.method === 'notifications/subscriptions/acknowledged' &&
				(m.params as { _meta?: Record<string, unknown> } | undefined)?._meta?.[
					'io.modelcontextprotocol/subscriptionId'
				] === id)
	);

	if (reply.method === 'notifications/subscriptions/acknowledged') {
		const ack = reply.params as { notifications?: { resourceSubscriptions?: string[] } };
		return {
			streamOpened: true,
			ackUris: ack.notifications?.resourceSubscriptions ?? [],
		};
	}
	const err = reply.error as { code?: number } | undefined;
	return { streamOpened: false, errorCode: err?.code };
}

describe('resource-subscriptions defaults (RS1)', () => {
	it('matches spec/vectors/resource-subscriptions.json defaults', () => {
		expect({
			maxSubscriptions: DEFAULT_MAX_SUBSCRIPTIONS,
			maxSubscriptionsPerPrincipal: DEFAULT_MAX_SUBSCRIPTIONS_PER_PRINCIPAL,
			maxUrisPerSubscription: DEFAULT_MAX_URIS_PER_SUBSCRIPTION,
			maxStreamLifetimeMs: DEFAULT_MAX_STREAM_LIFETIME_MS,
			maxPendingEvents: DEFAULT_MAX_PENDING_EVENTS,
		}).toEqual(spec.defaults);
	});
});

describe('resource-subscriptions capabilityAdvertisement vectors (RS1, RS2)', () => {
	for (const c of spec.capabilityAdvertisement) {
		it(c.id, async () => {
			const options: McpHandlerOptions = {
				name: 'cap-test',
				version: '1.0.0',
				host: '127.0.0.1',
				commands: [ping],
				...(c.setup.hasResourceProvider ? { resources: makeProvider() } : {}),
				...(c.setup.hasSkillCatalog ? { skills: SKILL_CATALOG } : {}),
				...(c.setup.subscriptionsEnabled ? { resourceSubscriptions: { enabled: true } } : {}),
			};

			let capabilities: Record<string, unknown> | undefined;
			let contract: { profiles?: Record<string, string> } | undefined;

			if (c.setup.transport === 'http' && c.setup.era === '2026-07-28') {
				const { url } = await serveMcp(cleanups, options);
				const { body } = await postModern<Record<string, unknown>>(url, 'server/discover');
				const result = body.result as Record<string, unknown>;
				capabilities = result.capabilities as Record<string, unknown>;
				contract = (result._meta as Record<string, unknown> | undefined)?.['dev.afd/contract'] as
					| { profiles?: Record<string, string> }
					| undefined;
			} else if (c.setup.transport === 'http' && c.setup.era === '2025-11-25') {
				const { url } = await serveMcp(cleanups, options);
				const { body } = await postJsonRpc<Record<string, unknown>>(
					url,
					{
						jsonrpc: '2.0',
						id: 1,
						method: 'initialize',
						params: {
							protocolVersion: '2025-11-25',
							capabilities: {},
							clientInfo: { name: 'test', version: '0' },
						},
					},
					{ Accept: 'application/json, text/event-stream' }
				);
				const result = body.result as Record<string, unknown>;
				capabilities = result.capabilities as Record<string, unknown>;
				contract = (result._meta as Record<string, unknown> | undefined)?.['dev.afd/contract'] as
					| { profiles?: Record<string, string> }
					| undefined;
			} else if (c.setup.transport === 'sse' && c.setup.era === '2024-11-05') {
				const { url } = await serveMcp(cleanups, options, { path: '/message' });
				const { body } = await postJsonRpc<Record<string, unknown>>(url, {
					jsonrpc: '2.0',
					id: 1,
					method: 'initialize',
					params: {
						protocolVersion: '2024-11-05',
						capabilities: {},
						clientInfo: { name: 'test', version: '0' },
					},
				});
				const result = body.result as Record<string, unknown>;
				capabilities = result.capabilities as Record<string, unknown>;
				contract = (result._meta as Record<string, unknown> | undefined)?.['dev.afd/contract'] as
					| { profiles?: Record<string, string> }
					| undefined;
			} else if (c.setup.transport === 'stdio' && c.setup.era === '2026-07-28') {
				const runtime = createSharedHttpRuntime(options);
				cleanups.push(() => runtime.dispose());
				const wire = await stdioWire(cleanups, runtime.modernDeps);
				await wire.send({
					jsonrpc: '2.0',
					id: 1,
					method: 'server/discover',
					params: { _meta: MODERN_META },
				});
				const reply = (await wire.reply(1)) as { result: Record<string, unknown> };
				capabilities = reply.result.capabilities as Record<string, unknown>;
				contract = (reply.result._meta as Record<string, unknown> | undefined)?.[
					'dev.afd/contract'
				] as { profiles?: Record<string, string> } | undefined;
			} else if (c.setup.transport === 'stdio' && c.setup.era === '2025-11-25') {
				const runtime = createSharedHttpRuntime(options);
				cleanups.push(() => runtime.dispose());
				const wire = await stdioWire(cleanups, runtime.modernDeps);
				await wire.send({
					jsonrpc: '2.0',
					id: 1,
					method: 'initialize',
					params: {
						protocolVersion: '2025-11-25',
						capabilities: {},
						clientInfo: { name: 'test', version: '0' },
					},
				});
				const reply = (await wire.reply(1)) as { result: Record<string, unknown> };
				capabilities = reply.result.capabilities as Record<string, unknown>;
				contract = (reply.result._meta as Record<string, unknown> | undefined)?.[
					'dev.afd/contract'
				] as { profiles?: Record<string, string> } | undefined;
			}

			const resCap = capabilities?.resources as
				| { subscribe?: boolean; listChanged?: boolean }
				| undefined;
			if (c.expect.resourcesCapabilityDeclared !== undefined) {
				expect(resCap !== undefined).toBe(c.expect.resourcesCapabilityDeclared);
			}
			expect(resCap?.subscribe ?? false).toBe(c.expect.subscribe);
			expect(resCap?.listChanged ?? false).toBe(c.expect.listChanged);
			if (c.expect.advertisesProfile) {
				expect(contract?.profiles?.['resource-subscriptions']).toEqual({
					version: c.expect.profileVersion,
				});
			} else {
				expect(contract?.profiles?.['resource-subscriptions']).toBeUndefined();
			}
		});
	}
});

describe('resource-subscriptions configValidation vectors (RS1, RS5)', () => {
	for (const c of spec.configValidation) {
		it(c.id, () => {
			const build = () => {
				const handler = createMcpHandler({
					name: 'cfg-test',
					version: '1.0.0',
					commands: [ping],
					resources: makeProvider(),
					resourceSubscriptions: c.config as unknown as ResourceSubscriptionConfig,
				});
				handler.dispose();
			};
			if (c.expect.accepted) {
				expect(build).not.toThrow();
			} else {
				expect(build).toThrow(c.expect.field ? new RegExp(c.expect.field) : /.+/);
			}
		});
	}

	it('refuses enabling resourceSubscriptions without a ResourceProvider (none or skills-only)', () => {
		expect(() =>
			createMcpHandler({
				name: 'no-res',
				version: '1.0.0',
				commands: [ping],
				resourceSubscriptions: { enabled: true },
			})
		).toThrow(/ResourceProvider/);

		expect(() =>
			createMcpHandler({
				name: 'skills-only',
				version: '1.0.0',
				commands: [ping],
				skills: SKILL_CATALOG,
				resourceSubscriptions: { enabled: true },
			})
		).toThrow(/ResourceProvider/);
	});

	it('refuses specifying both options.resourceSubscriptions and resources.subscriptions', () => {
		expect(() =>
			createMcpHandler({
				name: 'dup-cfg',
				version: '1.0.0',
				commands: [ping],
				resources: { ...makeProvider(), subscriptions: { enabled: true } },
				resourceSubscriptions: { enabled: true },
			})
		).toThrow(/not both/);
	});
});

describe('resource-subscriptions notifyUriValidation vectors (RS4)', () => {
	const handler = createMcpHandler({
		name: 'uri-test',
		version: '1.0.0',
		commands: [ping],
		resources: makeProvider(),
		resourceSubscriptions: { enabled: true },
	});

	for (const c of spec.notifyUriValidation) {
		it(c.id, () => {
			const check = validateNotificationUri(c.uri);
			expect(check.ok).toBe(c.expect.accepted);
			if (!c.expect.accepted && !check.ok) {
				expect(check.reason).toBe(c.expect.reason);
				expect(() => handler.notifyResourceUpdated?.(c.uri)).toThrow();
			} else {
				expect(() => handler.notifyResourceUpdated?.(c.uri)).not.toThrow();
			}
		});
	}
});

describe('resource-subscriptions listenRequests vectors (RS2, RS3, RS5)', () => {
	const defaults = spec.listenRequests.setup.caseDefaults;

	for (const c of spec.listenRequests.cases) {
		const authConfigured = c.authConfigured ?? defaults.authConfigured;
		const hasCredentials = c.hasCredentials ?? defaults.hasCredentials;
		const hasCanSubscribe = c.hasCanSubscribe ?? defaults.hasCanSubscribe;
		const contextFieldRequired = c.contextFieldRequired ?? defaults.contextFieldRequired;
		const preExistingOpen = c.preExistingOpenSubscriptions ?? defaults.preExistingOpenSubscriptions;
		const preExistingPrincipal =
			c.preExistingPrincipalSubscriptions ?? defaults.preExistingPrincipalSubscriptions;

		const runTransports: Array<'http' | 'stdio'> =
			c.transport === 'any' ? ['http', 'stdio'] : [c.transport];

		for (const transport of runTransports) {
			it(`${c.id} (${transport})`, async () => {
				const primaryCreds = makeCredentials('user-primary', 'client-primary');
				const otherCreds = makeCredentials('user-other', 'client-other');
				const options: McpHandlerOptions = {
					name: 'listen-vec',
					version: '1.0.0',
					host: '127.0.0.1',
					commands: [ping],
					resources: makeProvider(spec.listenRequests.setup.listedUris),
					contextFields: [makeContextField(contextFieldRequired)],
					...(authConfigured
						? { auth: makeMockAuth({ 'tok-primary': primaryCreds, 'tok-other': otherCreds }) }
						: {}),
					...(!authConfigured && hasCredentials
						? { createContext: () => ({ credentials: primaryCreds }) }
						: {}),
					resourceSubscriptions: {
						enabled: true,
						maxSubscriptions: spec.listenRequests.setup.maxSubscriptions,
						maxSubscriptionsPerPrincipal: spec.listenRequests.setup.maxSubscriptionsPerPrincipal,
						maxUrisPerSubscription: spec.listenRequests.setup.maxUrisPerSubscription,
						...(hasCanSubscribe ? { canSubscribe: makeCanSubscribe(c.canSubscribeRule) } : {}),
					},
				};

				if (transport === 'http') {
					const { url } = await serveMcp(cleanups, options);
					const openedPre: Array<() => void> = [];
					for (let i = 0; i < preExistingOpen; i++) {
						const token = authConfigured
							? i < preExistingPrincipal
								? 'tok-primary'
								: 'tok-other'
							: undefined;
						const pre = await sendHttpListen(
							url,
							{ notifications: { resourceSubscriptions: ['doc://proj-a/1'] } },
							{ token, id: `pre-${i}` }
						);
						expect(pre.streamOpened).toBe(true);
						openedPre.push(pre.abort);
					}
					cleanups.push(() => {
						for (const abort of openedPre) abort();
					});

					const res = await sendHttpListen(url, c.params, {
						token: authConfigured ? 'tok-primary' : undefined,
						id: 'case-1',
					});
					cleanups.push(() => res.abort());

					expect(res.streamOpened).toBe(c.expect.streamOpened);
					if (c.expect.accepted) {
						expect(res.ackUris).toEqual(c.expect.acknowledgedUris);
					} else {
						expect(res.errorCode).toBe(c.expect.errorCode);
					}
				} else {
					const runtime = createSharedHttpRuntime(options);
					cleanups.push(() => runtime.dispose());
					const res = await sendStdioListen(runtime.modernDeps, c.params, preExistingOpen);
					expect(res.streamOpened).toBe(c.expect.streamOpened);
					if (c.expect.accepted) {
						expect(res.ackUris).toEqual(c.expect.acknowledgedUris);
					} else {
						expect(res.errorCode).toBe(c.expect.errorCode);
					}
				}
			});
		}
	}
});

describe('resource-subscriptions legacyStdioSubscribe vectors (RS2, RS3)', () => {
	for (const c of spec.legacyStdioSubscribe) {
		it(c.id, async () => {
			const options: McpHandlerOptions = {
				name: 'legacy-sub',
				version: '1.0.0',
				host: '127.0.0.1',
				commands: [ping],
				resources: makeProvider(),
				contextFields: [makeContextField(false)],
				...(c.subscriptionsEnabled
					? {
							resourceSubscriptions: {
								enabled: true,
								...(c.hasCanSubscribe
									? { canSubscribe: makeCanSubscribe(c.canSubscribeRule) }
									: {}),
							},
						}
					: {}),
			};

			if (c.transport === 'stdio') {
				const runtime = createSharedHttpRuntime(options);
				cleanups.push(() => runtime.dispose());
				const wire = await stdioWire(cleanups, runtime.modernDeps);
				await wire.send({
					jsonrpc: '2.0',
					id: 1,
					method: 'initialize',
					params: {
						protocolVersion: '2025-11-25',
						capabilities: {},
						clientInfo: { name: 'test', version: '0' },
					},
				});
				expect((await wire.reply(1))?.result).toBeDefined();
				await wire.send({ jsonrpc: '2.0', method: 'notifications/initialized' });

				await wire.send({ jsonrpc: '2.0', id: 2, method: c.method, params: c.params });
				const reply = (await wire.reply(2)) as {
					result?: Record<string, unknown>;
					error?: { code?: number; data?: Record<string, unknown> };
				};
				if (c.expect.accepted) {
					expect(reply.result).toEqual(c.expect.result);
				} else {
					expect(reply.error?.code).toBe(c.expect.errorCode);
					if (c.expect.errorDataUri !== undefined) {
						expect(reply.error?.data?.uri).toBe(c.expect.errorDataUri);
					}
				}
			} else {
				const { url } = await serveMcp(cleanups, options);
				const { body } = await postJsonRpc<{
					result?: Record<string, unknown>;
					error?: { code?: number };
				}>(
					url,
					{
						jsonrpc: '2.0',
						id: 2,
						method: c.method,
						params: c.params,
					},
					{ Accept: 'application/json, text/event-stream' }
				);
				expect(body.error?.code).toBe(c.expect.errorCode);
			}
		});
	}
});

describe('resource-subscriptions audienceDescriptors vectors (RS4)', () => {
	describe('validation', () => {
		const handler = createMcpHandler({
			name: 'aud-test',
			version: '1.0.0',
			commands: [ping],
			resources: makeProvider(),
			resourceSubscriptions: { enabled: true },
		});

		for (const c of spec.audienceDescriptors.validation) {
			it(c.id, () => {
				if (c.expect.accepted) {
					expect(() => validateAudienceDescriptor(c.descriptor)).not.toThrow();
					expect(() =>
						handler.notifyResourceUpdated?.('doc://proj-a/1', {
							audience: c.descriptor as never,
						})
					).not.toThrow();
					expect(() => handler.revokeResourceSubscriptions?.(c.descriptor as never)).not.toThrow();
				} else {
					expect(() => validateAudienceDescriptor(c.descriptor)).toThrow();
					expect(() =>
						handler.notifyResourceUpdated?.('doc://proj-a/1', {
							audience: c.descriptor as never,
						})
					).toThrow();
					expect(() => handler.revokeResourceSubscriptions?.(c.descriptor as never)).toThrow();
				}
			});
		}
	});

	describe('matching', () => {
		for (const c of spec.audienceDescriptors.matching) {
			it(c.id, () => {
				const validated = validateAudienceDescriptor(c.descriptor);
				expect(matchesAudienceDescriptor(validated, c.credentials)).toBe(c.expect.deliver);
			});
		}
	});
});

describe('resource-subscriptions streamExpiry vectors (RS5)', () => {
	for (const c of spec.streamExpiry) {
		it(c.id, () => {
			expect(effectiveStreamLifetimeMs(c.nowMs, c.maxStreamLifetimeMs, c.expiresAtSec)).toEqual(
				c.expect
			);
		});
	}
});
