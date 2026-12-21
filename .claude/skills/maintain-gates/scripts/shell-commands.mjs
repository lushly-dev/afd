// Reading shell commands for the test-discovery check: splitting a workflow, hook or package
// script into commands, and what a launcher command starts. Split from discovery-parsers.mjs
// to keep both under the file-size block (lushly-dev/afd#4252).

export function expandShellBlock(block) {
	const lines = block.replace(/\\\r?\n\s*/g, ' ').split(/\r?\n/);
	const expanded = [];
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i].trim();
		if (!line || line.startsWith('#')) continue;
		const forMatch = /^for\s+(\w+)\s+in\s+([^;]+);\s*do\s*(.*)$/.exec(line);
		if (forMatch) {
			const [, varName, itemList, inlineBody] = forMatch;
			const bodyParts = [];
			if (inlineBody) {
				const doneIdx = inlineBody.indexOf('done');
				bodyParts.push(doneIdx === -1 ? inlineBody : inlineBody.slice(0, doneIdx));
			}
			if (!inlineBody.includes('done')) {
				while (++i < lines.length) {
					const bLine = lines[i].trim();
					if (bLine === 'done' || bLine.startsWith('done;') || bLine.startsWith('done ')) break;
					bodyParts.push(bLine);
				}
			}
			const body = bodyParts.join('\n');
			for (const item of itemList.trim().split(/\s+/).filter(Boolean)) {
				expanded.push(
					body
						.replaceAll(`"$${varName}"`, item)
						.replaceAll(`"\${${varName}}"`, item)
						.replaceAll(`$${varName}`, item)
						.replaceAll(`\${${varName}}`, item)
				);
			}
			continue;
		}
		expanded.push(line);
	}
	const segments = [];
	for (const text of expanded) {
		for (const subline of text.split(/\r?\n/)) {
			const stripped = stripShellComment(subline);
			if (stripped) segments.push(...splitShellSegments(stripped));
		}
	}
	return segments;
}

function stripShellComment(line) {
	let quote = null;
	for (let i = 0; i < line.length; i++) {
		const c = line[i];
		if (c === '\\' && quote !== "'") {
			i += 1;
			continue;
		}
		if (!quote && (c === "'" || c === '"')) quote = c;
		else if (quote === c) quote = null;
		else if (!quote && c === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
			return line.slice(0, i).trim();
		}
	}
	return line.trim();
}

function splitShellSegments(line) {
	const out = [];
	let quote = null;
	let start = 0;
	for (let i = 0; i < line.length; i++) {
		const c = line[i];
		if (c === '\\' && quote !== "'") {
			i += 1;
			continue;
		}
		if (!quote && (c === "'" || c === '"')) quote = c;
		else if (quote === c) quote = null;
		else if (!quote) {
			if ((c === '&' && line[i + 1] === '&') || (c === '|' && line[i + 1] === '|')) {
				const seg = line.slice(start, i).trim();
				if (seg) out.push(seg);
				i += 1;
				start = i + 1;
			} else if (c === ';' || (c === '|' && line[i - 1] !== '>')) {
				// Each command of a pipeline runs (`cat x | node run.mjs`); `|&` pipes stderr too.
				const seg = line.slice(start, i).trim();
				if (seg) out.push(seg);
				if (c === '|' && line[i + 1] === '&') i += 1;
				start = i + 1;
			}
		}
	}
	const tail = line.slice(start).trim();
	if (tail) out.push(tail);
	return out;
}

export function tokenizeShell(segment, { pythonShlex = false } = {}) {
	const tokens = [];
	let cur = '';
	let quote = null;
	// A quoted empty string ("") is an argument of its own.
	let quoted = false;
	for (let i = 0; i < segment.length; i++) {
		const c = segment[i];
		if (c === '\\' && quote !== "'" && i + 1 < segment.length) {
			// Python shlex only unescapes a quote or another backslash inside double quotes.
			const next = segment[++i];
			if (pythonShlex && quote === '"' && next !== '"' && next !== '\\') cur += '\\';
			cur += next;
		} else if (!quote && (c === "'" || c === '"')) {
			quote = c;
			quoted = true;
		} else if (quote === c) quote = null;
		else if (!quote && /\s/.test(c)) {
			if (cur || quoted) {
				tokens.push(cur);
				cur = '';
				quoted = false;
			}
		} else cur += c;
	}
	if (cur || quoted) tokens.push(cur);
	return tokens;
}

// Launcher options whose value is the next argument, so the value is not read as the script.
const LAUNCHER_VALUE_FLAGS = {
	node: new Set([
		'--test-reporter',
		'--test-reporter-destination',
		'--import',
		'--require',
		'-r',
		'--loader',
		'--experimental-loader',
		'--env-file',
		'--env-file-if-exists',
		'--conditions',
		'-C',
		'--input-type',
		'--title',
		'--stack-size',
		'--max-old-space-size',
		'--disable-warning',
		'--watch-path',
		'--redirect-warnings',
		'--test-name-pattern',
		'--test-skip-pattern',
		'--test-concurrency',
		'--test-shard',
		'--test-timeout',
	]),
	tsx: new Set(['--tsconfig', '--env-file', '--import', '--require', '-r']),
	// deno's --env-file and --inspect take a value only after `=`.
	deno: new Set(['--config', '-c', '--import-map', '--location', '--seed']),
	bun: new Set(['--preload', '-r', '--cwd', '--env-file', '--config', '-c', '--tsconfig-override']),
};
LAUNCHER_VALUE_FLAGS['ts-node'] = LAUNCHER_VALUE_FLAGS.tsx;
export const NODE_VALUE_FLAGS = LAUNCHER_VALUE_FLAGS.node;
/** `python`, `python3` and a versioned `python3.12`. */
export const PYTHON = /^python(?:3(?:\.\d+)?)?$/;

/**
 * Wrappers that run the command after them: their own options are skipped, and so are the
 * environment assignments before or after them.
 */
const COMMAND_WRAPPERS = {
	env: new Set(['-u', '--unset', '-C', '--chdir', '-S', '--split-string']),
	nice: new Set(['-n', '--adjustment']),
	timeout: new Set(['-s', '--signal', '-k', '--kill-after']),
	sudo: new Set(['-u', '--user', '-g', '--group', '-C', '-D', '-h', '-p', '-r', '-t', '-U']),
	time: new Set(['-f', '--format', '-o', '--output']),
	nohup: new Set(),
	xargs: new Set([
		'-I',
		'-n',
		'-P',
		'-L',
		'-d',
		'-a',
		'-E',
		'-s',
		'--max-args',
		'--max-procs',
		'--delimiter',
		'--arg-file',
	]),
	command: new Set(),
	exec: new Set(['-a']),
	stdbuf: new Set(['-i', '-o', '-e']),
	'xvfb-run': new Set([
		'-n',
		'--server-num',
		'-s',
		'--server-args',
		'-e',
		'--error-file',
		'-f',
		'--auth-file',
		'-p',
		'--xauth-protocol',
	]),
	'dbus-run-session': new Set(['--config-file', '--dbus-daemon']),
	npx: new Set(['-p', '--package', '-c', '--call']),
};

// Words that come before a command in a compound command: `if node run.mjs; then ...`.
const SHELL_KEYWORDS = new Set([
	'if',
	'then',
	'elif',
	'else',
	'do',
	'while',
	'until',
	'!',
	'{',
	'(',
]);

/**
 * A segment's subshells: the groups it opens at its start, after keywords such as `if` and
 * assignments (`(cd x`, or a substitution `x=$(node run.mjs`), and the groups it closes at its
 * end, with those parentheses removed. `depth` is how many groups are already open, so a `)`
 * closes one only when one is open and the segment's own parentheses do not balance it.
 */
export function subshellGroups(input, depth = 0) {
	const tokens = [...input];
	let opens = 0;
	for (let i = 0; i < tokens.length; i++) {
		const tok = tokens[i];
		const sub = /^[A-Za-z_]\w*=\$\(/.exec(tok)?.[0];
		const open = sub ?? (tok.startsWith('(') && !tok.startsWith('((') ? '(' : null);
		if (!open) {
			if ((tok !== '(' && SHELL_KEYWORDS.has(tok)) || /^[A-Za-z_]\w*=/.test(tok)) continue;
			break;
		}
		// A quoted substitution is one token: `out="$(node run.mjs --json)"`.
		tokens.splice(i--, 1, ...tokenizeShell(tok.slice(open.length)));
		opens += 1;
	}
	const count = (c) => tokens.join(' ').split(c).length - 1;
	let closes = 0;
	while (depth + opens > closes && tokens.at(-1)?.endsWith(')') && count(')') > count('(')) {
		const last = tokens.pop();
		if (last !== ')') tokens.push(last.slice(0, -1));
		closes += 1;
	}
	return { tokens, opens, closes };
}

/** The command a segment runs, past assignments and wrappers (`env X=1 nice -n 5 node a.mjs`). */
export function stripCommandPrefixes(input) {
	const tokens = [...input];
	let i = 0;
	while (i < tokens.length) {
		const tok = tokens[i];
		if (/^[A-Za-z_]\w*=/.test(tok) || tok === '--' || SHELL_KEYWORDS.has(tok)) {
			i += 1;
			continue;
		}
		// A grouped command: `(cd x && node run.mjs)` or `{ node run.mjs; }`.
		if (/^[({]./.test(tok)) return [tok.slice(1), ...tokens.slice(i + 1)];
		// `command -v x` only looks the command up.
		if (tok === 'command' && /^-[vV]$/.test(tokens[i + 1] ?? '')) return [];
		const flags = COMMAND_WRAPPERS[tok];
		if (!flags) break;
		i += 1;
		// `timeout` takes a duration before the command.
		let needsOperand = tok === 'timeout';
		while (i < tokens.length) {
			const a = tokens[i];
			if (flags.has(a)) i += 2;
			else if (a.startsWith('-') && a !== '-') i += 1;
			else if (needsOperand) {
				needsOperand = false;
				i += 1;
			} else break;
		}
	}
	return tokens.slice(i);
}

/**
 * The script operand of a launcher's arguments (the command excluded), skipping its options and
 * their values: a value flag the table does not know is taken to consume an operand that is not
 * a file (`--title test`). Null when nothing is found.
 */
function scriptOperand(args, valueFlags, isFile) {
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === '--') return args[i + 1] === undefined ? null : { script: args[i + 1], index: i + 1 };
		if (valueFlags.has(a)) i += 1;
		else if (a.startsWith('-') && a !== '-') {
			const next = args[i + 1];
			// A guess: an option the table does not know consumes the next operand when that is no
			// file and a later one is (`--title t run.mjs`). It misses both ways for an unknown
			// option whose value is a tracked file, or an untracked script given a file argument.
			if (
				!a.includes('=') &&
				a.startsWith('--') &&
				next !== undefined &&
				!next.startsWith('-') &&
				!isFile(next) &&
				args.slice(i + 2).some(isFile)
			)
				i += 1;
		} else return a === '-' ? null : { script: a, index: i };
	}
	return null;
}

/**
 * What a launcher command starts: `{script, index}` for a script file (`index` into `args`, so
 * the caller can read the script's own arguments), `{code}` for shell code run by `sh -c`, or
 * `{test: true}` for `node --test`, or null when it starts no script (inline code, a syntax
 * check, standard input, a module).
 * `args[0]` is the launcher; `isFile(path)` says whether a path names a tracked file.
 */
export function launchedScript(args, isFile = () => false) {
	const cmd = args[0];
	const rest = args.slice(1);
	const at = (found) => (found ? { script: found.script, index: found.index + 1 } : null);
	if (cmd === 'node') {
		// Options end at the script: what follows it is the script's own argv.
		const found = scriptOperand(rest, LAUNCHER_VALUE_FLAGS.node, isFile);
		const options = rest.slice(0, found ? found.index : rest.length);
		if (options.includes('--test')) return { test: true };
		const inline = (a) =>
			['-e', '--eval', '-p', '--print', '-c', '--check', '-'].includes(a) ||
			/^--(?:eval|print)=/.test(a) ||
			/^-[a-z]*[epc]$/.test(a);
		if (options.some(inline)) return null;
		return at(found);
	}
	if (PYTHON.test(cmd)) {
		for (let i = 0; i < rest.length; i++) {
			const a = rest[i];
			if (a === '-') return null;
			if (a === '--')
				return rest[i + 1] === undefined ? null : { script: rest[i + 1], index: i + 2 };
			if (a.startsWith('--')) continue;
			if (a.startsWith('-')) {
				const cluster = a.slice(1);
				for (let j = 0; j < cluster.length; j++) {
					const ch = cluster[j];
					if (ch === 'c' || ch === 'm') return null;
					if (ch === 'W' || ch === 'X') {
						if (j === cluster.length - 1) i += 1;
						break;
					}
				}
				continue;
			}
			return { script: a, index: i + 1 };
		}
		return null;
	}
	if (['bash', 'sh', 'zsh', 'dash'].includes(cmd)) {
		let command = false;
		let i = 0;
		for (; i < rest.length; i++) {
			const a = rest[i];
			if (['--rcfile', '--init-file'].includes(a) || /^[-+][A-Za-z]*[oO]$/.test(a)) {
				if (/[nsc]/.test(a.slice(1, -1))) {
					if (/[ns]/.test(a.slice(1, -1))) return null;
					command = true;
				}
				i += 1;
			} else if (a === '--') {
				i += 1;
				break;
			} else if (a.startsWith('--')) continue;
			else if (/^[-+][A-Za-z]+$/.test(a)) {
				// -n reads without running and -s reads standard input.
				if (/n/.test(a.slice(1)) || /s/.test(a.slice(1))) return null;
				if (/c/.test(a.slice(1))) command = true;
			} else break;
		}
		if (i >= rest.length) return null;
		if (command) return { code: rest[i] };
		// `bash < file` runs the file from standard input.
		if (rest[i] === '<')
			return rest[i + 1] === undefined ? null : { script: rest[i + 1], index: i + 2 };
		return { script: rest[i], index: i + 1 };
	}
	if (cmd === 'tsx' || cmd === 'ts-node') {
		// `tsx watch <script>` runs it too.
		const off = cmd === 'tsx' && rest[0] === 'watch' ? 1 : 0;
		const found = scriptOperand(rest.slice(off), LAUNCHER_VALUE_FLAGS[cmd], isFile);
		return found ? { script: found.script, index: found.index + off + 1 } : null;
	}
	if (cmd === 'source' || cmd === '.') {
		return rest[0] === undefined ? null : { script: rest[0], index: 2 };
	}
	if (cmd === 'bun') {
		if (rest[0] === 'test' || rest[0] === 'x' || rest[0] === '-e' || rest[0] === '--eval')
			return null;
		const off = rest[0] === 'run' ? 1 : 0;
		const found = scriptOperand(rest.slice(off), LAUNCHER_VALUE_FLAGS.bun, isFile);
		return found ? { script: found.script, index: found.index + off + 1 } : null;
	}
	if (cmd === 'deno') {
		if (rest[0] !== 'run') return null;
		const found = scriptOperand(rest.slice(1), LAUNCHER_VALUE_FLAGS.deno, isFile);
		return found ? { script: found.script, index: found.index + 2 } : null;
	}
	return null;
}
