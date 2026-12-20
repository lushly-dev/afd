/**
 * #5447's paired contract, the hosted half: every case in the shared, offline
 * `manifest/test/fixtures/copilot-body-contract-cases.json`, which the desktop's
 * `desktop/src-tauri/tests/copilot_body_contract.rs` runs too. Each body is forwarded exactly as the fixture says or
 * refused whole (no `reasoning_effort`, provider tools, files or URLs), and a provider's refusal of a reasoning model's
 * function tools ends as `502 MODEL_REFUSED` with its status, never its body. Every request and response is invented;
 * the provider is a loopback server in this process.
 */

import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SERVER_LIMITS_V1 } from '@lushly-dev/loam-manifest/server';
import { afterEach, describe, expect, it } from 'vitest';
import { checkedModelBody, HOSTED_OUTPUT_TOKENS, type ModelKind } from './copilot-body.js';
import { createCopilotModule } from './copilot-module.js';
import type { HostServices, ModulePrincipal } from './module.js';

interface BodyCase {
	name: string;
	kind: ModelKind;
	body: Record<string, unknown>;
	expect: { outcome: 'sent'; sent: Record<string, unknown> } | { outcome: 'refused' };
}
interface RefusalCase {
	name: string;
	status: number;
	body: string;
	mustNotEcho: string[];
	expect: { code: string; upstreamStatus: number };
}
interface Fixture {
	configuredModel: string;
	bodies: BodyCase[];
	refusals: RefusalCase[];
}

const fixture = JSON.parse(
	readFileSync(
		new URL('../../manifest/test/fixtures/copilot-body-contract-cases.json', import.meta.url),
		'utf8'
	)
) as Fixture;

const servers: Server[] = [];
afterEach(async () => {
	for (const server of servers.splice(0)) {
		server.closeAllConnections();
		await new Promise((done) => server.close(done));
	}
});

describe('#5447: the shared copilot body contract, hosted relay', () => {
	it('carries a permitted control and refusals for each kind', () => {
		for (const kind of ['openai', 'openai-compatible', 'anthropic'] as const) {
			const cases = fixture.bodies.filter((entry) => entry.kind === kind);
			expect(
				cases.some((entry) => entry.expect.outcome === 'sent'),
				kind
			).toBe(true);
			expect(
				cases.filter((entry) => entry.expect.outcome === 'refused').length,
				kind
			).toBeGreaterThan(5);
		}
		expect(fixture.refusals.length).toBeGreaterThan(0);
	});

	it.each(fixture.bodies.map((entry) => [entry.name, entry] as const))('%s', (_name, entry) => {
		const before = structuredClone(entry.body);
		const sent = checkedModelBody(entry.kind, fixture.configuredModel, entry.body);
		// The caller's value is never the one changed.
		expect(entry.body).toEqual(before);
		if (entry.expect.outcome === 'refused') {
			expect(sent).toBeUndefined();
			return;
		}
		// An outcome other than the two, or a sent case without its body, is a fixture error, never a pass.
		expect(entry.expect.outcome).toBe('sent');
		expect(entry.expect.sent).toBeTypeOf('object');
		// The fixture keeps max_tokens under the hosted cap, so this relay forwards what the desktop's does.
		const tokens = (entry.body.max_tokens as number) ?? 0;
		expect(tokens).toBeLessThanOrEqual(HOSTED_OUTPUT_TOKENS);
		expect(sent).toEqual(entry.expect.sent);
	});

	it.each(fixture.refusals.map((entry) => [entry.name, entry] as const))(
		'%s ends as MODEL_REFUSED with its status alone',
		async (_name, entry) => {
			const control = fixture.bodies.find(
				(item) => item.kind === 'openai-compatible' && item.expect.outcome === 'sent'
			) as BodyCase;
			const seen: string[] = [];
			const upstream = createServer((incoming, outgoing) => {
				const chunks: Buffer[] = [];
				incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
				incoming.on('end', () => {
					seen.push(Buffer.concat(chunks).toString('utf8'));
					outgoing.writeHead(entry.status, { 'content-type': 'application/json' });
					outgoing.end(entry.body);
				});
			});
			servers.push(upstream);
			upstream.listen(0, '127.0.0.1');
			await once(upstream, 'listening');
			const endpoint = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`;
			const module = createCopilotModule({
				providers: [
					{ id: 'local', kind: 'openai-compatible', model: fixture.configuredModel, endpoint },
				],
			});
			const services: HostServices = {
				origin: 'https://loam.example',
				base: '/',
				workspace: 'acme',
				limits: SERVER_LIMITS_V1,
				sessionPrincipal: async () => ({
					ok: true,
					principal: { person: 'usr_ex', role: 'member', digest: '' } as unknown as ModulePrincipal,
				}),
				callAs: async () => {
					throw new Error('not used');
				},
			};
			const handler = module.register(services);
			const front = createServer(
				(incoming, outgoing) => void handler(incoming, outgoing, '/model')
			);
			servers.push(front);
			front.listen(0, '127.0.0.1');
			await once(front, 'listening');
			const answer = await fetch(`http://127.0.0.1:${(front.address() as AddressInfo).port}/`, {
				method: 'POST',
				body: JSON.stringify({ provider: 'local', body: control.body }),
			});
			const text = await answer.text();
			expect(entry.expect.code).toBe('MODEL_REFUSED');
			expect(answer.status).toBe(502);
			expect(JSON.parse(text)).toMatchObject(entry.expect);
			for (const fragment of entry.mustNotEcho) expect(text).not.toContain(fragment);
			// The permitted control reached the provider as the fixture's sent body.
			expect(seen.map((body) => JSON.parse(body))).toEqual([
				control.expect.outcome === 'sent' ? control.expect.sent : undefined,
			]);
			await module.close?.();
		}
	);
});
