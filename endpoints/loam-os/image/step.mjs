// The Loam OS step wrapper (#3262): keeps each step's exit code in the machine, where the code
// under validation cannot write it, so a host that restarted while a run was in flight can settle
// the run from what its steps did.
//
//   node step.mjs <run> <label> <user> <timeout-ms> <workdir> [<NAME>=<value>...] -- <program> [<argument>...]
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
// The wrapper exits with the step's code, so the host sees the step as it would without it. Its
// own refusals (a malformed call, an unknown or root user, a user it cannot switch to) exit 125
// and keep nothing. A directory the step cannot enter exits 125 and a program that cannot be
// started 127 or 126, from the shell, as the step's code. It uses nothing but Node's own modules,
// and the image keeps it, and Node, where only root writes (/usr/local).

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Fixed paths, never read from the environment: the step's environment is the caller's.
const EXITS = '/var/lib/loam-os/exits';
const PASSWD = '/etc/passwd';
const GROUP = '/etc/group';

// The shell that changes into the step's directory as the step's user, by its path.
const SH = '/bin/sh';

// How long before its timeout a step must have ended for its code to be kept: this process starts
// a little after the host's clock for the step does, so a step that ended just past the host's
// timeout must not be kept as having ended within it.
const KEEP_MARGIN = 10_000_000_000n;

const RUN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function refuse(message) {
	process.stderr.write(`loam-os step: ${message}\n`);
	process.exit(125);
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

// The directory must be root's alone: anything else could have been made or changed by a step.
function exitsDirectory() {
	const stat = fs.lstatSync(EXITS);
	if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) {
		throw new Error(`${EXITS} is not a directory only its owner can use`);
	}
	return EXITS;
}

function keep(run, label, code) {
	const file = path.join(exitsDirectory(), run);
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

function main(argv) {
	const split = argv.indexOf('--');
	if (split < 5 || argv.length < split + 2) {
		refuse(
			'usage: step.mjs <run> <label> <user> <timeout-ms> <workdir> [<NAME>=<value>...] -- <program> [<argument>...]'
		);
	}
	const started = process.hrtime.bigint();
	const [run, label, userSpec, timeoutText, workdir] = argv;
	if (!RUN.test(run)) refuse(`the run id \`${run}\` is not one the host makes`);
	if (!label || label.length > 128 || /[\t\n\r]/.test(label))
		refuse('the step label is not one the host makes');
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
	// not its own (`useradd` makes them 0750). The line is fixed; the directory, program and
	// arguments are its arguments, never shell text.
	const line = 'cd -- "$1" || exit 125; shift; exec "$@"';
	let child;
	try {
		child = spawn(SH, ['-c', line, 'loam-os-step', workdir, program, ...args], {
			stdio: 'inherit',
			env,
			cwd: '/',
			uid: user.uid,
			gid: user.gid,
		});
	} catch (error) {
		refuse(`cannot run the step as \`${userSpec}\`: ${error.message}`);
	}
	child.on('error', (error) => {
		process.stderr.write(`loam-os step: cannot start ${SH} for \`${program}\`: ${error.message}\n`);
		process.exit(error.code === 'ENOENT' ? 127 : 126);
	});
	child.on('exit', (code, signal) => {
		if (code !== null) {
			if (process.hrtime.bigint() - started > timeout - KEEP_MARGIN) {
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
