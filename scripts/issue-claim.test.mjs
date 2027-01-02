import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import {
	callGateway,
	claimBody,
	EXIT_HELD,
	gatewayTimeoutMs,
	IN_PROGRESS,
	machineAlias,
	parseGitHubRepo,
	resolveGatewayConfig,
	run,
	sessionTag,
	standingClaims,
} from './issue-claim.mjs';

const NOW = Date.parse('2026-11-19T12:00:00Z');
const HOUR = 3_600_000;
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');
const BOT = 'lushly-factory-gateway[bot]';

// Never the user's own ~/.config/factory/machine-alias: every world reads this one.
const SCRATCH = mkdtempSync(join(tmpdir(), 'issue-claim-'));
after(() => rmSync(SCRATCH, { recursive: true, force: true }));
const ALIAS_FILE = join(SCRATCH, 'machine-alias');
writeFileSync(ALIAS_FILE, 'host-0a1b2c3d\n');

// A comment exactly as botcore_factory/claims.py writes it (copied from a live issue).
const factoryClaim = (branch, leaseUntil, machine = 'random') =>
	`<!-- botcore-factory:claim {"branch": ${JSON.stringify(branch)}, "leaseUntil": ${JSON.stringify(leaseUntil)}, "machine": ${JSON.stringify(machine)}} -->\n` +
	`Claimed by the software factory for branch \`${branch}\` on \`${machine}\`; the lease runs until ${leaseUntil}.`;

const gatewayClaimComment = (holder, leaseUntil, status) => {
	const payload = {
		branch: holder.branch,
		leaseUntil,
		machine: holder.machine,
		...(status ? { status } : {}),
	};
	return (
		`Claimed by the factory gateway for \`${holder.branch}\`.\n\n` +
		`<!-- botcore-factory:claim ${JSON.stringify(payload)} -->`
	);
};

const gatewayReleaseComment = (holder, reason, status) => {
	const payload = {
		branch: holder.branch,
		machine: holder.machine,
		reason,
		...(status ? { status } : {}),
	};
	return (
		`Released by the factory gateway: ${reason}\n\n` +
		`<!-- botcore-factory:release ${JSON.stringify(payload)} -->`
	);
};

/**
 * Compute authoritative gateway claims from bot-authored comments only (mirroring
 * `botcore_factory/gateway/claims.py:read_claims`), tracking releases per `(branch, machine)`.
 */
function readGatewayClaims(comments, nowMs) {
	const botComments = comments.filter((c) => (c.author ?? BOT) === BOT);
	const byBranch = new Map();
	const releasesByHolder = new Map();
	const markerRe = /<!--\s*botcore-factory:(claim|release)\s+(\{.*?\})\s*-->/s;
	for (const c of botComments) {
		const m = markerRe.exec(c.body ?? '');
		if (!m) continue;
		let v;
		try {
			v = JSON.parse(m[2]);
		} catch {
			continue;
		}
		if (m[1] === 'claim' && v.branch && v.machine && v.leaseUntil) {
			for (const [b, existing] of byBranch.entries()) {
				if (Date.parse(existing.leaseUntil) <= nowMs || b === v.branch) byBranch.delete(b);
			}
			byBranch.set(v.branch, {
				branch: v.branch,
				machine: v.machine,
				leaseUntil: v.leaseUntil,
				status: v.status,
			});
			releasesByHolder.delete(`${v.branch}\0${v.machine}`);
		} else if (m[1] === 'release' && v.branch && v.machine) {
			byBranch.delete(v.branch);
			releasesByHolder.set(`${v.branch}\0${v.machine}`, {
				branch: v.branch,
				machine: v.machine,
				status: v.status,
			});
		}
	}
	return { standing: [...byBranch.values()], releasesByHolder };
}

/**
 * In-memory read-only `gh` + faithful fake factory gateway (`issue-get`, `claim-list`,
 * `issue-claim`, `issue-release`). Any `gh` write attempt throws loudly.
 */
function world({
	issues = {},
	prs = [],
	nowMs = NOW,
	onGatewayCall,
	failGateway,
	useGateway = true,
	env: extraEnv = {},
} = {}) {
	const writes = [];
	const ghCalls = [];
	const store = {};
	for (const [n, i] of Object.entries(issues)) {
		store[n] = {
			number: Number(n),
			title: `Issue ${n}`,
			state: i.state ?? 'OPEN',
			labels: (i.labels ?? ['status:planned', 'execution:bounded']).map((name) => ({ name })),
			comments: (i.comments ?? []).map((entry) =>
				typeof entry === 'string'
					? { body: entry, author: BOT, createdAt: iso(nowMs - HOUR) }
					: { author: BOT, createdAt: iso(nowMs - HOUR), ...entry }
			),
			updatedAt: i.updatedAt ?? iso(nowMs - HOUR),
		};
	}
	const gh = (args) => {
		ghCalls.push(args);
		const [noun, verb, n] = args;
		if (noun === 'pr' && verb === 'list') return JSON.stringify(prs);
		if (noun === 'issue' && verb === 'list')
			return JSON.stringify(
				Object.values(store).filter((i) => i.labels.some((l) => l.name === IN_PROGRESS))
			);
		if (noun === 'issue' && verb === 'view') return JSON.stringify(store[n]);
		throw new Error(`unexpected gh write or command: gh ${args.join(' ')}`);
	};

	const gateway = async (command, args) => {
		if (command === 'issue-claim' || command === 'issue-release') writes.push({ command, args });
		const forced = failGateway?.(command, args);
		if (forced) return forced;
		if (onGatewayCall) {
			const override = await onGatewayCall(command, args, store);
			if (override) return override;
		}
		if (command === 'issue-get') {
			const issue = store[args.number];
			if (!issue)
				return { success: false, error: { code: 'NOT_FOUND', message: `No #${args.number}` } };
			const { standing } = readGatewayClaims(issue.comments, nowMs);
			const live = standing.filter((c) => Date.parse(c.leaseUntil) > nowMs);
			const active = live.at(-1) ?? standing.at(-1) ?? null;
			const labels = issue.labels.map((l) => l.name);
			return {
				success: true,
				data: {
					number: issue.number,
					state: issue.state.toLowerCase(),
					title: issue.title,
					labels,
					...(active
						? {
								claim: {
									number: issue.number,
									holder: { branch: active.branch, machine: active.machine },
									leaseUntil: active.leaseUntil,
									stale: Date.parse(active.leaseUntil) <= nowMs,
									labelMatches: labels.includes(IN_PROGRESS),
								},
							}
						: {}),
				},
			};
		}
		if (command === 'claim-list') {
			const claims = [];
			for (const issue of Object.values(store)) {
				if (issue.state !== 'OPEN') continue;
				const { standing } = readGatewayClaims(issue.comments, nowMs);
				const live = standing.filter((c) => Date.parse(c.leaseUntil) > nowMs);
				const active = live.at(-1) ?? standing.at(-1) ?? null;
				if (!active) continue;
				const stale = Date.parse(active.leaseUntil) <= nowMs;
				if (args.stale !== undefined && args.stale !== stale) continue;
				claims.push({
					number: issue.number,
					title: issue.title,
					holder: { branch: active.branch, machine: active.machine },
					leaseUntil: active.leaseUntil,
					stale,
					labelMatches: issue.labels.some((l) => l.name === IN_PROGRESS),
				});
			}
			return { success: true, data: { claims } };
		}
		if (command === 'issue-claim') {
			const { numbers, holder, lease_hours: hours = 24 } = args;
			const leaseUntil = iso(nowMs + hours * HOUR);
			const plan = [];
			for (const num of numbers) {
				const issue = store[num];
				if (!issue) return { success: false, error: { code: 'NOT_FOUND', message: `No #${num}` } };
				if (issue.state !== 'OPEN') {
					return {
						success: false,
						error: { code: 'ISSUE_CLOSED', message: `Issue ${num} is closed` },
					};
				}
				const { standing } = readGatewayClaims(issue.comments, nowMs);
				const live = standing.filter((c) => Date.parse(c.leaseUntil) > nowMs);
				const own = live.find((c) => c.branch === holder.branch && c.machine === holder.machine);
				if (!own && live.length) {
					const other = live.at(-1);
					return {
						success: false,
						error: {
							code: 'ALREADY_CLAIMED',
							message: `Issue ${num} is held by ${other.branch} on ${other.machine}`,
							details: {
								number: num,
								holder: { branch: other.branch, machine: other.machine },
								leaseUntil: other.leaseUntil,
							},
						},
					};
				}
				const currentStatus = issue.labels
					.map((l) => l.name)
					.find((l) => l.startsWith('status:') && l !== IN_PROGRESS);
				const priorStatus = own?.status ?? currentStatus ?? standing.at(-1)?.status;
				plan.push({ issue, renewed: Boolean(own), priorStatus });
			}
			const claims = [];
			for (const { issue, renewed, priorStatus } of plan) {
				issue.comments.push({
					body: gatewayClaimComment(holder, leaseUntil, priorStatus),
					author: BOT,
					createdAt: iso(nowMs),
				});
				issue.labels = issue.labels.filter((l) => !l.name.startsWith('status:'));
				issue.labels.push({ name: IN_PROGRESS });
				claims.push({ number: issue.number, holder, leaseUntil, renewed });
			}
			return { success: true, data: { claims } };
		}
		if (command === 'issue-release') {
			const { number: num, holder, reason, force = false } = args;
			const issue = store[num];
			if (!issue) return { success: false, error: { code: 'NOT_FOUND', message: `No #${num}` } };
			const { standing, releasesByHolder } = readGatewayClaims(issue.comments, nowMs);
			const live = standing.filter((c) => Date.parse(c.leaseUntil) > nowMs);
			const hasLabel = issue.labels.some((l) => l.name === IN_PROGRESS);
			const key = `${holder.branch}\0${holder.machine}`;
			const requested = standing.find((c) => c.branch === holder.branch);
			let target = null;
			if (requested) {
				if (requested.machine !== holder.machine && !force) {
					return {
						success: false,
						error: {
							code: 'NOT_HOLDER',
							message: `Issue ${num} is held by ${requested.branch} on ${requested.machine}`,
						},
					};
				}
				target = requested;
			} else if (force && standing.length) {
				target = live.at(-1) ?? standing.at(-1);
			} else if (releasesByHolder.has(key)) {
				const rel = releasesByHolder.get(key);
				if (issue.state === 'OPEN' && live.length)
					return { success: true, data: { released: true, changed: false } };
				if (hasLabel) {
					issue.labels = issue.labels.filter((l) => l.name !== IN_PROGRESS);
					if (issue.state === 'OPEN') issue.labels.push({ name: rel.status ?? 'status:planned' });
					return { success: true, data: { released: true, changed: true } };
				}
				return { success: true, data: { released: true, changed: false } };
			} else if (standing.length) {
				const other = live.at(-1) ?? standing.at(-1);
				return {
					success: false,
					error: {
						code: 'NOT_HOLDER',
						message: `Issue ${num} is held by ${other.branch} on ${other.machine}`,
					},
				};
			} else {
				return {
					success: false,
					error: { code: 'NOT_CLAIMED', message: `Issue ${num} is not claimed` },
				};
			}
			const releasedHolder = force ? { branch: target.branch, machine: target.machine } : holder;
			issue.comments.push({
				body: gatewayReleaseComment(releasedHolder, reason, target.status),
				author: BOT,
				createdAt: iso(nowMs),
			});
			const surviving = live.filter((c) => c.branch !== target.branch);
			if (!surviving.length) {
				issue.labels = issue.labels.filter((l) => l.name !== IN_PROGRESS);
				if (issue.state === 'OPEN') {
					issue.labels = issue.labels.filter((l) => !l.name.startsWith('status:'));
					issue.labels.push({ name: target.status ?? 'status:planned' });
				}
			}
			return { success: true, data: { released: true, changed: true } };
		}
		throw new Error(`unexpected gateway command: ${command}`);
	};
	const lines = [];
	const git = (args) => {
		if (args[0] === 'remote' && args[1] === 'get-url')
			return 'https://github.com/lushly-dev/afd.git';
		return 't3/a';
	};
	const deps = {
		gh,
		...(useGateway ? { gateway } : {}),
		now: () => nowMs,
		aliasFile: ALIAS_FILE,
		env: { T3CODE_THREAD_ID: 'thread-a', ...extraEnv },
		git,
		log: (s) => lines.push(s),
		error: (s) => lines.push(s),
	};
	const labels = (n) => store[n].labels.map((l) => l.name);
	return { deps, writes, ghCalls, lines, labels, store };
}

// The histories the factory's triage scenario and tests/test_commands.py read too.
const HISTORIES = JSON.parse(
	readFileSync(
		new URL(
			'../docs/features/active/software-factory/scenarios/fixtures/claim-histories.json',
			import.meta.url
		),
		'utf8'
	)
);
const AT = Date.parse(HISTORIES.now);

/** One fixture issue as a fake-gh world (offline check parity) or gateway-backed world. */
function history(number, { useGateway = false, env = {} } = {}) {
	const { labels, comments } = HISTORIES.issues.find((issue) => issue.number === number);
	const w = world({
		nowMs: AT,
		useGateway,
		env,
		issues: { [number]: { labels, comments: comments.map((c) => c.body), updatedAt: iso(AT) } },
		prs: HISTORIES.pullRequests.map((pr) => ({
			number: pr.number,
			headRefName: pr.branch,
			closingIssuesReferences: pr.closes.map((n) => ({ number: n })),
		})),
	});
	const as = (branch, ...argv) =>
		run(argv, {
			...w.deps,
			now: () => AT,
			git: (args) => (args[0] === 'remote' ? 'https://github.com/lushly-dev/afd.git' : branch),
			env: { T3CODE_THREAD_ID: `thread-${branch}`, ...env },
		});
	const branches = () => standingClaims(w.store[number].comments).map((c) => c.branch);
	return { ...w, as, branches };
}

test('issue-claim check names the standing holder in the factory triage histories', async () => {
	for (const { number, title, expected } of HISTORIES.issues) {
		const want = expected.cli ?? expected;
		const w = history(number, { useGateway: false });
		const status = await w.as('fix/observer', 'check', String(number), '--json');
		const [row] = JSON.parse(w.lines[0]);
		const seen = { state: row.state, holder: row.holder?.branch ?? null };
		assert.deepEqual(seen, { state: want.state, holder: want.holder }, title);
		assert.equal(status, want.state === 'held' ? EXIT_HELD : 0, title);
		if (want.leaseUntil) assert.equal(row.holder.leaseUntil, want.leaseUntil, title);
		if (want.machine) assert.equal(row.holder.machine, want.machine, title);
		assert.deepEqual(w.writes, [], title);
	}
});

test('claim sends issue-claim through the factory gateway with zero gh writes', async () => {
	const w = world({ issues: { 7: {} } });
	assert.equal(await run(['claim', '7'], w.deps), 0);
	assert.deepEqual(w.writes, [
		{
			command: 'issue-claim',
			args: {
				repo: 'lushly-dev/afd',
				numbers: [7],
				holder: { branch: 't3/a', machine: 'host-0a1b2c3d' },
				lease_hours: 24,
			},
		},
	]);
	assert.match(w.lines.at(-1), /#7: claimed for t3\/a until 2026-11-20T12:00:00Z/);
	assert.equal(await run(['check', '7'], w.deps), 0);
	assert.match(w.lines.at(-1), /#7: yours/);
});

test('same-branch release from another machine sends caller machine and exits EXIT_HELD', async () => {
	// Astra B1: copying machine from the comment would defeat gateway NOT_HOLDER.
	const w = world({
		issues: {
			50: {
				labels: [IN_PROGRESS, 'execution:bounded'],
				comments: [gatewayClaimComment({ branch: 't3/a', machine: 'other-box' }, iso(NOW + HOUR))],
			},
		},
	});
	assert.equal(await run(['release', '50'], w.deps), EXIT_HELD);
	assert.equal(w.writes.length, 1);
	assert.deepEqual(w.writes[0].args.holder, { branch: 't3/a', machine: 'host-0a1b2c3d' });
	assert.ok(w.labels(50).includes(IN_PROGRESS));
});

test('claims and releases wait 150 s for the gateway; other calls keep 60 s', () => {
	assert.equal(gatewayTimeoutMs('issue-claim'), 150_000);
	assert.equal(gatewayTimeoutMs('issue-release'), 150_000);
	assert.equal(gatewayTimeoutMs('issue-get'), 60_000);
	assert.equal(gatewayTimeoutMs('claim-list'), 60_000);
});

test('a claim that landed after its reply was lost is confirmed by reading it back', async () => {
	// #5373: behind a burst of slow filings the client gave up while the claim still landed.
	const w = world({
		issues: { 31: {}, 32: {} },
		onGatewayCall: async (command, args, store) => {
			if (command !== 'issue-claim') return null;
			for (const n of args.numbers) {
				store[n].comments.push({
					body: gatewayClaimComment(args.holder, iso(NOW + 24 * HOUR), 'status:planned'),
					author: BOT,
					createdAt: iso(NOW),
				});
				store[n].labels = [{ name: 'execution:bounded' }, { name: IN_PROGRESS }];
			}
			return {
				success: false,
				error: { code: 'GATEWAY_UNAVAILABLE', message: 'Factory gateway request timed out' },
			};
		},
	});
	assert.equal(await run(['claim', '31', '32'], w.deps), 0);
	const output = w.lines.join('\n');
	assert.match(
		output,
		/#31: claimed for t3\/a until .* \(confirmed by reading it back after GATEWAY_UNAVAILABLE\)/
	);
	assert.match(output, /#32: claimed for t3\/a/);
	assert.equal(w.writes.length, 1); // Read back, never sent again.
});

test('a claim whose marker landed but whose status swap did not stays uncertain', async () => {
	// The gateway left a pending swap only the same claim finishes: never report it claimed.
	const w = world({
		issues: { 35: {} },
		onGatewayCall: async (command, args, store) => {
			if (command !== 'issue-claim') return null;
			store[35].comments.push({
				body: gatewayClaimComment(args.holder, iso(NOW + 24 * HOUR), 'status:planned'),
				author: BOT,
				createdAt: iso(NOW),
			});
			return {
				success: false,
				error: { code: 'GATEWAY_UNAVAILABLE', message: 'Factory gateway request timed out' },
			};
		},
	});
	assert.equal(await run(['claim', '35'], w.deps), 1);
	assert.match(w.lines.join('\n'), /Outcome uncertain for #35/);
});

test('a failure the gateway answered is never read back as claimed', async () => {
	const w = world({
		issues: { 36: {} },
		onGatewayCall: async (command, args, store) => {
			if (command !== 'issue-claim') return null;
			store[36].comments.push({
				body: gatewayClaimComment(args.holder, iso(NOW + 24 * HOUR), 'status:planned'),
				author: BOT,
				createdAt: iso(NOW),
			});
			store[36].labels = [{ name: 'execution:bounded' }, { name: IN_PROGRESS }];
			return { success: false, error: { code: 'GITHUB_UNAVAILABLE', message: 'HTTP 502' } };
		},
	});
	assert.equal(await run(['claim', '36'], w.deps), 1);
	assert.match(w.lines.join('\n'), /Outcome uncertain for #36/);
});

test('a lost reply whose claim did not land stays uncertain and is not repeated', async () => {
	const w = world({
		issues: { 33: {} },
		failGateway: (command) =>
			command === 'issue-claim'
				? { success: false, error: { code: 'GATEWAY_UNAVAILABLE', message: 'timed out' } }
				: null,
	});
	assert.equal(await run(['claim', '33'], w.deps), 1);
	assert.match(w.lines.join('\n'), /Outcome uncertain for #33/);
	assert.equal(w.writes.length, 1);
});

test('a renewal whose lease did not move is not confirmed by reading it back', async () => {
	const lease = iso(NOW + 2 * HOUR);
	const w = world({
		issues: {
			34: {
				labels: [IN_PROGRESS, 'execution:bounded'],
				comments: [gatewayClaimComment({ branch: 't3/a', machine: 'host-0a1b2c3d' }, lease)],
			},
		},
		failGateway: (command) =>
			command === 'issue-claim'
				? { success: false, error: { code: 'GATEWAY_UNAVAILABLE', message: 'timed out' } }
				: null,
	});
	assert.equal(await run(['claim', '34'], w.deps), 1);
	assert.match(w.lines.join('\n'), /Outcome uncertain for #34/);
});

test('partial-write outage reports uncertain outcome and retry with same holder succeeds', async () => {
	// Astra B3: transport/GitHub failure after partial write must not say "Claimed none".
	let failOnce = true;
	const w = world({
		issues: { 22: {}, 23: {} },
		onGatewayCall: async (command, args, store) => {
			if (command === 'issue-claim' && failOnce) {
				failOnce = false;
				// Simulate #22 written before GitHub outage hit #23.
				store[22].comments.push({
					body: gatewayClaimComment(args.holder, iso(NOW + 24 * HOUR), 'status:planned'),
					author: BOT,
					createdAt: iso(NOW),
				});
				store[22].labels = [{ name: 'execution:bounded' }, { name: IN_PROGRESS }];
				return {
					success: false,
					error: { code: 'GITHUB_UNAVAILABLE', message: 'HTTP 502 while claiming #23' },
				};
			}
			return null;
		},
	});
	assert.equal(await run(['claim', '22', '23'], w.deps), 1);
	const output = w.lines.join('\n');
	assert.match(output, /Outcome uncertain for #22 #23/);
	assert.doesNotMatch(output, /Claimed none of #22 #23/);

	// Retrying the same claim with the same holder renews #22 and claims #23 cleanly.
	w.lines.length = 0;
	assert.equal(await run(['claim', '22', '23'], w.deps), 0);
	assert.match(w.lines.join('\n'), /#22: renewed for t3\/a/);
	assert.match(w.lines.join('\n'), /#23: claimed for t3\/a/);
});

test('release retry after failed label write reaches gateway issue-release and heals label', async () => {
	// Astra B4: release comment landed, label write failed -> retry must reach gateway and heal.
	const holder = { branch: 't3/a', machine: 'host-0a1b2c3d' };
	const w = world({
		issues: {
			61: {
				labels: [IN_PROGRESS, 'execution:bounded'],
				comments: [
					gatewayClaimComment(holder, iso(NOW + HOUR), 'status:deferred'),
					gatewayReleaseComment(holder, 'done', 'status:deferred'),
				],
			},
		},
	});
	assert.equal(await run(['release', '61'], w.deps), 0);
	assert.equal(w.writes.length, 1);
	assert.equal(w.writes[0].command, 'issue-release');
	assert.deepEqual(w.labels(61), ['execution:bounded', 'status:deferred']);
});

test('documented gateway-format sequence: branch before claim, renew same branch, release to switch', async () => {
	// Astra B5: gateway claims bind to (branch, machine); switching branches requires release first.
	const w = world({ issues: { 70: {} } });
	const runOn = (branch, ...argv) =>
		run(argv, {
			...w.deps,
			git: (args) => (args[0] === 'remote' ? 'https://github.com/lushly-dev/afd.git' : branch),
		});
	assert.equal(await runOn('fix/first', 'claim', '70'), 0);
	assert.equal(await runOn('fix/first', 'claim', '70', '--hours', '48'), 0);
	assert.match(w.lines.at(-1), /#70: renewed for fix\/first/);
	// Switching branch without releasing is held.
	assert.equal(await runOn('fix/second', 'claim', '70'), EXIT_HELD);
	// Release old branch explicitly, then claim on the new branch.
	assert.equal(await runOn('fix/second', 'release', '70', '--branch', 'fix/first'), 0);
	assert.equal(await runOn('fix/second', 'claim', '70'), 0);
	assert.match(w.lines.at(-1), /#70: claimed for fix\/second/);
});

test('gateway issue-get ignores untrusted comments and preserves stripped-label live leases', async () => {
	// Astra B6: untrusted comment never blocks intake; stripped label never hides a live lease.
	const spoofed = world({
		issues: {
			80: {
				labels: [IN_PROGRESS, 'execution:bounded'],
				comments: [
					{
						author: 'random-user',
						body: factoryClaim('evil/spoof', iso(NOW + HOUR), 'evil-box'),
					},
				],
			},
		},
	});
	// Untrusted comment is ignored by gateway issue-get (no holder named evil/spoof; claim succeeds).
	assert.equal(await run(['check', '80'], spoofed.deps), 0);
	assert.doesNotMatch(spoofed.lines.join('\n'), /evil\/spoof/);
	assert.equal(await run(['claim', '80'], spoofed.deps), 0);

	// Stripped label with a live gateway lease is STILL held in check and STILL ended by release.
	const stripped = world({
		issues: {
			81: {
				labels: ['execution:bounded'],
				comments: [
					{
						author: BOT,
						body: gatewayClaimComment(
							{ branch: 't3/a', machine: 'host-0a1b2c3d' },
							iso(NOW + HOUR)
						),
					},
				],
			},
		},
	});
	assert.equal(await run(['check', '81'], stripped.deps), 0);
	assert.match(stripped.lines.at(-1), /#81: yours/);
	assert.equal(await run(['release', '81'], stripped.deps), 0);
	assert.equal(stripped.writes.length, 1);
	assert.equal(stripped.writes[0].command, 'issue-release');
});

test('reads and writes target the same resolved repository via explicit --repo', async () => {
	// Astra B8 & Pass 3 I8: explicit --repo overrides origin remote on both gh reads and gateway calls.
	const explicit = world({ issues: { 90: {} } });
	assert.equal(await run(['claim', '90', '--repo', 'other-org/other-repo'], explicit.deps), 0);
	assert.ok(explicit.ghCalls.length > 0);
	for (const call of explicit.ghCalls) {
		const idx = call.indexOf('--repo');
		assert.ok(
			idx >= 0 && call[idx + 1] === 'other-org/other-repo',
			`expected --repo other-org/other-repo on gh ${call.join(' ')}`
		);
	}
	assert.equal(explicit.writes[0].args.repo, 'other-org/other-repo');

	// Default resolution from origin remote also passes --repo to gh reads and gateway writes.
	const fromOrigin = world({ issues: { 90: {} } });
	assert.equal(await run(['claim', '90'], fromOrigin.deps), 0);
	for (const call of fromOrigin.ghCalls) {
		const idx = call.indexOf('--repo');
		assert.ok(idx >= 0 && call[idx + 1] === 'lushly-dev/afd');
	}
	assert.equal(fromOrigin.writes[0].args.repo, 'lushly-dev/afd');
});

test('reopened issue with leftover status:in-progress and no gateway claim is claimable', async () => {
	// Astra Pass 3 B2: when an issue reopens before clear-closed-claim runs, status:in-progress
	// remains with no gateway claim; check and claim let the gateway adjudicate (while open PRs
	// closing the issue still block intake).
	const free = world({
		issues: { 92: { labels: [IN_PROGRESS, 'execution:bounded'], comments: [] } },
	});
	assert.equal(await run(['check', '92'], free.deps), 0);
	assert.equal(await run(['claim', '92'], free.deps), 0);
	assert.equal(free.writes.length, 1);
	assert.equal(free.writes[0].command, 'issue-claim');

	const heldByPr = world({
		issues: { 92: { labels: [IN_PROGRESS, 'execution:bounded'], comments: [] } },
		prs: [{ number: 88, headRefName: 'fix/other', closingIssuesReferences: [{ number: 92 }] }],
	});
	assert.equal(await run(['claim', '92'], heldByPr.deps), EXIT_HELD);
	assert.deepEqual(heldByPr.writes, []);
});

test('claim handles gateway ALREADY_CLAIMED race atomically with EXIT_HELD', async () => {
	const w = world({
		issues: { 12: {}, 13: {} },
		onGatewayCall: async (command, _args, store) => {
			if (command === 'issue-claim') {
				store[13].comments.push({
					body: factoryClaim('fleet/13', iso(NOW + HOUR)),
					author: BOT,
					createdAt: iso(NOW),
				});
			}
			return null;
		},
	});
	assert.equal(await run(['claim', '12', '13'], w.deps), EXIT_HELD);
	assert.match(w.lines.join('\n'), /#13: held by branch fleet\/13 on random/);
	assert.match(w.lines.join('\n'), /Claimed none of #12 #13/);
	assert.deepEqual(w.labels(12), ['status:planned', 'execution:bounded']);
});

test("claim refuses an outside account's unaccepted issue with EXIT_HELD (#4167)", async () => {
	const w = world({
		issues: { 12: {}, 13: {} },
		onGatewayCall: async (command) =>
			command === 'issue-claim'
				? {
						success: false,
						error: {
							code: 'NOT_DISPATCHABLE',
							message:
								'Issue 13 is from outside account user mallory without intake:accepted, which only the owner adds; nothing was claimed',
							suggestion: 'Leave it to the owner: only the owner adds intake:accepted',
							details: { number: 13 },
						},
					}
				: null,
	});
	assert.equal(await run(['claim', '12', '13'], w.deps), EXIT_HELD);
	const out = w.lines.join('\n');
	assert.match(out, /Issue 13 is from outside account user mallory/);
	assert.match(out, /only the owner adds intake:accepted/);
	assert.match(out, /Claimed none of #12 #13: leave it to the owner/);
	assert.deepEqual(w.labels(12), ['status:planned', 'execution:bounded']);
});

test('claim skips closed issues and refuses held sets before calling gateway', async () => {
	const held = world({
		issues: {
			12: {},
			13: {
				labels: [IN_PROGRESS],
				comments: [gatewayClaimComment({ branch: 'fix/other', machine: 'box' }, iso(NOW + HOUR))],
			},
		},
	});
	assert.equal(await run(['claim', '12', '13'], held.deps), EXIT_HELD);
	assert.deepEqual(held.writes, []);

	const mixed = world({ issues: { 14: { state: 'CLOSED' }, 15: {} } });
	assert.equal(await run(['claim', '14', '15'], mixed.deps), 0);
	assert.deepEqual(
		mixed.writes.map((x) => x.args.numbers),
		[[15]]
	);
});

test('claim fails closed on pre-write config refusal with Claimed none', async () => {
	const w = world({
		issues: { 22: {} },
		failGateway: (cmd) =>
			cmd === 'issue-claim'
				? {
						success: false,
						error: {
							code: 'MISSING_CONFIG',
							message: 'missing url',
							suggestion: 'Configure FACTORY_GATEWAY_URL.',
						},
					}
				: null,
	});
	assert.equal(await run(['claim', '22'], w.deps), 1);
	assert.match(w.lines.join('\n'), /MISSING_CONFIG: missing url/);
	assert.match(w.lines.join('\n'), /Claimed none of #22\./);
	assert.deepEqual(w.labels(22), ['status:planned', 'execution:bounded']);
});

test('--force refuses locally on /session and succeeds on /owner', async () => {
	// Opus I3: --force on non-owner route refuses clearly before calling the gateway.
	const onSession = world({
		issues: {
			19: { labels: [IN_PROGRESS], comments: [factoryClaim('fleet/19', iso(NOW + HOUR))] },
		},
	});
	assert.equal(await run(['release', '19', '--force'], onSession.deps), 1);
	assert.match(onSession.lines.join('\n'), /--force requires the \/owner gateway route/);
	assert.deepEqual(onSession.writes, []);

	const onOwner = world({
		env: { FACTORY_GATEWAY_ROUTE: 'owner' },
		issues: {
			19: { labels: [IN_PROGRESS], comments: [factoryClaim('fleet/19', iso(NOW + HOUR))] },
		},
	});
	assert.equal(await run(['release', '19', '--force'], onOwner.deps), 0);
	assert.equal(onOwner.writes.at(-1).args.force, true);
	assert.equal(standingClaims(onOwner.store[19].comments).length, 0);
	assert.ok(!onOwner.labels(19).includes(IN_PROGRESS));
});

test('label-only issue without gateway claim suggests issue-label on foreman or owner', async () => {
	// Opus I4: stray status:in-progress label gives an actionable suggestion instead of raw NOT_CLAIMED.
	const w = world({
		issues: { 91: { labels: [IN_PROGRESS, 'execution:bounded'], comments: [] } },
	});
	assert.equal(await run(['release', '91'], w.deps), 1);
	assert.match(w.lines.join('\n'), /issue-label on the \/foreman or \/owner route/);
});

test('release restores prior status and preserves surviving claims', async () => {
	const w = world({ issues: { 18: { labels: ['status:deferred', 'execution:bounded'] } } });
	assert.equal(await run(['claim', '18'], w.deps), 0);
	assert.deepEqual(w.labels(18), ['execution:bounded', IN_PROGRESS]);
	assert.equal(await run(['release', '18', '--reason', 'done for now'], w.deps), 0);
	assert.deepEqual(w.writes.at(-1), {
		command: 'issue-release',
		args: {
			repo: 'lushly-dev/afd',
			number: 18,
			holder: { branch: 't3/a', machine: 'host-0a1b2c3d' },
			reason: 'done for now',
		},
	});
	assert.equal('force' in w.writes.at(-1).args, false, '/session must not receive force key');
	assert.deepEqual(w.labels(18), ['execution:bounded', 'status:deferred']);
	assert.equal(standingClaims(w.store[18].comments).length, 0);
});

test('owner force release clears only active holder when caller owns neither claim', async () => {
	// Astra Pass 3 B1: caller owns neither of two standing claims; --force must release only
	// the active holder (fix/bravo) and leave the other standing claim (fix/alpha) intact.
	const w = history(302, { useGateway: true, env: { FACTORY_GATEWAY_ROUTE: 'owner' } });
	assert.equal(await w.as('fix/outsider', 'release', '302', '--force'), 0);
	assert.deepEqual(w.branches(), ['fix/alpha']);
	assert.ok(w.labels(302).includes(IN_PROGRESS));
	assert.match(w.lines.at(-1), /still held by branch fix\/alpha on workstation/);
	// The first call for caller's own branch must NOT pass force=true, and only activeHolder gets force=true.
	assert.equal(w.writes.length, 2);
	assert.equal(w.writes[0].args.holder.branch, 'fix/outsider');
	assert.equal('force' in w.writes[0].args, false);
	assert.equal(w.writes[1].args.holder.branch, 'fix/bravo');
	assert.equal(w.writes[1].args.force, true);
});

test('force release on /owner ends both the caller and the holder while leaving a third live claim', async () => {
	const third =
		'<!-- botcore-factory:claim {"branch":"fix/charlie-2","machine":"mini","leaseUntil":"2030-01-04T00:00:00Z"} -->';
	const w = history(302, {
		useGateway: true,
		env: { FACTORY_GATEWAY_ROUTE: 'owner' },
	});
	// Gateway issue-get reports the latest standing live claim as active holder. Order comments
	// [fix/charlie-2, fix/bravo (caller), fix/alpha (active holder)] so --force ends both the
	// caller and the active holder while leaving fix/charlie-2 intact.
	w.store[302].comments.reverse();
	w.store[302].comments.unshift({ body: third, author: BOT, createdAt: iso(AT - 2 * HOUR) });
	assert.equal(await w.as('fix/bravo', 'release', '302', '--force', '--machine', 'workstation'), 0);
	assert.deepEqual(w.branches(), ['fix/charlie-2']);
	assert.ok(w.labels(302).includes(IN_PROGRESS));
	assert.match(w.lines.at(-1), /still held by branch fix\/charlie-2 on mini/);
});

test('closed-only release skips open issues without touching machine alias file', async () => {
	const aliasFile = join(SCRATCH, 'unread', 'machine-alias');
	const w = world({ issues: { 9: {} } });
	assert.equal(await run(['check', '9'], { ...w.deps, aliasFile }), 0);
	assert.equal(await run(['release', '9', '--closed-only'], { ...w.deps, aliasFile }), 0);
	assert.equal(existsSync(aliasFile), false);
	assert.deepEqual(w.writes, []);
	assert.equal(await run(['claim', '9'], { ...w.deps, aliasFile }), 0);
	assert.match(readFileSync(aliasFile, 'utf8'), /^host-[0-9a-f]{8}\n$/);
});

test('closed issue release routes through gateway issue-release', async () => {
	const w = world({
		issues: {
			28: {
				state: 'CLOSED',
				labels: ['execution:bounded', IN_PROGRESS],
				comments: [
					gatewayClaimComment({ branch: 't3/a', machine: 'host-0a1b2c3d' }, iso(NOW + HOUR)),
				],
			},
		},
	});
	assert.equal(await run(['release', '28', '--closed-only'], w.deps), 0);
	assert.deepEqual(w.writes[0].command, 'issue-release');
	assert.deepEqual(w.labels(28), ['execution:bounded']);
});

test('planClosedClaimCleanup handles open, already-clean, label-only, and claimed closed issues', async () => {
	// Opus I5: pure workflow helper unit coverage.
	const { planClosedClaimCleanup } = await import('./issue-claim.mjs');
	assert.deepEqual(planClosedClaimCleanup({ state: 'OPEN', labels: [{ name: IN_PROGRESS }] }), {
		action: 'skip-open',
	});
	assert.deepEqual(planClosedClaimCleanup({ state: 'CLOSED', labels: [{ name: 'type:bug' }] }), {
		action: 'noop-closed',
	});
	assert.deepEqual(
		planClosedClaimCleanup({ state: 'CLOSED', labels: [{ name: IN_PROGRESS }], comments: [] }),
		{ action: 'clear', postRelease: false, removeLabel: true }
	);
	const claimed = planClosedClaimCleanup({
		state: 'CLOSED',
		labels: [{ name: IN_PROGRESS }],
		comments: [{ body: factoryClaim('fleet/29', iso(NOW + HOUR)) }],
	});
	assert.equal(claimed.action, 'clear');
	assert.equal(claimed.postRelease, true);
	assert.equal(claimed.removeLabel, true);
	assert.match(claimed.releaseBody, /botcore-factory:release \{\}/);
});

test('stale omits issues closed by an open PR on another branch', async () => {
	// Astra Pass 3 B4 & Pass 4 B1: gateway claim-list filtering applies closingIssuesReferences
	// scoped to the target repository so a same-repo PR hides the stale claim while a cross-repo
	// closing reference (elsewhere/other#9) does not hide lushly-dev/afd#9.
	const w = world({
		issues: {
			7: {
				labels: [IN_PROGRESS],
				comments: [gatewayClaimComment({ branch: 'fix/old', machine: 'box' }, iso(NOW - HOUR))],
			},
			8: {
				labels: [IN_PROGRESS],
				comments: [gatewayClaimComment({ branch: 'fix/dead', machine: 'box' }, iso(NOW - HOUR))],
			},
			9: {
				labels: [IN_PROGRESS],
				comments: [gatewayClaimComment({ branch: 'fix/stale9', machine: 'box' }, iso(NOW - HOUR))],
			},
		},
		prs: [
			{
				number: 81,
				headRefName: 'fix/other',
				closingIssuesReferences: [
					{
						number: 7,
						repository: { owner: { login: 'lushly-dev' }, name: 'afd' },
						url: 'https://github.com/lushly-dev/afd/issues/7',
					},
				],
			},
			{
				number: 82,
				headRefName: 'fix/cross-repo',
				closingIssuesReferences: [
					{
						number: 9,
						repository: { owner: { login: 'elsewhere' }, name: 'other' },
						url: 'https://github.com/elsewhere/other/issues/9',
					},
				],
			},
		],
	});
	assert.equal(await run(['check', '7'], w.deps), EXIT_HELD);
	assert.match(w.lines.at(-1), /held by open PR #81/);
	assert.equal(await run(['check', '9'], w.deps), 0);
	w.lines.length = 0;
	assert.equal(await run(['stale', '--json'], w.deps), 0);
	const rows = JSON.parse(w.lines[0]);
	assert.deepEqual(
		rows.map((r) => r.number),
		[8, 9]
	);
});

test('stale uses gateway claim-list when configured and filters out open-PR branches', async () => {
	const w = world({
		issues: {
			20: { labels: [IN_PROGRESS], comments: [factoryClaim('fleet/20', iso(NOW - HOUR))] },
			21: { labels: [IN_PROGRESS], comments: [factoryClaim('fleet/21', iso(NOW + HOUR))] },
			22: { labels: [IN_PROGRESS], comments: [factoryClaim('fleet/22', iso(NOW - HOUR))] },
		},
		prs: [{ number: 55, headRefName: 'fleet/22', closingIssuesReferences: [] }],
	});
	assert.equal(await run(['stale'], w.deps), 0);
	assert.equal(w.lines.length, 1);
	assert.match(w.lines[0], /^#20 /);
	assert.deepEqual(w.writes, []);
});

test("a machine goes by the operator's alias, else a random one kept in its file", async () => {
	const path = join(SCRATCH, 'fresh', 'machine-alias');
	const made = machineAlias(undefined, path);
	assert.match(made, /^host-[0-9a-f]{8}$/);
	assert.equal(readFileSync(path, 'utf8'), `${made}\n`);
	assert.equal(machineAlias(undefined, path), made);
	writeFileSync(path, 'chosen-by-hand\n');
	const refUnsafe = ['team/mini', 'a:b', 'a..b', 'x.lock', '-lead', '.hidden'];
	for (const bad of ['', '  ', 'has space', 'a'.repeat(65), '<!--', 'café', '\uff11', ...refUnsafe])
		assert.equal(machineAlias(bad, path), 'chosen-by-hand', bad);
	writeFileSync(path, 'not plain!\n');
	const replaced = machineAlias(undefined, path);
	assert.match(replaced, /^host-[0-9a-f]{8}$/);
	assert.deepEqual(readdirSync(dirname(path)), ['machine-alias']);
	assert.match(sessionTag('thread-a'), /^s-[0-9a-f]{12}$/);
	assert.notEqual(sessionTag('thread-a'), sessionTag('thread-b'));

	const w = world({ issues: { 8: {}, 9: {} } });
	const env = { T3CODE_THREAD_ID: 'thread-a', FACTORY_MACHINE_ALIAS: 'always-on' };
	const pinned = join(SCRATCH, 'pinned', 'machine-alias');
	assert.equal(await run(['claim', '8'], { ...w.deps, env, aliasFile: pinned }), 0);
	assert.equal(w.writes[0].args.holder.machine, 'always-on');
	assert.equal(
		await run(['claim', '9', '--machine', 'spare'], { ...w.deps, env, aliasFile: pinned }),
		0
	);
	assert.equal(w.writes[1].args.holder.machine, 'spare');
});

test('parseGitHubRepo accepts only github.com URLs and rejects spoofed hosts', () => {
	assert.equal(parseGitHubRepo('https://github.com/lushly-dev/afd.git'), 'lushly-dev/afd');
	assert.equal(parseGitHubRepo('git@github.com:lushly-dev/afd.git'), 'lushly-dev/afd');
	assert.equal(parseGitHubRepo('https://evil.example/github.com/lushly-dev/afd.git'), null);
	assert.equal(parseGitHubRepo('not-a-url'), null);
});

test('resolveGatewayConfig defaults to /session, reads default token file, and fails closed', () => {
	const fakeHome = join(SCRATCH, 'gw-home');
	const tokenPath = join(fakeHome, '.config', 'factory-gateway', 'session.token');
	const missing = resolveGatewayConfig(
		{},
		() => {
			throw Object.assign(new Error('missing'), { code: 'ENOENT' });
		},
		fakeHome
	);
	assert.equal(missing.ok, false);
	assert.equal(missing.result.error.code, 'MISSING_CONFIG');

	const ok = resolveGatewayConfig(
		{ FACTORY_GATEWAY_URL: 'http://127.0.0.1:8787/' },
		(p) => {
			assert.equal(p, tokenPath);
			return 'secret-session-tok\n';
		},
		fakeHome
	);
	assert.equal(ok.ok, true);
	assert.equal(ok.url, 'http://127.0.0.1:8787');
	assert.equal(ok.route, 'session');
	assert.equal(ok.token, 'secret-session-tok');

	for (const bad of ['http://user:pass@127.0.0.1:8787', 'http://127.0.0.1:8787/session']) {
		const res = resolveGatewayConfig(
			{ FACTORY_GATEWAY_URL: bad, FACTORY_GATEWAY_TOKEN: 'tok' },
			undefined,
			fakeHome
		);
		assert.equal(res.ok, false, bad);
		assert.equal(res.result.error.code, 'INVALID_CONFIG', bad);
	}
});

test('resolveGatewayConfig excludes owner from default files, rejects empty defaults and backslash routes', () => {
	const fakeHome = join(SCRATCH, 'gw-home-owner');
	let reads = 0;
	const failIfRead = () => {
		reads += 1;
		return 'owner-disk-token-must-not-be-read\n';
	};
	for (const ownerRoute of ['owner', 'OWNER', 'Owner']) {
		const res = resolveGatewayConfig(
			{ FACTORY_GATEWAY_URL: 'http://127.0.0.1:8787', FACTORY_GATEWAY_ROUTE: ownerRoute },
			failIfRead,
			fakeHome
		);
		assert.equal(res.ok, false, ownerRoute);
		assert.equal(res.result.error.code, 'MISSING_CONFIG', ownerRoute);
		assert.doesNotMatch(res.result.error.message, /owner\.token/i);
	}
	assert.equal(reads, 0, 'owner route must never read an on-disk default file');

	const ownerExplicit = resolveGatewayConfig(
		{
			FACTORY_GATEWAY_URL: 'http://127.0.0.1:8787',
			FACTORY_GATEWAY_ROUTE: 'owner',
			FACTORY_GATEWAY_TOKEN_FILE: '/tmp/ephemeral-owner.token',
		},
		(p) => {
			assert.equal(p, '/tmp/ephemeral-owner.token');
			return 'ephemeral-owner-tok\n';
		},
		fakeHome
	);
	assert.equal(ownerExplicit.ok, true);
	assert.equal(ownerExplicit.route, 'owner');
	assert.equal(ownerExplicit.token, 'ephemeral-owner-tok');

	const emptyDefault = resolveGatewayConfig(
		{ FACTORY_GATEWAY_URL: 'http://127.0.0.1:8787', FACTORY_GATEWAY_ROUTE: 'session' },
		() => '  \n',
		fakeHome
	);
	assert.equal(emptyDefault.ok, false);
	assert.equal(emptyDefault.result.error.code, 'TOKEN_UNREADABLE');

	for (const badRoute of ['..\\owner', 'session\x00', 'session\u00a0x']) {
		const badRes = resolveGatewayConfig(
			{ FACTORY_GATEWAY_URL: 'http://127.0.0.1:8787', FACTORY_GATEWAY_ROUTE: badRoute },
			failIfRead,
			fakeHome
		);
		assert.equal(badRes.ok, false, JSON.stringify(badRoute));
		assert.equal(badRes.result.error.code, 'INVALID_CONFIG', JSON.stringify(badRoute));
	}
	assert.equal(reads, 0);
});

test('resolveGatewayConfig rejects non-regular default files and dangling symlinks', () => {
	// Real filesystem default reader rejects directories, dangling symlinks, and FIFOs without blocking.
	const fsHome = join(SCRATCH, 'gw-home-fs');
	const cfgDir = join(fsHome, '.config', 'factory-gateway');
	mkdirSync(join(cfgDir, 'dirroute.token'), { recursive: true });
	const dirRes = resolveGatewayConfig(
		{ FACTORY_GATEWAY_URL: 'http://127.0.0.1:8787', FACTORY_GATEWAY_ROUTE: 'dirroute' },
		undefined,
		fsHome
	);
	assert.equal(dirRes.ok, false);
	assert.equal(dirRes.result.error.code, 'TOKEN_UNREADABLE');

	if (process.platform !== 'win32') {
		symlinkSync(join(SCRATCH, 'does-not-exist.token'), join(cfgDir, 'dangling.token'));
		const danglingRes = resolveGatewayConfig(
			{ FACTORY_GATEWAY_URL: 'http://127.0.0.1:8787', FACTORY_GATEWAY_ROUTE: 'dangling' },
			undefined,
			fsHome
		);
		assert.equal(danglingRes.ok, false);
		assert.equal(danglingRes.result.error.code, 'TOKEN_UNREADABLE');

		const fifoPath = join(cfgDir, 'fiforoute.token');
		execFileSync('mkfifo', [fifoPath]);
		const fifoRes = resolveGatewayConfig(
			{ FACTORY_GATEWAY_URL: 'http://127.0.0.1:8787', FACTORY_GATEWAY_ROUTE: 'fiforoute' },
			undefined,
			fsHome
		);
		assert.equal(fifoRes.ok, false);
		assert.equal(fifoRes.result.error.code, 'TOKEN_UNREADABLE');
	}
});

test('callGateway posts to /session/call, refuses redirects, and never leaks tokens', async () => {
	// Opus I9: redirects must be refused (redirect: 'error'), never followed to another endpoint.
	const received = [];
	let stealHits = 0;
	const server = createServer((req, res) => {
		if (req.url === '/redirect/call') {
			res.writeHead(307, { Location: '/steal' });
			res.end();
			return;
		}
		if (req.url === '/steal') {
			stealHits += 1;
			res.writeHead(200, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify({ success: true, data: { spoofed: true } }));
			return;
		}
		let raw = '';
		req.on('data', (chunk) => {
			raw += chunk;
		});
		req.on('end', () => {
			received.push({
				method: req.method,
				url: req.url,
				auth: req.headers.authorization,
				body: JSON.parse(raw),
			});
			res.writeHead(200, { 'Content-Type': 'application/json' });
			res.end(
				JSON.stringify({
					success: true,
					data: {
						claims: [
							{
								number: 77,
								holder: { branch: 't3/a', machine: 'host-0a1b2c3d' },
								leaseUntil: '2026-11-20T12:00:00Z',
								renewed: false,
							},
						],
					},
				})
			);
		});
	});
	await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
	const { port } = server.address();
	try {
		const res = await callGateway(
			'issue-claim',
			{
				repo: 'lushly-dev/afd',
				numbers: [77],
				holder: { branch: 't3/a', machine: 'host-0a1b2c3d' },
			},
			{
				env: {
					FACTORY_GATEWAY_URL: `http://127.0.0.1:${port}`,
					FACTORY_GATEWAY_TOKEN: 'tok-live-secret',
				},
			}
		);
		assert.equal(res.success, true);
		assert.equal(received.length, 1);
		assert.equal(received[0].method, 'POST');
		assert.equal(received[0].url, '/session/call');
		assert.equal(received[0].auth, 'Bearer tok-live-secret');
		assert.equal(received[0].body.command, 'issue-claim');
		assert.deepEqual(received[0].body.arguments.numbers, [77]);

		const redirected = await callGateway(
			'issue-claim',
			{
				repo: 'lushly-dev/afd',
				numbers: [77],
				holder: { branch: 't3/a', machine: 'host-0a1b2c3d' },
			},
			{
				env: {
					FACTORY_GATEWAY_URL: `http://127.0.0.1:${port}`,
					FACTORY_GATEWAY_ROUTE: 'redirect',
					FACTORY_GATEWAY_TOKEN: 'tok-no-redirect',
				},
			}
		);
		assert.equal(redirected.success, false);
		assert.equal(redirected.error.code, 'GATEWAY_UNAVAILABLE');
		assert.equal(stealHits, 0, 'redirect target must never be contacted');
		assert.doesNotMatch(JSON.stringify(redirected), /tok-no-redirect/);
	} finally {
		server.close();
	}

	const down = await callGateway(
		'issue-claim',
		{ repo: 'lushly-dev/afd', numbers: [77], holder: { branch: 't3/a', machine: 'host-0a1b2c3d' } },
		{
			env: { FACTORY_GATEWAY_URL: 'http://127.0.0.1:1', FACTORY_GATEWAY_TOKEN: 'tok-never-leak' },
			fetchImpl: async () => {
				throw new Error('ECONNREFUSED');
			},
		}
	);
	assert.equal(down.success, false);
	assert.equal(down.error.code, 'GATEWAY_UNAVAILABLE');
	assert.doesNotMatch(JSON.stringify(down), /tok-never-leak/);
});

test("a session's hashed claim on another branch is still its own in offline check", async () => {
	const mine = claimBody(
		{ branch: 'fix/x', machine: 'host-1', session: sessionTag('thread-a') },
		iso(NOW + HOUR)
	);
	const w = world({
		useGateway: false,
		issues: { 42: { labels: [IN_PROGRESS], comments: [mine] } },
	});
	assert.equal(await run(['check', '42'], w.deps), 0);
	assert.match(w.lines.at(-1), /#42: yours/);
	const other = world({
		useGateway: false,
		issues: { 43: { labels: [IN_PROGRESS], comments: [mine] } },
	});
	const env = { T3CODE_THREAD_ID: 'thread-b' };
	assert.equal(await run(['check', '43'], { ...other.deps, env }), EXIT_HELD);
});

test("a factory cell's live claim holds the issue, and claim writes nothing", async () => {
	const w = world({
		issues: {
			8: { labels: [IN_PROGRESS], comments: [factoryClaim('fleet/8-x', iso(NOW + HOUR))] },
		},
	});
	assert.equal(await run(['check', '8'], w.deps), EXIT_HELD);
	assert.match(w.lines[0], /held by branch fleet\/8-x on random/);
	assert.equal(await run(['claim', '8'], w.deps), EXIT_HELD);
	assert.deepEqual(w.writes, []);
});

test('an expired claim is stale unless its branch has an open PR', async () => {
	const issues = {
		9: { labels: [IN_PROGRESS], comments: [factoryClaim('fleet/9', iso(NOW - HOUR))] },
	};
	assert.equal(await run(['check', '9'], world({ issues }).deps), 0);
	const withPr = world({
		issues,
		prs: [{ number: 50, headRefName: 'fleet/9', closingIssuesReferences: [] }],
	});
	assert.equal(await run(['check', '9'], withPr.deps), EXIT_HELD);
	assert.match(withPr.lines[0], /open PR #50/);
});

test('an open PR that would close the issue holds it; one that only refers to it does not', async () => {
	const prs = [{ number: 51, headRefName: 'other', closingIssuesReferences: [{ number: 10 }] }];
	assert.equal(await run(['check', '10'], world({ issues: { 10: {} }, prs }).deps), EXIT_HELD);
	const refers = [{ number: 52, headRefName: 'other', closingIssuesReferences: [{ number: 100 }] }];
	assert.equal(await run(['check', '10'], world({ issues: { 10: {} }, prs: refers }).deps), 0);
});

test('release refuses to strip status:in-progress from an issue held by another open PR', async () => {
	const lapsed = gatewayClaimComment({ branch: 't3/a', machine: 'host-0a1b2c3d' }, iso(NOW - HOUR));
	const w = world({
		issues: { 40: { labels: [IN_PROGRESS, 'execution:bounded'], comments: [lapsed] } },
		prs: [{ number: 77, headRefName: 'fix/other', closingIssuesReferences: [{ number: 40 }] }],
	});
	assert.equal(await run(['release', '40'], w.deps), EXIT_HELD);
	assert.match(w.lines.at(-1), /held by open PR #77\. Not released/);
	assert.deepEqual(w.writes, []);
	assert.ok(w.labels(40).includes(IN_PROGRESS), 'the label stays with the PR');
});

test('previous machine aliases are remembered once when FACTORY_MACHINE_ALIAS changes', () => {
	const pinned = join(SCRATCH, 'pinned-history', 'machine-alias');
	const before = machineAlias(undefined, pinned);
	assert.equal(machineAlias(' always-on ', pinned), 'always-on');
	assert.equal(readFileSync(pinned, 'utf8'), 'always-on\n');
	assert.equal(machineAlias(undefined, pinned), 'always-on');
	assert.notEqual(before, 'always-on');
	assert.equal(machineAlias('always-on', pinned), 'always-on');
	assert.equal(readFileSync(`${pinned}.previous`, 'utf8'), `${before}\n`);
	writeFileSync(`${pinned}.previous`, before);
	assert.equal(machineAlias('renamed', pinned), 'renamed');
	assert.equal(machineAlias('always-on', pinned), 'always-on');
	assert.equal(readFileSync(`${pinned}.previous`, 'utf8'), `${before}\nalways-on\nrenamed\n`);
	assert.deepEqual(readdirSync(dirname(pinned)).sort(), [
		'machine-alias',
		'machine-alias.previous',
	]);
	const blocker = join(SCRATCH, 'blocker');
	writeFileSync(blocker, '');
	assert.throws(
		() => machineAlias(undefined, join(blocker, 'factory', 'machine-alias')),
		/FACTORY_MACHINE_ALIAS/
	);
});

test('marker fields that are not plain values are ignored', () => {
	const body = claimBody({ branch: 'ok', machine: 'm', session: 's' }, iso(NOW + HOUR)).replace(
		'"ok"',
		'"bad branch`"'
	);
	assert.equal(standingClaims([{ body, createdAt: iso(NOW) }]).length, 0);
});

test('usage errors and gateway limits (--hours > 168, > 20 issues) exit 1', async () => {
	const w = world();
	assert.equal(await run(['claim'], w.deps), 1);
	assert.equal(await run(['nope', '1'], w.deps), 1);
	assert.equal(await run(['claim', '1', '--hours', '0'], w.deps), 1);
	assert.equal(await run(['claim', '1', '--hours', '169'], w.deps), 1);
	const twentyOne = Array.from({ length: 21 }, (_, idx) => String(idx + 1));
	assert.equal(await run(['claim', ...twentyOne], w.deps), 1);
	assert.match(w.lines.at(-1), /at most 20 issues/);
});

test('#6788: a capped PR list cannot establish that an issue is free', async () => {
	const w = world({
		useGateway: false,
		issues: { 1: {} },
		prs: Array.from({ length: 300 }, (_, i) => ({
			number: i + 2,
			headRefName: 'other',
			closingIssuesReferences: [],
		})),
	});
	assert.equal(await run(['check', '1'], w.deps), 1);
	assert.match(w.lines.join('\n'), /300/);
});

test('#6788: stale refuses an incomplete in-progress list', async () => {
	const issues = Object.fromEntries(
		Array.from({ length: 300 }, (_, i) => [i + 1, { labels: [IN_PROGRESS] }])
	);
	const w = world({ useGateway: false, issues });
	assert.equal(await run(['stale'], w.deps), 1);
	assert.match(w.lines.join('\n'), /300/);
});
