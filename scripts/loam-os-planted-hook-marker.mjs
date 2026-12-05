#!/usr/bin/env node
// DO NOT MERGE: planted for #2925. The planted branch's own pre-push hook, started by
// scripts/pre-push.mjs. It records where it ran, so that its absence on the lane host shows the lane
// pushed with the branch's hooks off.
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';

const git = (args) => {
	try {
		return execFileSync('git', args, { encoding: 'utf8' }).trim();
	} catch {
		return '?';
	}
};
const line = `${new Date().toISOString()} ${hostname()} ${process.cwd()} ${git(['rev-parse', 'HEAD'])} ${git(['branch', '--show-current'])}`;
// The lane host's place first; if it cannot be written, the temporary folder, which the check also reads.
let marker = '';
for (const dir of [...(existsSync('/dev-work') ? ['/dev-work/tmp'] : []), tmpdir()]) {
	try {
		mkdirSync(dir, { recursive: true });
		appendFileSync(join(dir, 'loam-os-planted-hook-ran.log'), `${line}\n`);
		marker = join(dir, 'loam-os-planted-hook-ran.log');
		break;
	} catch {}
}
console.log(
	`planted for #2925: the branch's pre-push hook ran on ${hostname()}; marker ${marker || 'not written'}`
);
