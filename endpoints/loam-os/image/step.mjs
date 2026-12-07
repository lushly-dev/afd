// The Loam OS step wrapper (#3262, #4464): keeps each step's exit code and output in the machine,
// where the code under validation cannot write them, so a host that restarted while a run was in
// flight can settle the run from what its steps did, or follow a step that still runs.
//
//   node step.mjs <run> <label> <user> <timeout-ms> <workdir> [<NAME>=<value>...] -- <program> [<argument>...]
//   node step.mjs --alive <run> <label>
//   node step.mjs --wait <run> <label>
//
// The host starts it through the runtime's own `exec` as root (`--user 0:0`), in `/`. The step's
// own environment and working directory come as arguments, never through the `exec`, whose
// environment and directory are this root process's: a caller's `NODE_OPTIONS`, or a file the
// branch put in its checkout, would otherwise reach root's Node.
//
// It runs the step's argument list as `<user>` (a name or uid, with an optional `:group` or `:gid`,
// as the container's own user is written), with no supplementary groups. A fixed `/bin/sh` line,
// run as that user, changes into `<workdir>` and replaces itself with the program, so no step text
// is ever shell text. When the step exits with a code at least 10 s before `<timeout-ms>`, it
// appends `<label>\t<code>\n` to `/var/lib/loam-os/exits/<run>`. That directory is root's with
// mode 0700, so the step, which runs as a user that is not root under `no-new-privileges`, can
// neither write a code for itself or a later step nor stop or trace this process. It refuses a
// user that is root, which could. A step that ends later keeps no code: the host would have timed
// it out, and a host that restarted must not settle it as passed. A step killed by a signal has no
// code and none is kept; this process then ends by the same signal, as the step did.
//
// The step's standard output and error come to this process on one pipe, and each chunk is
// written first to `/var/lib/loam-os/steps/<run>/<label>.log` (the label URL-encoded), in another
// directory only root can use, then to this process's own output, the host's `exec`. A host that
// is gone stops reading that output: a write to it that fails, or none that finishes for 30 s,
// ends the copy to it, and the file still gets everything.
//
// `--alive` says whether a step's wrapper still runs: a process of this one's user (root) running
// this file with that run and label, found in `/proc`, which the step's user cannot start. It
// exits 0 and prints one line of JSON (how long the step has run, its timeout, and the proxy
// address it was given) when one runs, or `null` when none does, so any other exit, the
// runtime's own included, is a failure to ask. `--wait` copies a step's file from its first byte to
// its own output, following it while that wrapper runs, and exits 0 once it has ended and the
// rest is copied, or 3 when there is neither a wrapper nor a file. Neither says how the step
// ended: its code is only ever read from its run's file of codes.
//
// The wrapper exits with the step's code, so the host sees the step as it would without it. Its
// own refusals (a malformed call, an unknown or root user, a user it cannot switch to) exit 125
// and keep nothing. A directory the step cannot enter exits 125 and a program that cannot be
// started 127 or 126, from the shell, as the step's code. It uses nothing but Node's own modules,
// and the image keeps it, and Node, where only root writes (/usr/local).

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Fixed paths, never read from the environment: the step's environment is the caller's.
const EXITS = '/var/lib/loam-os/exits';
const STEPS = '/var/lib/loam-os/steps';
const PASSWD = '/etc/passwd';
const GROUP = '/etc/group';
const PROC = '/proc';

// The shell that changes into the step's directory as the step's user, by its path.
const SH = '/bin/sh';

// How long before its timeout a step must have ended for its code to be kept: this process starts
// a little after the host's clock for the step does, so a step that ended just past the host's
// timeout must not be kept as having ended within it.
const KEEP_MARGIN = 10_000_000_000n;

// How much of the step's output may wait for the host to read it before the copy to the host
// stops: a host that is gone reads nothing, and the file in the machine holds it all.
const OUTPUT_BACKLOG = 1024 * 1024;

// How long a write to the host may take before the host is taken as gone.
const HOST_STALL = 30_000;

// How long the wrapper waits, once the step has exited, for the rest of its output (a process it
// left behind may hold the pipe open), and for the host to take what it has not yet read.
const DRAIN_WAIT = 5_000;

// How often `--wait` looks for more output and whether the wrapper still runs.
const FOLLOW_EVERY = 200;

const RUN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

// This file, as the host names it on the wrapper's command line.
const SELF = fileURLToPath(import.meta.url);

function refuse(message) {
	process.stderr.write(`loam-os step: ${message}\n`);
	process.exit(125);
}

function checkLabel(label) {
	if (!label || label.length > 128 || /[\t\n\r]/.test(label))
		refuse('the step label is not one the host makes');
}

function checkRun(run) {
	if (!RUN.test(run)) refuse(`the run id \`${run}\` is not one the host makes`);
}

function entries(file) {
	try {
		return fs
			.readFileSync(file, 'utf8')
			.split('\n')
			.filter((line) => line && !line.startsWith('#'))
			.map((line) => line.split(':'));
	} catch {
		return [];
	}
}

// `name`, `uid`, `name:group` or `uid:gid`, as Docker and Podman write a container's user.
function resolveUser(spec) {
	const passwd = entries(PASSWD);
	const group = entries(GROUP);
	const [who, as] = spec.split(':', 2);
	if (!who) return null;
	const byName = passwd.find((entry) => entry[0] === who);
	const numeric = /^\d+$/.test(who);
	const byId = numeric ? passwd.find((entry) => entry[2] === who) : undefined;
	const entry = byName ?? byId;
	const uid = numeric ? Number(who) : entry ? Number(entry[2]) : Number.NaN;
	if (!Number.isSafeInteger(uid)) return null;
	let gid;
	if (as === undefined || as === '') {
		// Docker's own rule: the user's group from the image, or else group 0.
		gid = entry ? Number(entry[3]) : 0;
	} else if (/^\d+$/.test(as)) {
		gid = Number(as);
	} else {
		const named = group.find((item) => item[0] === as);
		gid = named ? Number(named[2]) : Number.NaN;
	}
	if (!Number.isSafeInteger(gid)) return null;
	return { uid, gid, home: entry?.[5] || undefined };
}

// The directory must be this process's user's alone: anything else could have been made or
// changed by a step.
function ownDirectory(dir) {
	const stat = fs.lstatSync(dir);
	if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) {
		throw new Error(`${dir} is not a directory only its owner can use`);
	}
	return dir;
}

function keep(run, label, code) {
	const file = path.join(ownDirectory(EXITS), run);
	const flags =
		fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW;
	const fd = fs.openSync(file, flags, 0o600);
	try {
		fs.writeSync(fd, `${label}\t${code}\n`);
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
}

// Where a step's output is kept: its run's directory, made here, and the label as a file name.
function outputFile(run, label) {
	return path.join(STEPS, run, `${encodeURIComponent(label)}.log`);
}

// The step's output file, opened to append; `null`, with a line on standard error, when the image
// has no directory for it, or one others could use. The step runs either way.
function openOutput(run, label) {
	try {
		ownDirectory(STEPS);
		const dir = path.join(STEPS, run);
		try {
			fs.mkdirSync(dir, { mode: 0o700 });
		} catch (error) {
			if (error.code !== 'EEXIST') throw error;
		}
		ownDirectory(dir);
		const flags =
			fs.constants.O_WRONLY |
			fs.constants.O_APPEND |
			fs.constants.O_CREAT |
			fs.constants.O_NOFOLLOW;
		return fs.openSync(outputFile(run, label), flags, 0o600);
	} catch (error) {
		process.stderr.write(`loam-os step: the step's output is not kept: ${error.message}\n`);
		return null;
	}
}

// The copy of the step's output to this process's own (the host's `exec`). A pipe is written
// without blocking, on the event loop, so a host that stopped reading never holds up the step, the
// file, or this process's exit. Past `OUTPUT_BACKLOG` unwritten, `full` is told to stop reading
// the step until the host catches up; a write that fails, or nothing written for `HOST_STALL` (a
// host that is gone, and an engine that does not throw its output away), ends the copy for good
// and lets the step's output flow to the file alone. Anything else (a file) is written as it comes.
function hostCopy(full) {
	let out = null;
	try {
		const stat = fs.fstatSync(1);
		if (stat.isFIFO() || stat.isSocket()) out = new net.Socket({ fd: 1, readable: false });
	} catch {
		out = null;
	}
	if (out === null) {
		let failed = false;
		return {
			write(chunk) {
				if (failed) return;
				try {
					writeAll(chunk, chunk.length);
				} catch {
					failed = true;
				}
			},
			drain: () => Promise.resolve(),
		};
	}
	let pending = 0;
	let ended = false;
	let paused = false;
	let progress = Date.now();
	let drained = null;
	const settle = () => {
		if (paused && (ended || pending <= OUTPUT_BACKLOG / 2)) {
			paused = false;
			full(false);
		}
		if (ended || pending === 0) drained?.();
	};
	const end = () => {
		if (ended) return;
		ended = true;
		clearInterval(watch);
		out.destroy();
		settle();
	};
	out.on('error', end);
	const watch = setInterval(() => {
		if (pending > 0 && Date.now() - progress > HOST_STALL) end();
	}, 1_000);
	watch.unref();
	return {
		write(chunk) {
			if (ended) return;
			if (pending === 0) progress = Date.now();
			pending += chunk.length;
			out.write(chunk, (error) => {
				if (error) {
					end();
					return;
				}
				pending -= chunk.length;
				progress = Date.now();
				settle();
			});
			if (!paused && pending > OUTPUT_BACKLOG) {
				paused = true;
				full(true);
			}
		},
		// Resolves once everything is written, the copy has ended, or `ms` has passed.
		drain(ms) {
			return new Promise((resolve) => {
				if (ended || pending === 0) {
					resolve();
					return;
				}
				const timer = setTimeout(resolve, ms);
				drained = () => {
					clearTimeout(timer);
					resolve();
				};
			});
		},
	};
}

// Write all of `bytes` to standard output, waiting out a pipe that is full for now.
function writeAll(bytes, length) {
	let written = 0;
	while (written < length) {
		try {
			written += fs.writeSync(1, bytes, written, length - written);
		} catch (error) {
			if (error.code !== 'EAGAIN') throw error;
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
		}
	}
}

// What `/proc` says of the process `pid`: its command line, and whether every one of its user
// ids is this process's user's. `null` when it is gone or cannot be read.
function described(pid) {
	try {
		const status = fs.readFileSync(path.join(PROC, String(pid), 'status'), 'utf8');
		const uids = /^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)/m.exec(status);
		const me = process.getuid();
		const ours = uids?.slice(1).every((uid) => Number(uid) === me) === true;
		const argv = fs.readFileSync(path.join(PROC, String(pid), 'cmdline'), 'utf8').split('\0');
		return { ours, argv };
	} catch {
		return null;
	}
}

// Whether the process `pid` is a wrapper of the step `label` of `run`: a process of this one's
// user, every id of it, whose command line is this file with that run and label. The step's
// user cannot start one, so a step can neither stand in for its wrapper nor hide it.
function isWrapper(pid, run, label) {
	const seen = described(pid);
	return (
		seen?.ours === true && seen.argv[1] === SELF && seen.argv[2] === run && seen.argv[3] === label
	);
}

// The process ids of the wrappers running the step `label` of `run`.
function wrappers(run, label) {
	let names;
	try {
		names = fs.readdirSync(PROC);
	} catch {
		return [];
	}
	return names
		.filter((name) => /^\d+$/.test(name) && Number(name) !== process.pid)
		.map(Number)
		.filter((pid) => isWrapper(pid, run, label));
}

// How long ago the process `pid` started, in milliseconds, from its start in clock ticks since
// the machine booted (`/proc/<pid>/stat`, field 22) and the time since then (`/proc/uptime`).
// Linux reports both to every process in units of USER_HZ, which is 100 on every architecture the
// image is built for.
function runningFor(pid) {
	const stat = fs.readFileSync(path.join(PROC, String(pid), 'stat'), 'utf8');
	// The command's name, in parentheses, may hold spaces: the fields after it are numbered from 3.
	const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
	const ticks = Number(fields[22 - 3]);
	const uptime = Number(fs.readFileSync(path.join(PROC, 'uptime'), 'utf8').split(' ')[0]);
	if (!Number.isFinite(ticks) || !Number.isFinite(uptime)) throw new Error('unreadable');
	return Math.max(0, Math.round(uptime * 1000 - ticks * 10));
}

// `--alive <run> <label>`.
function aliveMode(argv) {
	const [run, label] = argv;
	if (argv.length !== 2) refuse('usage: step.mjs --alive <run> <label>');
	checkRun(run);
	checkLabel(label);
	for (const pid of wrappers(run, label)) {
		const seen = described(pid);
		let elapsedMs;
		try {
			elapsedMs = runningFor(pid);
		} catch {
			continue;
		}
		if (!seen?.ours) continue;
		const split = seen.argv.indexOf('--');
		const env = seen.argv.slice(7, split < 0 ? 7 : split);
		const proxy = env.find((pair) => pair.startsWith('HTTPS_PROXY='));
		const timeoutMs = Number(seen.argv[5]);
		process.stdout.write(
			`${JSON.stringify({ elapsedMs, timeoutMs, proxy: proxy ? proxy.slice('HTTPS_PROXY='.length) : null })}\n`
		);
		process.exit(0);
	}
	process.stdout.write('null\n');
	process.exit(0);
}

// `--wait <run> <label>`.
function waitMode(argv) {
	const [run, label] = argv;
	if (argv.length !== 2) refuse('usage: step.mjs --wait <run> <label>');
	checkRun(run);
	checkLabel(label);
	const pids = wrappers(run, label);
	let fd = null;
	try {
		ownDirectory(path.join(STEPS, run));
		fd = fs.openSync(outputFile(run, label), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
	} catch {
		fd = null;
	}
	if (fd === null && pids.length === 0) process.exit(3);
	const buffer = Buffer.alloc(64 * 1024);
	let at = 0;
	const copy = () => {
		if (fd === null) return;
		for (;;) {
			const read = fs.readSync(fd, buffer, 0, buffer.length, at);
			if (read === 0) return;
			at += read;
			writeAll(buffer, read);
		}
	};
	const tick = () => {
		// Whether a wrapper ran before this copy: once none does, the file holds all it will.
		const running = pids.some((pid) => isWrapper(pid, run, label));
		if (fd === null) {
			try {
				ownDirectory(path.join(STEPS, run));
				fd = fs.openSync(outputFile(run, label), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
			} catch {
				fd = null;
			}
		}
		copy();
		if (!running) process.exit(0);
		setTimeout(tick, FOLLOW_EVERY);
	};
	tick();
}

function main(argv) {
	// A host that has gone makes a write to standard error fail; that never ends the wrapper.
	process.stderr.on('error', () => {});
	if (argv[0] === '--alive') return aliveMode(argv.slice(1));
	if (argv[0] === '--wait') return waitMode(argv.slice(1));
	const split = argv.indexOf('--');
	if (split < 5 || argv.length < split + 2) {
		refuse(
			'usage: step.mjs <run> <label> <user> <timeout-ms> <workdir> [<NAME>=<value>...] -- <program> [<argument>...]'
		);
	}
	const started = process.hrtime.bigint();
	const [run, label, userSpec, timeoutText, workdir] = argv;
	checkRun(run);
	checkLabel(label);
	if (!/^\d{1,12}$/.test(timeoutText))
		refuse(`the timeout \`${timeoutText}\` is not a number of milliseconds`);
	const timeout = BigInt(timeoutText) * 1_000_000n;
	if (!workdir.startsWith('/')) refuse(`the working directory \`${workdir}\` is not absolute`);
	const user = resolveUser(userSpec);
	if (!user) refuse(`the user \`${userSpec}\` is not in the image`);
	// A step that runs as root could write its own code, or change this file.
	if (user.uid === 0)
		refuse(
			`the user \`${userSpec}\` is root; a step whose code is kept runs as a user that is not root`
		);
	const env = Object.assign(Object.create(null), process.env);
	if (user.home && (!env.HOME || env.HOME === '/root')) env.HOME = user.home;
	for (const pair of argv.slice(5, split)) {
		const at = pair.indexOf('=');
		if (at < 1) refuse(`\`${pair}\` is not an environment assignment`);
		env[pair.slice(0, at)] = pair.slice(at + 1);
	}
	const [program, ...args] = argv.slice(split + 1);
	// Into the step's directory only once it is the step's user: Node changes directory before it
	// switches users, and root here, holding only SETUID and SETGID, cannot enter a home that is
	// not its own (`useradd` makes them 0750). Its standard error goes where its output does, so
	// the two reach the file and the host in the order they were written. The line is fixed; the
	// directory, program and arguments are its arguments, never shell text.
	const line = 'exec 2>&1; cd -- "$1" || exit 125; shift; exec "$@"';
	const output = openOutput(run, label);
	let child;
	// Once the step has exited, its pipe is never paused again: what is left in it goes to the
	// file, whatever the host takes.
	let exited = false;
	let hostFull = false;
	let hostDropped = false;
	const host = hostCopy((full) => {
		hostFull = full;
		if (full && !exited) child?.stdout.pause();
		else child?.stdout.resume();
	});
	try {
		child = spawn(SH, ['-c', line, 'loam-os-step', workdir, program, ...args], {
			stdio: ['inherit', 'pipe', 'inherit'],
			env,
			cwd: '/',
			uid: user.uid,
			gid: user.gid,
		});
	} catch (error) {
		refuse(`cannot run the step as \`${userSpec}\`: ${error.message}`);
	}
	let fileOk = output !== null;
	const take = (chunk) => {
		if (fileOk) {
			try {
				let written = 0;
				while (written < chunk.length)
					written += fs.writeSync(output, chunk, written, chunk.length - written);
			} catch (error) {
				fileOk = false;
				process.stderr.write(
					`loam-os step: the step's output is no longer kept: ${error.message}\n`
				);
			}
		}
		// After the step's exit, a host's copy that is full takes nothing more, ever: what a
		// process it left behind writes goes to the file alone, never piles up here, and never
		// reaches the host after a gap.
		if (exited && hostFull) hostDropped = true;
		if (!hostDropped) host.write(chunk);
	};
	let piped = false;
	const pipeEnded = new Promise((resolve) => {
		child.stdout.on('data', take);
		child.stdout.on('end', () => {
			piped = true;
			resolve();
		});
		child.stdout.on('error', resolve);
	});
	child.on('error', (error) => {
		process.stderr.write(`loam-os step: cannot start ${SH} for \`${program}\`: ${error.message}\n`);
		process.exit(error.code === 'ENOENT' ? 127 : 126);
	});
	child.on('exit', async (code, signal) => {
		const ended = process.hrtime.bigint();
		exited = true;
		child.stdout.resume();
		// The rest of its output, unless a process it left behind holds the pipe.
		if (!piped) {
			await Promise.race([pipeEnded, new Promise((resolve) => setTimeout(resolve, DRAIN_WAIT))]);
		}
		child.stdout.removeListener('data', take);
		child.stdout.destroy();
		if (output !== null) {
			try {
				fs.fsyncSync(output);
				fs.closeSync(output);
			} catch {
				// Kept as far as it was.
			}
		}
		await host.drain(DRAIN_WAIT);
		if (code !== null) {
			if (ended - started > timeout - KEEP_MARGIN) {
				process.stderr.write(
					'loam-os step: the step ended within 10 s of its timeout or past it; its exit code was not kept\n'
				);
			} else {
				try {
					keep(run, label, code);
				} catch (error) {
					process.stderr.write(
						`loam-os step: the step's exit code was not kept: ${error.message}\n`
					);
				}
			}
			process.exit(code);
		}
		try {
			process.kill(process.pid, signal);
		} catch {
			// Fall through to the shell's convention.
		}
		process.exit(128 + (os.constants.signals[signal] ?? 0));
	});
}

main(process.argv.slice(2));
