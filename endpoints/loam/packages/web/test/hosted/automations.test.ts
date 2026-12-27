/**
 * P7-C2's hosted cases (phase 7 specification, 13.2 and section 19; D217, D231; T15): automations on the development
 * profile at `/loam/`, with the built shell in Chromium and one person signed in in two browser contexts, two devices
 * whose executors share no Web Lock and no `BroadcastChannel`, only the server's claim. The kernel's units hold the
 * claim's rules (`kernel/src/automations/*.test.ts`); these hold the executors of two real browsers to them.
 *
 * - An event runs each matching automation exactly once while both devices' executors claim it, their claims held
 *   and sent together, so the server (which takes one person's claims one at a time) alone decides.
 * - A device that starts while the first is inside the action's call claims nothing, and the run ends once, done.
 * - A publish on a device that never claims runs on the other's idle executor at its next poll, within 30 seconds.
 *
 * **The fixture.** `relay`, a native deployment app, so both devices load it (a draft and its self versions stay in
 * their author's browser, 10.1): `relay-ping` publishes `pinged`, the automations' trigger, and `relay-mark`, the
 * action they call, publishes `marked`, so the server's `app_event` stream records each call the action answered, with
 * the run's automation as its cause. Its module runs in the page, and `relay-mark` waits while the page holds
 * `relayHold`, so a test can keep one device inside the call. Each case is its own person, so no case's automations,
 * events or runs reach another's; each an owner, since a run acts under the workspace's row, which only an owner sets.
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appPack } from '@lushly-dev/loam-cli';
import { type DevHost, startDevHost } from '@lushly-dev/loam-host/testing';
import { TEST_RATE_LIMIT } from '@lushly-dev/loam-identity/testing';
import type { Browser, Page, Request, Route } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
	deploymentEntry,
	hostedProviderDeployment,
	kernelCall,
	launchForDevHost,
	openShell,
	type ShellPage,
} from '../browser/harness';

const BASE = '/loam/';
const PASSWORD = 'correct horse battery staple';
/** 13.2's hosted poll (`AUTOMATION_LIMITS.pollMs`): another device's publish posts to no channel here. */
const POLL_MS = 30_000;
const PEOPLE = ['ada', 'bea', 'cy'] as const;

const RELAY_MANIFEST = `manifest_version = 5
protocol = 1
afd_contract = "1.0"

[plugin]
id = "relay"
title = "Relay"
version = "0.1.0"
description = "A native fixture: its ping publishes the automations' trigger, and its mark is their action."
kind = "native"
domains = ["relay"]
license = "MIT"

[native]
entry = "dist/native.js"

[app]
scope_levels = ["workspace"]

[[grants]]
name = "events"
reason = "Tells automations it was pinged, and that it was marked."

[[grants]]
name = "store"
reason = "Declares its mutations' effect."

[[commands]]
name = "relay-ping"
title = "Ping"
description = "Publish pinged, which the automations here start from."
effects = ["store-write"]
input_schema = { type = "object", properties = { n = { type = "integer", minimum = 1, maximum = 99 } }, required = ["n"], additionalProperties = false }

[[commands]]
name = "relay-mark"
title = "Mark"
description = "The automations' action: publish marked with its tag."
effects = ["store-write"]
input_schema = { type = "object", properties = { tag = { type = "string", minLength = 1, maxLength = 20 } }, required = ["tag"], additionalProperties = false }

[[ui.automations.triggers]]
event = "pinged"
title = "Relay pinged"
schema = { type = "object", properties = { n = { type = "integer" } }, required = ["n"], additionalProperties = false }

[[ui.automations.triggers]]
event = "marked"
title = "Relay marked"
schema = { type = "object", properties = { tag = { type = "string" } }, required = ["tag"], additionalProperties = false }

[ui.automations]
actions = ["relay-mark"]
`;

/** `relay`'s module, with no SDK: `relay-mark` counts each call in the page's `relayCalls`, and waits on `relayHold` while it is set. */
const RELAY_MODULE = `export default {
	sdk: 1,
	handlers: {
		'relay-ping': async (input, ctx) => {
			await ctx.events.publish('pinged', { n: input.n });
			return { success: true, data: { pinged: input.n } };
		},
		'relay-mark': async (input, ctx) => {
			globalThis.relayCalls = (globalThis.relayCalls ?? 0) + 1;
			if (globalThis.relayHold) await globalThis.relayHold;
			await ctx.events.publish('marked', { tag: input.tag });
			return { success: true, data: { marked: input.tag } };
		},
	},
	activate() {},
};
`;

let host: DevHost;
let browser: Browser;
let scratch: string;
const opened: ShellPage[] = [];

beforeAll(async () => {
	scratch = await mkdtemp(join(tmpdir(), 'loam-hosted-automations-'));
	const relay = join(scratch, 'relay');
	await mkdir(join(relay, 'dist'), { recursive: true });
	await writeFile(join(relay, 'loam-app.toml'), RELAY_MANIFEST);
	await writeFile(join(relay, 'dist', 'native.js'), RELAY_MODULE);
	const packed = await appPack({ dir: relay, out: join(scratch, 'relay-package') });
	if (!packed.out) throw new Error(JSON.stringify(packed.report.refusals));
	host = await startDevHost({
		config: hostedProviderDeployment(['password'], deploymentEntry('relay', packed.out)),
		basePath: BASE,
		organization: { slug: 'acme', name: 'Acme' },
		// Owners, each of whom may set the workspace row a run acts under (13.2).
		people: PEOPLE.map((name) => ({
			email: `${name}@acme.example`,
			name,
			role: 'owner' as const,
			methods: ['password'],
			password: PASSWORD,
		})),
		rateLimit: TEST_RATE_LIMIT,
	});
	browser = await launchForDevHost(host);
}, 120_000);

// A case's devices close with it, so none polls the server through the next case.
afterEach(async () => {
	await Promise.all(opened.splice(0).map((page) => page.context.close()));
});

afterAll(async () => {
	await browser?.close();
	await host?.close();
	if (scratch) await rm(scratch, { recursive: true, force: true });
});

type Answer<T = unknown> = { success: boolean; data?: T; error?: { code: string } };

const must = async <T = unknown>(page: ShellPage, name: string, input: unknown = {}) => {
	const answer = (await kernelCall(page.page, name, input)) as Answer<T>;
	expect(answer.success, `${name}: ${JSON.stringify(answer.error)}`).toBe(true);
	return answer.data as T;
};

/** One `automation-claim` a device sent, when it sent it, and what the server answered. */
interface ClaimSeen {
	sentAt: number;
	/** Sent to ask whether anything waits, claiming nothing (#5991). */
	check: boolean;
	success: boolean;
	claims: Array<{ run: string; automation: string }>;
	retryAt?: number;
}

/** A device: a browser context of its own (its own Web Locks and channels), signed in, with the claims it sends. */
interface Device extends ShellPage {
	claims: ClaimSeen[];
}

/** Whether a request is an `automation-claim` sent to the server (`<base>api/kernel/call`). */
const isClaim = (request: Request) =>
	request.method() === 'POST' &&
	request.url().endsWith(`${BASE}api/kernel/call`) &&
	(request.postDataJSON() as { command?: string } | null)?.command === 'automation-claim';

/** Whether an `automation-claim` only asks whether anything waits (#5991). */
const isCheck = (request: Request) =>
	(request.postDataJSON() as { input?: { check?: unknown } }).input?.check !== undefined;

/** Each `automation-claim` the page sends the server, as it answered. */
function watchClaims(page: Page, claims: ClaimSeen[]): void {
	const sent = new Map<Request, number>();
	page.on('request', (request) => {
		if (isClaim(request)) sent.set(request, Date.now());
	});
	page.on('response', async (response) => {
		const sentAt = sent.get(response.request());
		if (sentAt === undefined) return;
		const body = (await response.json().catch(() => undefined)) as
			| { result?: Answer<{ claims?: ClaimSeen['claims']; retryAt?: number }> }
			| undefined;
		const data = body?.result?.data;
		claims.push({
			sentAt,
			check: isCheck(response.request()),
			success: body?.result?.success === true,
			claims: data?.claims ?? [],
			...(typeof data?.retryAt === 'number' ? { retryAt: data.retryAt } : {}),
		});
	});
}

/**
 * A device of `name`'s, signed in and reloaded, so its shell boots as that person, starts its executor when they hold
 * an automation, and claims once at boot; its own workspace row lets an automation's run act (13.2).
 */
async function device(name: (typeof PEOPLE)[number]): Promise<Device> {
	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	const page = await openShell(browser, host.root, {}, context);
	opened.push(page);
	const claims: ClaimSeen[] = [];
	watchClaims(page.page, claims);
	await must(page, 'auth-sign-in', {
		method: 'credentials',
		email: `${name}@acme.example`,
		password: PASSWORD,
	});
	await must(page, 'autonomy-set', { level: 'workspace', mode: 'act' });
	await page.page.reload();
	await page.page.waitForFunction(() => document.documentElement.dataset.loamHost === 'web');
	await page.page.evaluate(
		() => (document.querySelector('loam-shell') as unknown as { ready: Promise<void> }).ready
	);
	await expect
		.poll(async () => (await must<{ id: string }>(page, 'account-get')).id, { timeout: 15_000 })
		.toBeTruthy();
	return { ...page, claims };
}

/**
 * Holds each claim the page sends once `arm` is called, until `release` sends them all, so the test can let two
 * devices' claims reach the server together. An `automation-claim` that only checks goes through.
 */
async function claimGate(page: Page) {
	const held: Route[] = [];
	let armed = false;
	await page.route(`**${BASE}api/kernel/call`, (route) => {
		if (armed && isClaim(route.request()) && !isCheck(route.request())) held.push(route);
		else void route.fallback();
	});
	// A held claim its page abandoned (a reload) is not one the server will see.
	page.on('requestfailed', (request) => {
		const index = held.findIndex((route) => route.request() === request);
		if (index >= 0) held.splice(index, 1);
	});
	return {
		held,
		arm() {
			armed = true;
		},
		release() {
			armed = false;
			for (const route of held.splice(0)) route.continue().catch(() => {});
		},
	};
}

/** Resolves once the device has sent no claim for a second: its executor's passes at boot are over. */
async function quiet(device: Device): Promise<void> {
	const deadline = Date.now() + 15_000;
	let seen = device.claims.length;
	let since = Date.now();
	while (Date.now() - since < 1_000) {
		if (Date.now() > deadline) throw new Error('The device kept claiming');
		await device.page.waitForTimeout(100);
		if (device.claims.length !== seen) {
			seen = device.claims.length;
			since = Date.now();
		}
	}
}

/** How many times `relay-mark` was called in the page. */
const relayCalls = (page: ShellPage) =>
	page.page.evaluate(() => (globalThis as unknown as { relayCalls?: number }).relayCalls ?? 0);

/** An automation of the signed-in person's: `relay.pinged` calls `relay-mark` with the constant `tag`. */
async function automation(page: ShellPage, tag: string): Promise<string> {
	const made = await must<{ automation: { id: string } }>(page, 'automation-create', {
		title: `Mark ${tag}`,
		trigger: { event: 'relay.pinged' },
		action: { command: 'relay-mark', inputMapping: { tag: { value: tag } } },
	});
	return made.automation.id;
}

/** The rows of one table of the server's store. */
const rows = <T>(table: string): T[] =>
	(
		host.db().loam.prepare('SELECT value FROM records WHERE tbl = ?').all(table) as Array<{
			value: string;
		}>
	).map((row) => JSON.parse(row.value) as T);

/** The server's runs of these automations, by state. */
const runsOf = (automations: readonly string[]) =>
	rows<{ automation: string; state: string; executor: string }>('automation_run').filter((run) =>
		automations.includes(run.automation)
	);

/** The `marked` events the server holds for these automations' runs: each call of the action that answered. */
const markedBy = (automations: readonly string[]) =>
	rows<{ payload: unknown; cause?: string }>('app_event')
		.filter((event) => automations.some((id) => event.cause === `automation:${id}`))
		.map((event) => [event.cause, event.payload])
		.sort((a, b) => String(a[0]).localeCompare(String(b[0])));

describe('P7-C2: automations with two browsers on the hosted lane (13.2, T15)', () => {
	it('P7-C2 (T15): an event runs each matching automation exactly once while both devices claim it', async () => {
		const first = await device('ada');
		const automations = [await automation(first, 'one'), await automation(first, 'two')];
		// The second device boots holding them, so it claims at boot and on its poll, beside the first.
		const second = await device('ada');
		await expect.poll(() => second.claims.length, { timeout: 15_000 }).toBeGreaterThan(0);
		await expect.poll(() => first.claims.length, { timeout: 15_000 }).toBeGreaterThan(0);
		const gates = [await claimGate(first.page), await claimGate(second.page)];
		for (const gate of gates) gate.arm();
		const before = { first: first.claims.length, second: second.claims.length };

		// Both claim after the publish, the first at once and the second at a reload's boot, and each claim is held until
		// both are, then sent together: the server alone decides which device runs what.
		await must(first, 'relay-ping', { n: 1 });
		await second.page.reload();
		await expect
			.poll(() => gates.map((gate) => gate.held.length > 0), { timeout: 15_000 })
			.toEqual([true, true]);
		for (const gate of gates) gate.release();
		await expect
			.poll(() => runsOf(automations).map((run) => [run.automation, run.state]), {
				timeout: 20_000,
			})
			.toEqual(
				expect.arrayContaining([
					[automations[0], 'done'],
					[automations[1], 'done'],
				])
			);
		// Both held claims were answered: each device's executor took part.
		const after = [first.claims.slice(before.first), second.claims.slice(before.second)].map(
			(seen) => seen.filter((each) => !each.check)
		);
		expect(after.map((seen) => seen[0]?.success)).toEqual([true, true]);

		// Each automation ran once: one run, one call answered, handed to one claim across both devices.
		expect(runsOf(automations)).toHaveLength(2);
		expect((await relayCalls(first)) + (await relayCalls(second))).toBe(2);
		expect(markedBy(automations)).toEqual(
			[
				[`automation:${automations[0]}`, { tag: 'one' }],
				[`automation:${automations[1]}`, { tag: 'two' }],
			].sort((a, b) => String(a[0]).localeCompare(String(b[0])))
		);
		const handed = after.flat().flatMap((seen) => seen.claims.map((claim) => claim.automation));
		expect(handed.sort()).toEqual([...automations].sort());
	}, 90_000);

	it('P7-C2 (T15): a device that starts while the first is inside the call claims nothing, and the run ends once', async () => {
		// The second device is signed in first, before any automation, so its executor waits for a reload's boot.
		const second = await device('bea');
		const first = await device('bea');
		const made = await automation(first, 'held');
		// The first device stays inside `relay-mark` until the test lets it go.
		await first.page.evaluate(() => {
			const page = globalThis as unknown as { relayHold?: Promise<void>; relayGo?: () => void };
			page.relayHold = new Promise<void>((resolve) => {
				page.relayGo = resolve;
			});
		});
		await must(first, 'relay-ping', { n: 2 });
		await expect.poll(() => relayCalls(first), { timeout: 15_000 }).toBe(1);
		expect(runsOf([made]).map((run) => run.state)).toEqual(['claimed']);

		// The second device's executor starts now: its boot's claim finds the run's lease live and is told when it lapses.
		expect(second.claims).toEqual([]);
		await second.page.reload();
		await expect
			.poll(() => second.claims.some((seen) => seen.retryAt !== undefined), { timeout: 15_000 })
			.toBe(true);
		expect(second.claims.flatMap((seen) => seen.claims)).toEqual([]);

		await first.page.evaluate(() => (globalThis as unknown as { relayGo: () => void }).relayGo());
		await expect
			.poll(() => runsOf([made]).map((run) => run.state), { timeout: 15_000 })
			.toEqual(['done']);
		// Once, from the first device: one call answered, and the second never ran it.
		expect(markedBy([made])).toEqual([[`automation:${made}`, { tag: 'held' }]]);
		expect(await relayCalls(first)).toBe(1);
		expect(await relayCalls(second)).toBe(0);
		expect(second.claims.flatMap((seen) => seen.claims)).toEqual([]);
	}, 90_000);

	it(
		"P7-C2: a publish on a device that never claims runs on the other's idle executor at its next poll, within 30 seconds",
		async () => {
			const idle = await device('cy');
			const made = await automation(idle, 'woken');
			const other = await device('cy');
			// The publishing device never claims, as one closed after its publish: its claims never reach the server.
			await other.page.route(`**${BASE}api/kernel/call`, (route) =>
				isClaim(route.request()) ? route.abort() : route.fallback()
			);
			// The idle device boots again, claims and finds nothing, and goes quiet: only its poll, 30 seconds on, wakes it.
			const boot = idle.claims.length;
			await idle.page.reload();
			await expect.poll(() => idle.claims.length, { timeout: 15_000 }).toBeGreaterThan(boot);
			await quiet(idle);
			expect(idle.claims.slice(boot).flatMap((seen) => seen.claims)).toEqual([]);

			const publishedAt = Date.now();
			await must(other, 'relay-ping', { n: 3 });
			await expect
				.poll(() => runsOf([made]).map((run) => run.state), { timeout: POLL_MS + 15_000 })
				.toEqual(['done']);
			// Its first claim after the publish ran it: sent at its poll, within 30 seconds of the publish (and a list's
			// round trip, which the poll's pass reads first), and the call answered at once after it.
			const won = idle.claims.find((seen) => seen.sentAt >= publishedAt && !seen.check);
			expect(won?.claims.map((claim) => claim.automation)).toEqual([made]);
			// Its poll, not another wake: about 30 seconds after the claim before the publish.
			const last = idle.claims.filter((seen) => seen.sentAt < publishedAt).at(-1);
			expect((won?.sentAt ?? 0) - (last?.sentAt ?? 0)).toBeGreaterThan(POLL_MS - 2_000);
			expect((won?.sentAt ?? Number.POSITIVE_INFINITY) - publishedAt).toBeLessThan(POLL_MS + 1_000);
			const [marked] = rows<{ cause?: string; at: number }>('app_event').filter(
				(event) => event.cause === `automation:${made}`
			);
			expect((marked?.at ?? Number.POSITIVE_INFINITY) - (won?.sentAt ?? 0)).toBeLessThan(5_000);
			expect(other.claims.flatMap((seen) => seen.claims)).toEqual([]);
			expect(await relayCalls(other)).toBe(0);
			expect(markedBy([made])).toEqual([[`automation:${made}`, { tag: 'woken' }]]);
		},
		POLL_MS + 60_000
	);
});
