/**
 * Post-deploy smoke checks: `pnpm -F @lushly-dev/violet-api smoke [--allow-production] [--keep] [--json]`
 *
 * Reads VIOLET_SMOKE_BASE_URL, VIOLET_SMOKE_API_KEY, and VIOLET_SMOKE_LIMITED_KEY.
 * Key values are never printed. See endpoints/violet-service/README.md for provisioning and cleanup.
 */

import { type SmokeReport, runSmokeChecks } from '../src/smoke.js';

const args = new Set(process.argv.slice(2));
const json = args.has('--json');
const baseUrl = process.env.VIOLET_SMOKE_BASE_URL;

if (!baseUrl) {
	console.error('Set VIOLET_SMOKE_BASE_URL to the deployment origin, for example https://<host>.');
	process.exit(1);
}

// runSmokeChecks records request failures as checks and does not throw; the
// fallback keeps a bug from ending the run with a stack trace instead of a report.
const report: SmokeReport = await runSmokeChecks({
	baseUrl,
	apiKey: process.env.VIOLET_SMOKE_API_KEY ?? '',
	limitedKey: process.env.VIOLET_SMOKE_LIMITED_KEY ?? '',
	allowProduction: args.has('--allow-production'),
	keepData: args.has('--keep'),
	log: json ? undefined : (line) => console.log(line),
}).catch((error: unknown) => ({
	ok: false,
	nodeId: 'unknown',
	checks: [
		{
			name: 'smoke run',
			ok: false,
			detail: `unexpected error: ${error instanceof Error ? error.message : String(error)}`,
		},
	],
}));

if (json) {
	console.log(JSON.stringify(report, null, 2));
} else {
	console.log(
		`${report.ok ? 'Smoke checks passed' : 'Smoke checks FAILED'} against ${baseUrl} (environment=${report.environment ?? 'unknown'}, node=${report.nodeId})`,
	);
}

process.exitCode = report.ok ? 0 : 1;
