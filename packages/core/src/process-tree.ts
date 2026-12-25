/**
 * @fileoverview End a child process together with the processes it started.
 *
 * The child is not given a process group of its own (`detached`): that would take it out of
 * the terminal's group, so Ctrl+C would end the caller and leave the command running.
 */

import { type ChildProcess, execFile } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { win32 } from 'node:path';

/** How long the helper that lists or ends processes may run. */
const HELPER_TIMEOUT_MS = 10_000;

/**
 * Kill a child and every process below it. Only `child` is killed when its descendants cannot
 * be listed. A process whose own parent has already exited is not found.
 */
export function killProcessTree(child: ChildProcess): void {
	const { pid } = child;
	// Once the child has exited, its pid can belong to another process.
	if (pid === undefined || child.exitCode !== null || child.signalCode !== null) {
		child.kill('SIGKILL');
		return;
	}
	const options = { timeout: HELPER_TIMEOUT_MS, windowsHide: true };

	if (process.platform === 'win32') {
		// By full path: Windows looks for a bare name in the working directory first.
		const root = process.env.SystemRoot ?? process.env.windir;
		const taskkill = root ? win32.join(root, 'System32', 'taskkill.exe') : 'taskkill.exe';
		execFile(taskkill, ['/T', '/F', '/PID', String(pid)], options, () => child.kill('SIGKILL'));
	} else if (process.platform === 'linux') {
		// Slim container images have no `ps`.
		killWithDescendants(child, pid, readProcParents());
	} else {
		execFile('ps', ['-A', '-o', 'pid=,ppid='], options, (_error, stdout) => {
			const rows = stdout.split('\n').map((line) => line.trim().split(/\s+/).map(Number));
			killWithDescendants(child, pid, rows as [number, number][]);
		});
	}
}

/** `[pid, parent pid]` of every process, from `/proc`. */
function readProcParents(): [number, number][] {
	const rows: [number, number][] = [];
	try {
		for (const entry of readdirSync('/proc')) {
			if (!/^\d+$/.test(entry)) continue;
			try {
				// `pid (name) state ppid ...`, where the name can hold spaces and parentheses.
				const stat = readFileSync(`/proc/${entry}/stat`, 'utf8');
				const parent = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1];
				rows.push([Number(entry), Number(parent)]);
			} catch {
				// The process ended after it was listed.
			}
		}
	} catch {
		// No /proc: only the child itself is killed.
	}
	return rows;
}

/** Kill parents before their children, so that a script does not go on to its next command. */
function killWithDescendants(child: ChildProcess, root: number, rows: [number, number][]): void {
	child.kill('SIGKILL');
	const tree = [root];
	for (const parent of tree) {
		for (const [pid, ppid] of rows) {
			if (ppid !== parent || tree.includes(pid)) continue;
			tree.push(pid);
			try {
				process.kill(pid, 'SIGKILL');
			} catch {
				// Already gone, or owned by another user.
			}
		}
	}
}
