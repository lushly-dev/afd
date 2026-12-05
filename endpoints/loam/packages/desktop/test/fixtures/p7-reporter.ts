/**
 * Phase 7 spike 0a (throwaway, never merged): the stdio fixture `test/macos/p7-spike.test.ts` mounts. Like
 * `barrier-reporter.ts`, but each `report` message is appended to `process.argv[2]` as one JSON line, since the probe
 * shell delivers one result at a time.
 */
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const reportPath = process.argv[2];
if (!reportPath) {
	process.stderr.write('p7-reporter: missing report output path\n');
	process.exit(1);
}

const input = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
input.on('line', (raw) => {
	if (!raw.trim()) return;
	let message: { id?: unknown; method?: unknown; params?: unknown };
	try {
		message = JSON.parse(raw) as { id?: unknown; method?: unknown; params?: unknown };
	} catch {
		return;
	}
	if (message.method === 'report')
		appendFileSync(reportPath, `${JSON.stringify(message.params ?? null)}\n`);
	if (message.id !== undefined) {
		process.stdout.write(
			`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { ok: true } })}\n`
		);
	}
});
