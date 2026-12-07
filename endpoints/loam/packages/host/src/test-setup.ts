/**
 * @fileoverview This package's Vitest setup: each worker draws new development ports from its own band of
 * `DEV_PORT_MIN..DEV_PORT_MAX`. A test that bootstraps and then runs `dev`, or restarts it, binds a port that was
 * recorded and freed; with every worker drawing from the whole range, another worker's draw could take it between,
 * and `dev` refused it as `HOST_PORT_TAKEN` (#4491). A worker runs one file at a time, so its band is its own. The
 * configuration caps the workers at `DEV_PORT_BANDS`, so no two share a band.
 */

import { randomInt } from 'node:crypto';
import { DEV_PORT_MAX, DEV_PORT_MIN } from './dev-files.js';
import { setDevPortPick } from './testing-only.js';

/** As many bands as `vitest.config.ts` allows workers. */
export const DEV_PORT_BANDS = 32;

/** Worker `worker`'s band (1-based, as `VITEST_POOL_ID` counts), `low` to `high` exclusive. */
export function devPortBand(worker: number): { low: number; high: number } {
	if (!Number.isInteger(worker) || worker < 1 || worker > DEV_PORT_BANDS)
		throw new Error(`Vitest worker ${worker} has no port band: at most ${DEV_PORT_BANDS} run.`);
	const width = Math.floor((DEV_PORT_MAX - DEV_PORT_MIN + 1) / DEV_PORT_BANDS);
	const low = DEV_PORT_MIN + (worker - 1) * width;
	return { low, high: low + width };
}

/** This worker's band. */
export const WORKER_PORT_BAND = devPortBand(
	Number.parseInt(process.env.VITEST_POOL_ID ?? '1', 10) || 1
);

/** The port `step` places after `port` in this worker's band, wrapping inside it. */
export function bandPortAfter(port: number, step: number): number {
	const { low, high } = WORKER_PORT_BAND;
	return low + ((port - low + step) % (high - low));
}

setDevPortPick(() => randomInt(WORKER_PORT_BAND.low, WORKER_PORT_BAND.high));
