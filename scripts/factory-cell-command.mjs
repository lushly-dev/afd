/**
 * Shell command policy for factory cells: reuses `DOOR_PATTERNS` from `scripts/check-process.mjs`
 * for every GitHub write the gateway serves, adds the cell hooks' `git push` / `git send-pack` /
 * `git subtree push` / `git config alias.*` rules beside them, blocks `gh` auth/alias/extension
 * mutations (and `gh auth status -t`/`--show-token`) and token tampering (POSIX + PowerShell),
 * and requires verified cell read-only token provenance on remaining `gh` reads.
 */
import { basename } from 'node:path';
import { DOOR_PATTERNS } from './check-process.mjs';

const DOOR_EXPRESSIONS = DOOR_PATTERNS.map((pattern) => new RegExp(pattern, 'gu'));

const GIT_GLOBAL_OPTS_WITH_VALUE = new Set([
	'-C',
	'-c',
	'--git-dir',
	'--work-tree',
	'--namespace',
	'--config-env',
	'--super-prefix',
	'--attr-source',
	'--list-cmds',
]);
const GIT_GLOBAL_BOOL_OPTS = new Set([
	'-p',
	'--paginate',
	'-P',
	'--no-pager',
	'--bare',
	'--no-replace-objects',
	'--literal-pathspecs',
	'--glob-pathspecs',
	'--noglob-pathspecs',
	'--icase-pathspecs',
	'--no-optional-locks',
	'--no-lazy-fetch',
	'--no-advice',
	'--exec-path',
	'--html-path',
	'--man-path',
	'--info-path',
]);
const SHELL_RESERVED_WORDS = new Set([
	'!',
	'{',
	'}',
	'(',
	')',
	'if',
	'then',
	'elif',
	'else',
	'fi',
	'do',
	'done',
	'while',
	'until',
	'case',
	'esac',
	'in',
	'coproc',
]);
const SHELL_WRAPPERS = new Set(['command', 'builtin', 'exec', 'nohup', 'time', 'nice', 'sudo']);
const NESTED_SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash']);
const WINDOWS_SHELLS = new Set(['pwsh', 'powershell', 'cmd']);
const PROTECTED_ENV_VARS = new Set([
	'GH_TOKEN',
	'GITHUB_TOKEN',
	'GH_CONFIG_DIR',
	'GH_ENTERPRISE_TOKEN',
	'GITHUB_ENTERPRISE_TOKEN',
	'FACTORY_CELL',
	'FACTORY_CELL_BRANCH',
]);
const PROTECTED_ENV_VARS_UPPER = new Set([...PROTECTED_ENV_VARS].map((v) => v.toUpperCase()));
const VAR_MUTATION_BUILTINS = new Set([
	'unset',
	'export',
	'declare',
	'typeset',
	'local',
	'readonly',
	'read',
]);
const BLOCKED_GH_ALIAS_ACTIONS = new Set(['set', 'import', 'delete']);
const ENV_ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=/u;
const PS_ENV_ASSIGNMENT = /^\$env:([A-Za-z_][A-Za-z0-9_]*)(?:=|$)/iu;
const PS_ENV_DELETE_CMDS = new Set([
	'remove-item',
	'rm',
	'del',
	'ri',
	'erase',
	'clear-item',
	'cli',
	'set-item',
	'si',
]);
const REDIR_WITH_SEPARATE_TARGET =
	/^(?:\d+|\{[A-Za-z_][A-Za-z0-9_]*\}|&)?(?:>>?|>\||<<?<?|<>|>&|<&)$/u;
const REDIR_ATTACHED = /^(?:\d+|\{[A-Za-z_][A-Za-z0-9_]*\}|&)?(?:>>?|>\||<<?<?|<>|>&|<&).+/u;
const MAX_NESTED_DEPTH = 4;

/** Single-quote a value for POSIX shell syntax. */
export function shellSingleQuote(value) {
	return `'${String(value).replace(/'/gu, `'\\''`)}'`;
}

function isProtectedVarName(name) {
	return PROTECTED_ENV_VARS_UPPER.has(String(name || '').toUpperCase());
}

function extractParenSub(text, start) {
	let depth = 1;
	let quote = null;
	for (let i = start; i < text.length; i++) {
		const c = text[i];
		if (quote === "'") {
			if (c === "'") quote = null;
			continue;
		}
		if (quote === '"') {
			if (c === '\\') {
				i++;
				continue;
			}
			if (c === '"') quote = null;
			continue;
		}
		if (c === '\\') {
			i++;
			continue;
		}
		if (c === "'" || c === '"') {
			quote = c;
			continue;
		}
		if (c === '(') depth++;
		else if (c === ')') {
			depth--;
			if (depth === 0) return { body: text.slice(start, i), end: i };
		}
	}
	return null;
}

function findClosingBacktick(text, start) {
	for (let i = start; i < text.length; i++) {
		if (text[i] === '\\') {
			i++;
			continue;
		}
		if (text[i] === '`') return i;
	}
	return -1;
}

/**
 * Parse a shell command into simple command segments (arrays of unquoted tokens) plus any nested
 * `$(...)` / `` `...` `` command substitutions. Respects single quotes, double quotes and escapes.
 */
function parseShellCommand(command, { isPowerShell = false } = {}) {
	const segments = [];
	const nested = [];
	let current = [];
	let token = '';
	let hasToken = false;
	let quote = null;

	const pushToken = () => {
		if (hasToken) {
			current.push(token);
			token = '';
			hasToken = false;
		}
	};
	const pushSegment = () => {
		pushToken();
		if (current.length > 0) {
			segments.push(current);
			current = [];
		}
	};

	for (let i = 0; i < command.length; i++) {
		const c = command[i];
		if (quote === "'") {
			if (c === "'") {
				if (isPowerShell && command[i + 1] === "'") {
					token += "'";
					i++;
				} else {
					quote = null;
				}
			} else {
				token += c;
			}
			hasToken = true;
			continue;
		}
		if (quote === '"') {
			if (!isPowerShell && c === '\\' && i + 1 < command.length) {
				const next = command[i + 1];
				if (next !== '\n') {
					token += next;
					hasToken = true;
				}
				i++;
				continue;
			}
			if (isPowerShell && c === '`' && i + 1 < command.length) {
				const next = command[i + 1];
				if (next !== '\n') {
					token += next;
					hasToken = true;
				}
				i++;
				continue;
			}
			if (c === '"') {
				quote = null;
				continue;
			}
			if (c === '$' && command[i + 1] === '(') {
				const sub = extractParenSub(command, i + 2);
				if (sub) {
					nested.push(sub.body);
					token += command.slice(i, sub.end + 1);
					hasToken = true;
					i = sub.end;
					continue;
				}
			}
			if (!isPowerShell && c === '`') {
				const end = findClosingBacktick(command, i + 1);
				if (end > i) {
					nested.push(command.slice(i + 1, end));
					token += command.slice(i, end + 1);
					hasToken = true;
					i = end;
					continue;
				}
			}
			token += c;
			hasToken = true;
			continue;
		}

		if (!isPowerShell && c === '\\' && i + 1 < command.length) {
			const next = command[i + 1];
			if (next !== '\n') {
				token += next;
				hasToken = true;
			}
			i++;
			continue;
		}
		if (isPowerShell && c === '`' && i + 1 < command.length) {
			const next = command[i + 1];
			if (next !== '\n') {
				token += next;
				hasToken = true;
			}
			i++;
			continue;
		}
		if (c === "'" || c === '"') {
			quote = c;
			hasToken = true;
			continue;
		}
		if (c === '#' && !hasToken && current.length === 0) {
			const nl = command.indexOf('\n', i);
			if (nl < 0) break;
			i = nl;
			continue;
		}
		if (c === '$' && command[i + 1] === '(') {
			const sub = extractParenSub(command, i + 2);
			if (sub) {
				nested.push(sub.body);
				token += command.slice(i, sub.end + 1);
				hasToken = true;
				i = sub.end;
				continue;
			}
		}
		if (!isPowerShell && c === '`') {
			const end = findClosingBacktick(command, i + 1);
			if (end > i) {
				nested.push(command.slice(i + 1, end));
				token += command.slice(i, end + 1);
				hasToken = true;
				i = end;
				continue;
			}
		}
		if (c === ';' || c === '\n' || c === '|' || c === '&' || c === '(' || c === ')') {
			// Keep redirections like `2>&1`, `>&2`, `&>/dev/null`, `>|` intact inside the current token.
			if (
				(c === '&' && (token.endsWith('>') || token.endsWith('<') || command[i + 1] === '>')) ||
				(c === '|' && token.endsWith('>'))
			) {
				token += c;
				hasToken = true;
				continue;
			}
			pushSegment();
			if (
				(c === '|' || c === '&') &&
				(command[i + 1] === c || (c === '|' && command[i + 1] === '&'))
			) {
				i++;
			}
			continue;
		}
		if (/\s/u.test(c)) {
			pushToken();
			continue;
		}
		token += c;
		hasToken = true;
	}
	pushSegment();
	return { segments, nested };
}

function commandBasename(word) {
	const base = basename(word.replace(/\\/gu, '/')).toLowerCase();
	return base.endsWith('.exe') ? base.slice(0, -4) : base;
}

/** Map a `DOOR_PATTERNS` hit to the exact factory gateway command(s) to use instead. */
function gatewaySuggestionForDoorHit(matchText) {
	const text = matchText.replace(/\s+/gu, ' ');

	const rules = [
		[
			/\b(?:enqueuePullRequest|dequeuePullRequest|enablePullRequestAutoMerge|disablePullRequestAutoMerge|mergePullRequest)\b/u,
			'Use the gateway `pr-merge` command (in a cell, hand off via `factory-cell call lane-enqueue` so the lane validates and merges).',
		],
		[/\brevertPullRequest\b/u, 'Use the gateway `pr-revert` command.'],
		[
			/\b(?:createPullRequest|updatePullRequest|markPullRequestReadyForReview|updatePullRequestBranch)\b/u,
			'Use the gateway `pr-open` command (in a cell, hand off via `factory-cell call lane-enqueue` so the lane opens the pull request).',
		],
		[
			/\b(?:addLabelsToLabelable|removeLabelsFromLabelable|clearLabelsFromLabelable)\b/u,
			'Use the gateway `issue-label` command.',
		],
		[
			/\b(?:updateIssueIssueType|addSubIssue|removeSubIssue)\b/u,
			'Use the gateway `issue-set` command.',
		],
		[/\bcreateIssue\b/u, 'Use the gateway `issue-create` command.'],
		[
			/\bupdateIssue\b|\b(?:addAssigneesToAssignable|removeAssigneesFromAssignable)\b/u,
			'Use the gateway `issue-label`, `issue-set`, `issue-claim`, or `issue-release` command.',
		],
		[
			/\baddComment\b/u,
			'Use the gateway `issue-comment` command (or `issue-claim` / `issue-release` for claims).',
		],
		[
			/\b(?:createRef|updateRef|updateRefs|deleteRef|createCommitOnBranch|mergeBranch)\b/u,
			'Use the gateway `branch-push` command (upload a bundle and call `branch-push` to `refs/factory/queue/<branch>`, or hand off via `factory-cell call lane-enqueue`).',
		],
		[/\/(?:check-runs|statuses)\b/u, 'Use the gateway `verification-record` command.'],
		[/\/variables\b/u, 'Use the gateway `variable-set` command.'],
		[
			/\/(?:git\/refs|git\/commits|git\/trees|contents|merges|merge-upstream|branches\/\S+?\/rename)\b/u,
			'Use the gateway `branch-push` command (upload a bundle and call `branch-push` to `refs/factory/queue/<branch>`, or hand off via `factory-cell call lane-enqueue`).',
		],
		[/\/comments\b/u, 'Use the gateway `issue-comment` command.'],
		[/\/labels\b/u, 'Use the gateway `issue-label` command.'],
		[
			/\/pulls\b/u,
			'Use the gateway `pr-open` or `pr-merge` command (in a cell, hand off via `factory-cell call lane-enqueue`).',
		],
		[
			/\/(?:issues|assignees)\b/u,
			'Use the gateway `issue-create`, `issue-label`, `issue-set`, `issue-claim`, or `issue-release` command.',
		],
	];
	for (const [pattern, suggestion] of rules) {
		if (pattern.test(text)) return suggestion;
	}

	if (/\bvariable\b/u.test(text) && /\bset\b/u.test(text)) {
		return 'Use the gateway `variable-set` command.';
	}
	if (/\brepo\b/u.test(text) && /\bsync\b/u.test(text)) {
		return 'Use the gateway `branch-push` command (or `factory-cell call lane-enqueue` in a cell).';
	}
	if (/\bissue\b/u.test(text)) {
		if (/\bcreate\b/u.test(text)) return 'Use the gateway `issue-create` command.';
		if (/\bcomment\b/u.test(text)) {
			return 'Use the gateway `issue-comment` command (or `issue-claim` / `issue-release` for claims).';
		}
		return 'Use the gateway `issue-label`, `issue-set`, `issue-claim`, or `issue-release` command.';
	}
	if (/\bpr\b/u.test(text)) {
		if (/\bcomment\b/u.test(text)) {
			return 'Use the gateway `issue-comment` command (it accepts pull request numbers too).';
		}
		if (/\bmerge\b/u.test(text)) {
			return 'Use the gateway `pr-merge` command (in a cell, hand off via `factory-cell call lane-enqueue` so the lane validates and merges).';
		}
		if (/\bcreate\b/u.test(text)) {
			return 'Use the gateway `pr-open` command (in a cell, hand off via `factory-cell call lane-enqueue` so the lane opens the pull request).';
		}
		return 'Use the gateway `pr-open`, `pr-merge`, or `pr-status` command (in a cell, hand off via `factory-cell call lane-enqueue`).';
	}
	return 'Use the factory gateway MCP tools (`gateway` server) or `factory-gateway call <command>` instead.';
}

function findDoorPatternHit(text) {
	for (const expression of DOOR_EXPRESSIONS) {
		expression.lastIndex = 0;
		const match = expression.exec(text);
		if (match) return match[0].replace(/\s+/gu, ' ');
	}
	return null;
}

function depthExceededVerdict() {
	return {
		code: 'NESTED_DEPTH_EXCEEDED',
		reason:
			'Refused in factory cell: command nesting exceeded inspection depth limit (failing closed). Simplify the command or use the factory gateway MCP commands.',
	};
}

/** Skip leading reserved words, redirections, env assignments, and wrapper commands. */
function unwrapCommandPrefix(tokens, nestedToInspect) {
	let i = 0;
	const overriddenVars = [];
	while (i < tokens.length) {
		const tok = tokens[i];
		if (SHELL_RESERVED_WORDS.has(tok)) {
			i++;
			continue;
		}
		if (REDIR_WITH_SEPARATE_TARGET.test(tok)) {
			i += 2;
			continue;
		}
		if (REDIR_ATTACHED.test(tok)) {
			i++;
			continue;
		}
		// PowerShell `$env:GH_TOKEN = ...` or `$env:GH_TOKEN=...`
		const psAssign = tok.match(PS_ENV_ASSIGNMENT);
		if (psAssign && isProtectedVarName(psAssign[1])) {
			if (tok.includes('=') || tokens[i + 1] === '=') {
				overriddenVars.push(psAssign[1].toUpperCase());
			}
			i++;
			continue;
		}
		// PowerShell dot-call `. git push` when immediately followed by git/gh
		if (tok === '.' && tokens[i + 1] && ['git', 'gh'].includes(commandBasename(tokens[i + 1]))) {
			i++;
			continue;
		}
		const assign = tok.match(ENV_ASSIGNMENT);
		if (assign) {
			if (isProtectedVarName(assign[1])) overriddenVars.push(assign[1].toUpperCase());
			i++;
			continue;
		}
		const base = commandBasename(tok);
		if (base === 'env') {
			i++;
			while (i < tokens.length) {
				const arg = tokens[i];
				if (arg === '--') {
					i++;
					break;
				}
				if (arg === '-i' || arg === '-' || arg === '--ignore-environment') {
					overriddenVars.push('GH_TOKEN');
					i++;
					continue;
				}
				if (arg === '-u' || arg === '--unset') {
					if (tokens[i + 1] && isProtectedVarName(tokens[i + 1])) {
						overriddenVars.push(tokens[i + 1].toUpperCase());
					}
					i += 2;
					continue;
				}
				if (arg.startsWith('-u') && arg.length > 2) {
					const target = arg.slice(2);
					if (isProtectedVarName(target)) overriddenVars.push(target.toUpperCase());
					i++;
					continue;
				}
				if (arg.startsWith('--unset=')) {
					const target = arg.slice('--unset='.length);
					if (isProtectedVarName(target)) overriddenVars.push(target.toUpperCase());
					i++;
					continue;
				}
				if (arg === '-S' || arg === '--split-string') {
					if (tokens[i + 1]) nestedToInspect.push(tokens[i + 1]);
					i += 2;
					continue;
				}
				if (arg.startsWith('--split-string=')) {
					nestedToInspect.push(arg.slice('--split-string='.length));
					i++;
					continue;
				}
				if (arg.startsWith('-')) {
					i++;
					continue;
				}
				const envAssign = arg.match(ENV_ASSIGNMENT);
				if (envAssign) {
					if (isProtectedVarName(envAssign[1])) overriddenVars.push(envAssign[1].toUpperCase());
					i++;
					continue;
				}
				break;
			}
			continue;
		}
		if (base === 'timeout') {
			i++;
			while (i < tokens.length && tokens[i].startsWith('-')) {
				if (tokens[i] === '--') {
					i++;
					break;
				}
				const takesValue = ['-k', '-s', '--kill-after', '--signal'].includes(tokens[i]);
				i += takesValue ? 2 : 1;
			}
			// Skip the duration positional argument
			if (i < tokens.length) i++;
			continue;
		}
		if (base === 'stdbuf') {
			i++;
			while (i < tokens.length && tokens[i].startsWith('-')) {
				if (tokens[i] === '--') {
					i++;
					break;
				}
				const takesValue = ['-i', '-o', '-e', '--input', '--output', '--error'].includes(tokens[i]);
				i += takesValue ? 2 : 1;
			}
			continue;
		}
		if (SHELL_WRAPPERS.has(base)) {
			i++;
			while (i < tokens.length && tokens[i].startsWith('-')) {
				if (tokens[i] === '--') {
					i++;
					break;
				}
				const takesValue =
					(base === 'sudo' && (tokens[i] === '-u' || tokens[i] === '-g')) ||
					(base === 'nice' && tokens[i] === '-n');
				i += takesValue ? 2 : 1;
			}
			continue;
		}
		break;
	}
	return { index: i, overriddenVars };
}

function gitPushRefusal(detail = 'direct `git push` is not allowed') {
	return {
		code: 'GIT_PUSH_REFUSED',
		reason: `Refused in factory cell: ${detail}. Use the gateway \`branch-push\` command (upload a bundle and call \`branch-push\` to \`refs/factory/queue/<branch>\`, or hand off via \`factory-cell call lane-enqueue\`).`,
	};
}

/** Remove shell redirections anywhere inside a simple command (`2>/dev/null`, `> /tmp/out`, etc.). */
function stripRedirections(tokens) {
	const out = [];
	for (let i = 0; i < tokens.length; i++) {
		const tok = tokens[i];
		if (REDIR_WITH_SEPARATE_TARGET.test(tok)) {
			i++;
			continue;
		}
		if (REDIR_ATTACHED.test(tok)) continue;
		out.push(tok);
	}
	return out;
}

function checkGitCommand(rest) {
	const cleaned = stripRedirections(rest);
	let j = 0;
	while (j < cleaned.length) {
		const arg = cleaned[j];
		if (arg === '--') {
			j++;
			break;
		}
		if (!arg.startsWith('-')) break;
		if (arg === '-c' || arg.startsWith('-c')) {
			const configArg = arg === '-c' ? cleaned[j + 1] || '' : arg.slice(2);
			if (/^alias\.[^=]+=\s*(?:!|.*\b(?:push|send-pack)\b)/iu.test(configArg)) {
				return gitPushRefusal('defining a git push/shell alias via `-c` is not allowed');
			}
			j += arg === '-c' ? 2 : 1;
			continue;
		}
		if (GIT_GLOBAL_OPTS_WITH_VALUE.has(arg)) {
			j += 2;
			continue;
		}
		if (
			arg.startsWith('-C') ||
			arg.startsWith('--git-dir=') ||
			arg.startsWith('--work-tree=') ||
			arg.startsWith('--namespace=') ||
			arg.startsWith('--config-env=') ||
			arg.startsWith('--super-prefix=') ||
			arg.startsWith('--attr-source=') ||
			arg.startsWith('--exec-path=') ||
			GIT_GLOBAL_BOOL_OPTS.has(arg)
		) {
			j++;
			continue;
		}
		j++;
	}
	const subcommand = cleaned[j]?.toLowerCase();
	if (subcommand === 'push' || subcommand === 'send-pack') {
		return gitPushRefusal();
	}
	if (subcommand === 'subtree') {
		const subArgs = cleaned.slice(j + 1).filter((a) => !a.startsWith('-'));
		if (subArgs.some((a) => a.toLowerCase() === 'push')) {
			return gitPushRefusal('`git subtree push` is not allowed');
		}
	}
	if (subcommand === 'config') {
		const configArgs = cleaned.slice(j + 1);
		for (let k = 0; k < configArgs.length; k++) {
			const item = configArgs[k];
			if (/^alias\./iu.test(item)) {
				const value = configArgs.slice(k + 1).join(' ');
				if (/^\s*!|\b(?:push|send-pack)\b/iu.test(value)) {
					return gitPushRefusal('defining a git push/shell alias via `git config` is not allowed');
				}
			}
		}
	}
	return null;
}

/** Build a flag-normalized form moving `-R`/`--repo` before subcommands so `DOOR_PATTERNS` matches `gh pr -R o/r merge`. */
function reorderGhRepoFlags(rest) {
	const repoFlags = [];
	const others = [];
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i];
		if ((arg === '-R' || arg === '--repo') && i + 1 < rest.length) {
			repoFlags.push(arg, rest[i + 1]);
			i++;
		} else if (arg.startsWith('--repo=')) {
			repoFlags.push(arg);
		} else {
			others.push(arg);
		}
	}
	return [...repoFlags, ...others];
}

function formatTokensForDoor(tokens) {
	return tokens
		.map((part) => (/[\s;&|`'"$]/u.test(part) ? shellSingleQuote(part) : part))
		.join(' ');
}

function hasShowTokenFlag(args) {
	for (const arg of args) {
		if (arg === '-t' || arg === '--show-token') return true;
		if (
			arg.startsWith('--show-token=') &&
			arg.slice('--show-token='.length).toLowerCase() !== 'false'
		) {
			return true;
		}
		if (/^-[A-Za-z]*t[A-Za-z]*$/u.test(arg)) return true;
	}
	return false;
}

function checkGhCommand(rawRest, { hasReadOnlyToken, tokenRefusalCode, tokenRefusalReason }) {
	const rest = stripRedirections(rawRest);
	// Skip global `-R`/`--repo` and other leading flags to find the primary subcommand.
	let j = 0;
	while (j < rest.length) {
		const arg = rest[j];
		if (arg === '-R' || arg === '--repo') {
			j += 2;
			continue;
		}
		if (arg.startsWith('-')) {
			j++;
			continue;
		}
		break;
	}
	const sub = rest[j]?.toLowerCase();
	const action = rest[j + 1]?.toLowerCase();

	// `gh search` is strictly read-only; do not let search query text trip `DOOR_PATTERNS`.
	if (sub !== 'search') {
		const candidates = [
			formatTokensForDoor(['gh', ...rest]),
			formatTokensForDoor(['gh', ...reorderGhRepoFlags(rest)]),
		];
		for (const candidate of candidates) {
			const hit = findDoorPatternHit(candidate);
			if (hit) {
				return {
					code: 'GH_WRITE_REFUSED',
					reason: `Refused in factory cell: direct GitHub write is not allowed. ${gatewaySuggestionForDoorHit(hit)}`,
				};
			}
		}
	}

	if (sub === 'auth') {
		if (action !== 'status' || hasShowTokenFlag(rest.slice(j + 2))) {
			return {
				code: 'GH_AUTH_REFUSED',
				reason:
					'Refused in factory cell: modifying or printing `gh` authentication tokens is not allowed. Cells run with their read-only token and use the factory gateway MCP commands (`issue-get`, `pr-status`, `claim-list`, `comment-list`, `branch-push`) instead.',
			};
		}
	}
	if (sub === 'alias' && action && BLOCKED_GH_ALIAS_ACTIONS.has(action)) {
		return {
			code: 'GH_ALIAS_REFUSED',
			reason:
				'Refused in factory cell: changing `gh` aliases is not allowed. Use the factory gateway MCP commands instead.',
		};
	}
	if (sub === 'extension' || sub === 'ext') {
		return {
			code: 'GH_EXTENSION_REFUSED',
			reason:
				'Refused in factory cell: `gh` extensions are not allowed. Use the factory gateway MCP commands instead.',
		};
	}
	if (!hasReadOnlyToken) {
		return {
			code: tokenRefusalCode || 'READ_ONLY_TOKEN_MISSING',
			reason:
				tokenRefusalReason ||
				'Refused in factory cell: `gh` requires the configured cell read-only token (from `FACTORY_CELL_READ_ONLY_TOKEN_FILE`, default `~/.config/factory-gateway/read-only.token`) so it never falls back to the owner sign-in. Configure the read-only token or use the gateway read commands (`issue-get`, `pr-status`, `claim-list`, `comment-list`).',
		};
	}
	return null;
}

function checkSegment(tokens, ctx) {
	const nestedFromPrefix = [];
	const { index, overriddenVars } = unwrapCommandPrefix(tokens, nestedFromPrefix);
	if (overriddenVars.length > 0) {
		return {
			code: 'CELL_TOKEN_TAMPER',
			reason: `Refused in factory cell: clearing or overriding ${[...new Set(overriddenVars)].join(', ')} is not allowed. Cells keep their read-only token in GH_TOKEN and route GitHub writes through the factory gateway MCP commands.`,
		};
	}
	for (const script of nestedFromPrefix) {
		if (ctx.depth >= MAX_NESTED_DEPTH) return depthExceededVerdict();
		const inner = evaluateCellCommand(script, { ...ctx, depth: ctx.depth + 1 });
		if (inner) return inner;
	}
	if (index >= tokens.length) return null;

	const rawCmd = tokens[index];
	const cmd = commandBasename(rawCmd);
	const rest = tokens.slice(index + 1);

	// PowerShell `[Environment]::SetEnvironmentVariable(...)` tampering
	if (
		/setenvironmentvariable/iu.test(rawCmd) ||
		rest.some((t) => /setenvironmentvariable/iu.test(t))
	) {
		const joined = [rawCmd, ...rest].join(' ');
		for (const name of PROTECTED_ENV_VARS) {
			if (new RegExp(`\\b${name}\\b`, 'iu').test(joined)) {
				return {
					code: 'CELL_TOKEN_TAMPER',
					reason: `Refused in factory cell: modifying ${name} via SetEnvironmentVariable is not allowed. Cells keep their read-only token in GH_TOKEN and route GitHub writes through the factory gateway MCP commands.`,
				};
			}
		}
	}

	// PowerShell `Remove-Item Env:GH_TOKEN` / `Set-Item Env:GH_TOKEN` / `Clear-Item Env:GH_TOKEN`
	if (PS_ENV_DELETE_CMDS.has(cmd)) {
		for (const arg of rest) {
			const m = arg.match(/^env:[/\\]?([A-Za-z_][A-Za-z0-9_]*)$/iu);
			if (m && isProtectedVarName(m[1])) {
				return {
					code: 'CELL_TOKEN_TAMPER',
					reason: `Refused in factory cell: \`${rawCmd} ${arg}\` is not allowed. Cells keep their read-only token in GH_TOKEN and route GitHub writes through the factory gateway MCP commands.`,
				};
			}
		}
	}

	// POSIX variable builtins: unset, export, declare, typeset, local, readonly, read
	if (VAR_MUTATION_BUILTINS.has(cmd)) {
		for (let j = 0; j < rest.length; j++) {
			const arg = rest[j];
			if (arg === '--') continue;
			if (arg.startsWith('-')) {
				if (cmd === 'read' && ['-d', '-n', '-N', '-p', '-t', '-u', '-i'].includes(arg)) j++;
				continue;
			}
			const name = arg.split('=')[0].replace(/\[.*\]$/u, '');
			if (isProtectedVarName(name)) {
				return {
					code: 'CELL_TOKEN_TAMPER',
					reason: `Refused in factory cell: \`${cmd} ${name}\` is not allowed. Cells keep their read-only token in GH_TOKEN and route GitHub writes through the factory gateway MCP commands.`,
				};
			}
		}
		return null;
	}

	if (cmd === 'eval') {
		if (ctx.depth >= MAX_NESTED_DEPTH) return depthExceededVerdict();
		const joined = rest.join(' ');
		return joined ? evaluateCellCommand(joined, { ...ctx, depth: ctx.depth + 1 }) : null;
	}

	if (cmd === 'watch') {
		if (ctx.depth >= MAX_NESTED_DEPTH) return depthExceededVerdict();
		let j = 0;
		while (j < rest.length && rest[j].startsWith('-')) {
			if (rest[j] === '--') {
				j++;
				break;
			}
			j += ['-n', '--interval'].includes(rest[j]) ? 2 : 1;
		}
		const joined = rest.slice(j).join(' ');
		return joined ? evaluateCellCommand(joined, { ...ctx, depth: ctx.depth + 1 }) : null;
	}

	if (cmd === 'find') {
		for (let j = 0; j < rest.length; j++) {
			if (['-exec', '-execdir', '-ok', '-okdir'].includes(rest[j])) {
				const subTokens = [];
				for (let k = j + 1; k < rest.length; k++) {
					if (rest[k] === ';' || rest[k] === '+') break;
					subTokens.push(rest[k]);
				}
				if (subTokens.length > 0) {
					const verdict = checkSegment(subTokens, ctx);
					if (verdict) return verdict;
				}
			}
		}
		return null;
	}

	if (cmd === 'xargs') {
		let j = 0;
		while (j < rest.length && rest[j].startsWith('-')) {
			if (rest[j] === '--') {
				j++;
				break;
			}
			j += ['-I', '-J', '-L', '-n', '-P', '-s', '-d', '-E'].includes(rest[j]) ? 2 : 1;
		}
		return j < rest.length ? checkSegment(rest.slice(j), ctx) : null;
	}

	if (NESTED_SHELLS.has(cmd) || WINDOWS_SHELLS.has(cmd)) {
		for (let j = 0; j < rest.length; j++) {
			const arg = rest[j];
			const lower = arg.toLowerCase();
			if (NESTED_SHELLS.has(cmd) && /^-[a-zA-Z]*c$/u.test(arg)) {
				let k = j + 1;
				if (rest[k] === '--') k++;
				if (rest[k]) {
					if (ctx.depth >= MAX_NESTED_DEPTH) return depthExceededVerdict();
					return evaluateCellCommand(rest[k], { ...ctx, depth: ctx.depth + 1 });
				}
				break;
			}
			if (WINDOWS_SHELLS.has(cmd) && (lower === '-c' || lower === '-command' || lower === '/c')) {
				let k = j + 1;
				if (rest[k] === '--') k++;
				const script = rest.slice(k).join(' ');
				if (script) {
					if (ctx.depth >= MAX_NESTED_DEPTH) return depthExceededVerdict();
					return evaluateCellCommand(script, {
						...ctx,
						isPowerShell: cmd === 'pwsh' || cmd === 'powershell',
						depth: ctx.depth + 1,
					});
				}
				break;
			}
		}
		return null;
	}

	if (cmd === 'git') return checkGitCommand(rest);
	if (cmd === 'gh') return checkGhCommand(rest, ctx);
	return null;
}

/**
 * Evaluate a shell command string in cell mode.
 * Returns `null` when allowed, or `{ code, reason }` when refused.
 */
export function evaluateCellCommand(
	command,
	{
		hasReadOnlyToken = false,
		tokenRefusalCode,
		tokenRefusalReason,
		isPowerShell = false,
		depth = 0,
	} = {}
) {
	if (typeof command !== 'string' || !command.trim()) return null;
	if (/setenvironmentvariable\s*\(/iu.test(command)) {
		for (const name of PROTECTED_ENV_VARS) {
			if (new RegExp(`['"]${name}['"]`, 'iu').test(command)) {
				return {
					code: 'CELL_TOKEN_TAMPER',
					reason: `Refused in factory cell: modifying ${name} via SetEnvironmentVariable is not allowed. Cells keep their read-only token in GH_TOKEN and route GitHub writes through the factory gateway MCP commands.`,
				};
			}
		}
	}
	const ctx = { hasReadOnlyToken, tokenRefusalCode, tokenRefusalReason, isPowerShell, depth };

	const { segments, nested } = parseShellCommand(command, { isPowerShell });
	for (const segment of segments) {
		const verdict = checkSegment(segment, ctx);
		if (verdict) return verdict;
	}
	if (nested.length > 0) {
		if (depth >= MAX_NESTED_DEPTH) return depthExceededVerdict();
		for (const body of nested) {
			const verdict = evaluateCellCommand(body, { ...ctx, depth: depth + 1 });
			if (verdict) return verdict;
		}
	}
	return null;
}
