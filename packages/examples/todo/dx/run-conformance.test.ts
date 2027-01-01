import { doesNotMatch, equal, match } from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

// Run the real CLI in its own process. For selected probes, tell the runner the
// socket closed but keep listening until process exit, so the bind must fail.
function mounted(hold: number[], env: Record<string, string> = {}) {
	const script = `
		import { Server } from 'node:net';
		const close = Server.prototype.close;
		let probe = 0;
		Server.prototype.close = function (done) {
			console.error('probe', ++probe);
			if (!${JSON.stringify(hold)}.includes(probe)) return close.call(this, done);
			this.on('connection', socket => socket.destroy());
			done();
			return this;
		};
		await import('./dx/run-conformance.ts');
	`;
	return spawnSync(
		process.execPath,
		[
			'--import',
			'tsx',
			'--input-type=module',
			'--eval',
			script,
			'--',
			'--backend',
			'umbel-mounted',
		],
		{ cwd: new URL('../', import.meta.url), encoding: 'utf8', env: { ...process.env, ...env } }
	);
}

test('the mounted backend and Umbel each recover from losing their first port', () => {
	const result = mounted([1, 3]);
	equal(result.status, 0, result.stderr);
	match(result.stderr, /Could not listen on/);
	match(result.stderr, /Binding 127\.0\.0\.1/);
});

test('a persistent bind conflict stops after three retries', () => {
	const result = mounted([1, 2, 3, 4]);
	equal(result.status, 1, result.stderr);
	equal(result.stderr.match(/Could not listen on/g)?.length, 4, result.stderr);
});

test('a configuration error fails immediately with its diagnostic', () => {
	const result = mounted([], { MAX_BODY_BYTES: 'invalid' });
	equal(result.status, 1, result.stderr);
	match(result.stderr, /MAX_BODY_BYTES/);
	doesNotMatch(result.stderr, /probe 2/);
});
