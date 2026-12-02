/**
 * Post-deploy smoke checks for a hosted Violet API.
 *
 * Exercises health, authenticated read/write/token/export/analyze routes, and
 * the 401/403/429 guards against a deployed URL, then checks health again,
 * because key seeds the database rejects only show once a request has seeded.
 * Writes go to one new root node named `violet-smoke-<runId>`, which is
 * soft-deleted at the end. A request that throws (network error, timeout) is
 * recorded as a failed check and ends the run, but cleanup is still attempted
 * and a failed cleanup names the node to remove; the run never throws.
 * Run it through `pnpm -F @lushly-dev/violet-api smoke`; see endpoints/violet-service/README.md for key provisioning.
 */

import { DEV_API_KEY } from './api-keys.js';

const SMOKE_NODE_PREFIX = 'violet-smoke-';

/** Where operators find the SQL that removes leftover smoke nodes. */
const CLEANUP_HINT =
	'see endpoints/violet-service/README.md "Smoke checks cleanup" for the cleanup command';

/** A request threw; the failed check is already recorded and the run should stop. */
class RequestFailed extends Error {}

function stripTrailingSlashes(value: string): string {
	let end = value.length;
	while (end > 0 && value.charCodeAt(end - 1) === 47) {
		end--;
	}
	return value.slice(0, end);
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export interface SmokeOptions {
	/** Deployment origin, for example https://violet-preview.example.app */
	baseUrl: string;
	/** Non-dev key with nodes:read/write, tokens:read/write, export:read, and analyze:read. */
	apiKey: string;
	/** Non-dev key with only nodes:read and a rateLimit of at most maxRateLimitRequests. */
	limitedKey: string;
	/** Required before writing smoke data to a deployment that reports production. */
	allowProduction?: boolean;
	/** Skip the cleanup delete, for debugging. */
	keepData?: boolean;
	/** Unique suffix for the smoke node; defaults to a timestamp plus random text. */
	runId?: string;
	/** Upper bound on requests spent reaching 429 with the limited key. */
	maxRateLimitRequests?: number;
	/** Storage the deployment must report. Hosted deployments use neon. */
	expectStorage?: 'neon' | 'memory';
	fetch?: (input: string, init?: RequestInit) => Promise<Response>;
	log?: (line: string) => void;
}

export interface SmokeCheck {
	name: string;
	ok: boolean;
	status?: number;
	detail?: string;
}

export interface SmokeReport {
	ok: boolean;
	nodeId: string;
	environment?: string;
	checks: SmokeCheck[];
}

interface HealthBody {
	data?: {
		status?: string;
		environment?: string;
		storage?: string;
		issues?: { severity: string; variable: string; message: string }[];
	};
}

function defaultRunId(): string {
	return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

async function readJson(res: Response): Promise<unknown> {
	try {
		return await res.json();
	} catch {
		return undefined;
	}
}

export async function runSmokeChecks(options: SmokeOptions): Promise<SmokeReport> {
	const run = new SmokeRun(options);
	try {
		await runChecks(run);
	} catch (error) {
		if (!(error instanceof RequestFailed)) {
			run.recordUnexpected(error);
		}
	}
	return run.report();
}

async function runChecks(run: SmokeRun): Promise<void> {
	if (!run.checkKeys() || !(await run.checkTarget())) {
		return;
	}

	await run.checkAuthGuards();

	// undefined: the create request threw, so the node may exist and cleanup still runs.
	let created: boolean | undefined;
	try {
		created = await run.createSmokeNode();
		if (!created) {
			return;
		}
		await run.checkSmokeNodeRoutes();
		await run.checkScopeGuard();
		await run.checkRateLimit();
	} finally {
		if (created !== false) {
			await run.cleanup(created === undefined);
		}
	}

	await run.recheckHealth();
}

class SmokeRun {
	readonly nodeId: string;
	private readonly options: SmokeOptions;
	private readonly baseUrl: string;
	private readonly checks: SmokeCheck[] = [];
	private environment: string | undefined;

	constructor(options: SmokeOptions) {
		this.options = options;
		this.baseUrl = stripTrailingSlashes(options.baseUrl);
		this.nodeId = `${SMOKE_NODE_PREFIX}${options.runId ?? defaultRunId()}`;
	}

	/** A bug or unexpected throw outside a request: report it instead of a stack trace. */
	recordUnexpected(error: unknown): void {
		this.record({
			name: 'smoke run',
			ok: false,
			detail: `unexpected error: ${errorMessage(error)}`,
		});
	}

	report(): SmokeReport {
		return {
			ok: this.checks.every((check) => check.ok),
			nodeId: this.nodeId,
			environment: this.environment,
			checks: this.checks,
		};
	}

	/** Refuse to run without two distinct non-dev keys. */
	checkKeys(): boolean {
		for (const [label, key] of [
			['VIOLET_SMOKE_API_KEY', this.options.apiKey],
			['VIOLET_SMOKE_LIMITED_KEY', this.options.limitedKey],
		] as const) {
			if (!key || key === DEV_API_KEY) {
				return this.record({
					name: 'smoke keys',
					ok: false,
					detail: `${label} must be set to a non-dev key provisioned for smoke checks`,
				});
			}
		}
		return true;
	}

	/** Health must be clean, the target hosted, and production writes opted into. */
	async checkTarget(): Promise<boolean> {
		const health = await this.checkHealth('health');
		if (!health) {
			return false;
		}

		const expectStorage = this.options.expectStorage ?? 'neon';
		if (this.environment === 'development' || health?.storage !== expectStorage) {
			return this.record({
				name: 'hosted target',
				ok: false,
				detail: `expected a hosted deployment with ${expectStorage} storage, got environment=${this.environment}, storage=${health?.storage}`,
			});
		}

		if (this.environment === 'production' && !this.options.allowProduction) {
			return this.record({
				name: 'production guard',
				ok: false,
				detail:
					'target reports production; pass --allow-production to write the isolated smoke node there',
			});
		}

		return true;
	}

	/**
	 * Health after authenticated requests. The deployment seeds
	 * VIOLET_API_KEYS_JSON on its first authenticated request, so an entry the
	 * database rejects (for example a token another key id already uses) shows
	 * up here. On a multi-instance deployment it reaches whichever instance answers.
	 */
	async recheckHealth(): Promise<void> {
		await this.checkHealth('health after seeding');
	}

	/** GET /health; returns its data when it reports healthy, otherwise records why not. */
	private async checkHealth(name: string): Promise<HealthBody['data'] | undefined> {
		let res: Response;
		try {
			res = await this.request('/health');
		} catch (error) {
			this.record({ name, ok: false, detail: `request failed: ${errorMessage(error)}` });
			return undefined;
		}
		const health = ((await readJson(res)) as HealthBody | undefined)?.data;
		this.environment = health?.environment;
		const issues = (health?.issues ?? []).map((issue) => issue.message).join(' ');

		const healthy = this.record({
			name,
			ok: res.status === 200 && health?.status === 'healthy',
			status: res.status,
			detail:
				health?.status === 'healthy'
					? `environment=${this.environment}, storage=${health.storage}`
					: `status=${health?.status ?? 'unknown'}${issues ? `: ${issues}` : ''}`,
		});
		return healthy ? health : undefined;
	}

	async checkAuthGuards(): Promise<void> {
		await this.expectStatus('missing key is rejected', 401, this.request('/nodes'));
		await this.expectStatus(
			'invalid key is rejected',
			401,
			this.request('/nodes', `violet-smoke-invalid-${Date.now()}`),
		);
	}

	createSmokeNode(): Promise<boolean> {
		return this.expectStatus(
			'write: create smoke node',
			201,
			this.request('/nodes', this.options.apiKey, {
				method: 'POST',
				body: JSON.stringify({ name: this.nodeId, type: 'root', tags: ['violet-smoke'] }),
			}),
		);
	}

	/** Token write, reads, export, and analyze, all on the smoke node. */
	async checkSmokeNodeRoutes(): Promise<void> {
		const key = this.options.apiKey;
		const node = this.nodeId;

		await this.expectStatus(
			'write: add token',
			201,
			this.request(`/nodes/${node}/tokens`, key, {
				method: 'POST',
				body: JSON.stringify({
					token: SMOKE_TOKEN.id,
					value: SMOKE_TOKEN.value,
					reason: 'violet post-deploy smoke check',
				}),
			}),
		);
		await this.expectStatus('read: get node', 200, this.request(`/nodes/${node}`, key));
		await this.expectStatus(
			'read: resolve tokens',
			200,
			this.request(`/nodes/${node}/tokens`, key),
			hasSmokeToken,
		);
		await this.expectStatus('export: json', 200, this.request(`/export/${node}/json`, key));
		await this.expectStatus(
			'analyze: compliance',
			200,
			this.request(`/analyze/${node}/compliance`, key),
		);
	}

	/** A read on a route the limited key has no scope for, so a misconfigured key writes nothing. */
	async checkScopeGuard(): Promise<void> {
		await this.expectStatus(
			'missing scope is rejected',
			403,
			this.request(`/export/${this.nodeId}/json`, this.options.limitedKey),
		);
	}

	/** Spend the limited key's budget on a cheap single-node read until it returns 429. */
	async checkRateLimit(): Promise<void> {
		const max = this.options.maxRateLimitRequests ?? 50;
		const name = 'rate limit is enforced';

		for (let attempt = 1; attempt <= max + 1; attempt++) {
			const res = await this.send(
				name,
				this.request(`/nodes/${this.nodeId}`, this.options.limitedKey),
			);
			await readJson(res);

			if (res.status === 429) {
				const retryAfter = res.headers.get('Retry-After');
				this.record({
					name,
					ok: Boolean(retryAfter),
					status: 429,
					detail: retryAfter ? `after ${attempt} requests` : 'missing Retry-After on the 429',
				});
				return;
			}

			const problem = rateLimitProblem(res, attempt, max);
			if (problem) {
				this.record({ name, ok: false, status: res.status, detail: problem });
				return;
			}
		}

		this.record({ name, ok: false, detail: `no 429 after ${max + 1} requests` });
	}

	/**
	 * Soft-delete the smoke node. Never throws: a failure is recorded with the
	 * node id to remove by hand. When `mayNotExist` (the create request threw),
	 * a 404 means the node was never created.
	 */
	async cleanup(mayNotExist = false): Promise<void> {
		const name = 'cleanup: soft-delete smoke node';
		if (this.options.keepData) {
			this.record({ name: 'cleanup', ok: true, detail: `kept ${this.nodeId} (--keep)` });
			return;
		}

		const reason = encodeURIComponent('violet smoke cleanup');
		let res: Response;
		try {
			res = await this.request(
				`/nodes/${this.nodeId}?force=true&reason=${reason}`,
				this.options.apiKey,
				{ method: 'DELETE' },
			);
		} catch (error) {
			this.record({
				name,
				ok: false,
				detail: `request failed: ${errorMessage(error)}; remove ${this.nodeId} by hand (${CLEANUP_HINT})`,
			});
			return;
		}

		await readJson(res);
		if (res.status === 200 || (mayNotExist && res.status === 404)) {
			this.record({
				name,
				ok: true,
				status: res.status,
				detail: res.status === 404 ? `${this.nodeId} was never created` : undefined,
			});
			return;
		}
		this.record({
			name,
			ok: false,
			status: res.status,
			detail: `expected 200; remove ${this.nodeId} by hand (${CLEANUP_HINT})`,
		});
	}

	private record(check: SmokeCheck): boolean {
		this.checks.push(check);
		const status = check.status === undefined ? '' : ` (${check.status})`;
		const detail = check.detail ? ` - ${check.detail}` : '';
		this.options.log?.(`${check.ok ? 'PASS' : 'FAIL'} ${check.name}${status}${detail}`);
		return check.ok;
	}

	private async request(path: string, key?: string, init: RequestInit = {}): Promise<Response> {
		const doFetch = this.options.fetch ?? ((input, requestInit) => fetch(input, requestInit));
		return doFetch(`${this.baseUrl}/api/v1${path}`, {
			...init,
			headers: {
				...(init.body ? { 'Content-Type': 'application/json' } : {}),
				...(key ? { 'X-API-Key': key } : {}),
				...init.headers,
			},
		});
	}

	/** Await a request; if it throws, record `name` as failed and stop the run. */
	private async send(name: string, pending: Promise<Response>): Promise<Response> {
		try {
			return await pending;
		} catch (error) {
			this.record({ name, ok: false, detail: `request failed: ${errorMessage(error)}` });
			throw new RequestFailed(name);
		}
	}

	private async expectStatus(
		name: string,
		expected: number,
		pending: Promise<Response>,
		verify?: (body: unknown) => string | undefined,
	): Promise<boolean> {
		const res = await this.send(name, pending);
		const body = await readJson(res);
		const problem = res.status !== expected ? `expected ${expected}` : verify?.(body);
		return this.record({ name, ok: !problem, status: res.status, detail: problem });
	}
}

const SMOKE_TOKEN = { id: 'color.smoke', value: '#7a3cff' };

function hasSmokeToken(body: unknown): string | undefined {
	const tokens = (body as { data?: { tokens?: { id: string; value: unknown }[] } })?.data?.tokens;
	const found = tokens?.some(
		(token) => token.id === SMOKE_TOKEN.id && token.value === SMOKE_TOKEN.value,
	);
	return found ? undefined : `${SMOKE_TOKEN.id} was not returned`;
}

function rateLimitProblem(res: Response, attempt: number, max: number): string | undefined {
	if (res.status !== 200) {
		return 'unexpected status while spending the limited key budget';
	}
	const limit = Number(res.headers.get('X-RateLimit-Limit'));
	if (attempt === 1 && limit > max) {
		return `limited key allows ${limit} requests per minute; provision it with rateLimit <= ${max}`;
	}
	return undefined;
}
