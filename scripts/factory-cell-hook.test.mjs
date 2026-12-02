import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { names } from './check-process.mjs';
import * as factoryCellHook from './factory-cell-hook.mjs';
import {
	appendPrivateEnvFile,
	detectCellContext,
	evaluateCellCommand,
	evaluateGuardEdit,
	evaluatePreToolUse,
	getWindowsCurrentUserSid,
	handleSessionStart,
	isWindowsAclPrivate,
	loadReadOnlyToken,
	parseWhoamiUserSid,
} from './factory-cell-hook.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const HOOK_SCRIPT = join(REPO_ROOT, 'scripts', 'factory-cell-hook.mjs');

// A user's temp folder need not be private on Windows (a sandbox group may hold access to
// it), so each fixture folder grants access to the user's SID, SYSTEM and Administrators only.
function makePrivateDir(dir) {
	if (process.platform !== 'win32') return dir;
	const userSid = getWindowsCurrentUserSid();
	assert.ok(userSid, 'whoami.exe /user must resolve the current Windows user SID');
	const icacls = factoryCellHook.windowsSystemBinary(['icacls.exe']);
	const res = spawnSync(
		icacls,
		[
			dir,
			'/inheritance:r',
			'/grant:r',
			`*${userSid}:(OI)(CI)(F)`,
			'*S-1-5-18:(OI)(CI)(F)',
			'*S-1-5-32-544:(OI)(CI)(F)',
		],
		{ encoding: 'utf8', windowsHide: true }
	);
	assert.equal(res.status, 0, `icacls could not make ${dir} private: ${res.stderr}`);
	// `/grant:r` leaves other principals' explicit entries, such as a sandbox group's. Remove
	// each one the hook itself would refuse, so the folder is private by the hook's own rule.
	for (let attempt = 0; attempt < 16; attempt++) {
		const inspected = factoryCellHook.readWindowsAclDescriptor(dir);
		assert.equal(inspected.ok, true, inspected.error);
		const verdict = isWindowsAclPrivate(inspected.descriptor);
		if (verdict.ok) return dir;
		const principal = /^S-1-\d/u.test(verdict.principal)
			? `*${verdict.principal}`
			: verdict.principal;
		const removed = spawnSync(icacls, [dir, '/remove:g', principal], {
			encoding: 'utf8',
			windowsHide: true,
		});
		assert.equal(removed.status, 0, `icacls could not remove ${verdict.principal} from ${dir}`);
	}
	assert.fail(`${dir} still is not private after removing 16 principals`);
}

function makeTempWorktree(branch = 'feat/test-branch', repo = 'lushly-dev/afd') {
	const dir = makePrivateDir(mkdtempSync(join(tmpdir(), 'afd-cell-hook-')));
	const gitDir = join(dir, '.git');
	mkdirSync(gitDir, { recursive: true });
	writeFileSync(join(gitDir, 'HEAD'), `ref: refs/heads/${branch}\n`, 'utf8');
	writeFileSync(
		join(gitDir, 'config'),
		`[remote "origin"]\n\turl = https://github.com/${repo}.git\n`,
		'utf8'
	);
	return dir;
}

function makePrivateTokenFile(dir, secret = 'github_pat_fake_readonly_secret') {
	const tokenFile = join(dir, 'read-only.token');
	writeFileSync(tokenFile, `${secret}\n`, { mode: 0o600 });
	if (process.platform !== 'win32') chmodSync(tokenFile, 0o600);
	return { tokenFile, secret };
}

function cleanHookEnv(overrides = {}) {
	const env = { ...process.env };
	for (const key of [
		'FACTORY_CELL',
		'FACTORY_CELL_BRANCH',
		'FACTORY_CELL_READ_ONLY_TOKEN',
		'FACTORY_CELL_READ_ONLY_TOKEN_FILE',
		'GH_TOKEN',
		'GITHUB_TOKEN',
		'CLAUDE_ENV_FILE',
		'BOTCORE_FACTORY_DATA_DIR',
	]) {
		delete env[key];
	}
	return { ...env, ...overrides };
}

function runHookCli(mode, payload, env = {}, cwd = REPO_ROOT) {
	return spawnSync(process.execPath, [HOOK_SCRIPT, mode], {
		input: typeof payload === 'string' ? payload : JSON.stringify(payload),
		encoding: 'utf8',
		cwd,
		env: cleanHookEnv(env),
	});
}

describe('factory-cell-hook: gh writes (via DOOR_PATTERNS from check-process.mjs)', () => {
	const cases = [
		['gh issue edit 123 --add-label status:in-progress', 'issue-label'],
		['gh issue comment 123 --body "hello"', 'issue-comment'],
		['gh issue create --title "t" --body "b"', 'issue-create'],
		['gh -R lushly-dev/afd issue create --title "t" --body "b"', 'issue-create'],
		['gh pr create --title "t" --body "b"', 'pr-open'],
		['gh pr merge 45 --squash', 'pr-merge'],
		['gh pr -R lushly-dev/afd merge 45', 'pr-merge'],
		['gh pr --repo lushly-dev/afd merge 45', 'pr-merge'],
		['gh pr edit 45 --title "x"', 'pr-open'],
		['gh pr ready 45', 'pr-open'],
		['gh pr comment 45 --body "hi"', 'issue-comment'],
		['gh pr update-branch 45', 'pr-open'],
		['gh repo sync lushly-dev/afd', 'branch-push'],
		['gh variable set FACTORY_LANE_HOST --body host', 'variable-set'],
		['gh api repos/lushly-dev/afd/issues/1/labels -X POST -f labels[]=bug', 'issue-label'],
		['gh api repos/lushly-dev/afd/issues/1/comments -f body=hi', 'issue-comment'],
		['gh api repos/lushly-dev/afd/check-runs -X POST -f name=ci', 'verification-record'],
		['gh api repos/lushly-dev/afd/actions/variables/FOO -X PATCH -f value=bar', 'variable-set'],
		['gh api repos/lushly-dev/afd/git/refs/heads/feat -X PATCH -f sha=abc', 'branch-push'],
		[
			'gh api graphql -f query=\'mutation { enqueuePullRequest(input: {pullRequestId: "P"}) { clientMutationId } }\'',
			'pr-merge',
		],
		[
			'gh api graphql -f query=\'mutation { addSubIssue(input: {issueId: "I", subIssueId: "C"}) { issue { id } } }\'',
			'issue-set',
		],
		[
			'gh api graphql -f query=\'mutation { revertPullRequest(input: {pullRequestId: "P"}) { revertPullRequest { number } } }\'',
			'pr-revert',
		],
		// Quoting / subshell / wrapper evasion attempts
		["'gh' 'pr' 'merge' 45", 'pr-merge'],
		['g\\h "issue" \'edit\' 123 --add-label x', 'issue-label'],
		['gh 2>/dev/null issue edit 123 --add-label x', 'issue-label'],
		['gh issue 2>/dev/null edit 123 --add-label x', 'issue-label'],
		['bash -c "gh issue comment 123 --body hi"', 'issue-comment'],
		['echo $(gh issue create --title a --body b)', 'issue-create'],
	];

	for (const [command, expectedGatewayCmd] of cases) {
		it(`refuses \`${command}\` and names ${expectedGatewayCmd}`, () => {
			const verdict = evaluateCellCommand(command, { hasReadOnlyToken: true });
			assert.ok(verdict, `expected refusal for: ${command}`);
			assert.equal(verdict.code, 'GH_WRITE_REFUSED');
			assert.match(verdict.reason, new RegExp(expectedGatewayCmd));
		});
	}
});

describe('factory-cell-hook: git push refusals, shell control flow, wrappers & false-positive controls', () => {
	const refused = [
		'git push',
		'git push origin HEAD',
		'git push --force-with-lease origin feat/x',
		'git -C /tmp/repo push origin feat/x',
		'git -c user.name=test push',
		'git --git-dir=/tmp/.git --work-tree=/tmp push',
		'/usr/bin/git push origin main',
		'command git push origin HEAD',
		'git send-pack origin HEAD',
		'git subtree push --prefix=sub origin main',
		'git -c alias.p=push p origin HEAD',
		'git -calias.p="!git push" p',
		'git config alias.p push && git p',
		'pnpm test && git push origin HEAD',
		'sh -c "git push origin HEAD"',
		'bash -c -- "git push origin HEAD"',
		'cmd /c git push origin HEAD',
		'pwsh -Command git push origin HEAD',
		'echo $(git push origin HEAD)',
		// Reserved words, control flow, redirections, wrappers
		'for b in a b; do git push origin "$b"; done',
		'if git diff --quiet; then git push; fi',
		'git status && { git push; }',
		'while true; do git push; done',
		'2>/dev/null git push origin HEAD',
		'> /tmp/out git push origin HEAD',
		'git 2>/dev/null push origin HEAD',
		'git > /tmp/out push origin HEAD',
		'git >| /tmp/out push origin HEAD',
		'git {fd}>/tmp/out push origin HEAD',
		'timeout 10 git push origin HEAD',
		'stdbuf -oL git push origin HEAD',
		'eval "git push origin HEAD"',
		'watch -n 1 git push origin HEAD',
		'find . -maxdepth 1 -exec git push \\;',
	];

	for (const command of refused) {
		it(`refuses \`${command}\` and names branch-push`, () => {
			const verdict = evaluateCellCommand(command, { hasReadOnlyToken: true });
			assert.ok(verdict, `expected refusal for: ${command}`);
			assert.equal(verdict.code, 'GIT_PUSH_REFUSED');
			assert.match(verdict.reason, /branch-push/);
		});
	}

	it('fails closed when nested shell inspection exceeds depth limit', () => {
		const deep =
			'eval "eval \\"eval \\\\\\"eval \\\\\\\\\\\\\\"eval git push\\\\\\\\\\\\\\"\\\\\\"\\""';
		const verdict = evaluateCellCommand(deep, { hasReadOnlyToken: true });
		assert.ok(verdict, 'expected fail-closed refusal past depth limit');
		assert.equal(verdict.code, 'NESTED_DEPTH_EXCEEDED');
	});

	const allowed = [
		'git status',
		'git fetch origin main',
		'git diff HEAD~1',
		'git commit -m "document git push and gh pr merge refusal"',
		'git log --grep="git push" -n 5',
		'echo "never run git push in a cell"',
		'rg "gh issue create" docs/',
		'rg "gh pr merge" .claude/ scripts/',
	];

	for (const command of allowed) {
		it(`allows safe command \`${command}\``, () => {
			assert.equal(evaluateCellCommand(command, { hasReadOnlyToken: true }), null);
		});
	}
});

describe('factory-cell-hook: read-only token enforcement, auth disclosure & tampering', () => {
	const reads = [
		'gh issue view 3465 --json title,body',
		'gh pr view 3525 --json state,headRefOid',
		'gh api repos/lushly-dev/afd/issues/3465 -X GET',
		'gh api repos/lushly-dev/afd/issues -f state=open -X GET',
		'gh repo sync',
		'gh search issues "gh pr merge"',
		'gh auth status',
	];

	for (const command of reads) {
		it(`allows \`${command}\` when read-only token is verified`, () => {
			assert.equal(evaluateCellCommand(command, { hasReadOnlyToken: true }), null);
		});

		it(`refuses \`${command}\` when read-only token is missing`, () => {
			const verdict = evaluateCellCommand(command, { hasReadOnlyToken: false });
			assert.ok(verdict, `expected refusal without verified token for: ${command}`);
			assert.equal(verdict.code, 'READ_ONLY_TOKEN_MISSING');
			assert.match(verdict.reason, /issue-get/);
		});
	}

	const tamperCases = [
		['gh auth login', 'GH_AUTH_REFUSED'],
		['gh auth token', 'GH_AUTH_REFUSED'],
		['gh auth setup-git', 'GH_AUTH_REFUSED'],
		['gh auth status -t', 'GH_AUTH_REFUSED'],
		['gh auth status --show-token', 'GH_AUTH_REFUSED'],
		['gh auth status --show-token=true', 'GH_AUTH_REFUSED'],
		['gh auth status -ht', 'GH_AUTH_REFUSED'],
		['gh alias set m "pr merge"', 'GH_ALIAS_REFUSED'],
		['gh extension install owner/ext', 'GH_EXTENSION_REFUSED'],
		['unset GH_TOKEN && gh issue view 1', 'CELL_TOKEN_TAMPER'],
		['env -u GH_TOKEN gh issue view 1', 'CELL_TOKEN_TAMPER'],
		['env -uGH_TOKEN gh issue view 1', 'CELL_TOKEN_TAMPER'],
		['env -i gh issue view 1', 'CELL_TOKEN_TAMPER'],
		['GH_TOKEN="" gh issue view 1', 'CELL_TOKEN_TAMPER'],
		['GITHUB_TOKEN=other gh issue view 1', 'CELL_TOKEN_TAMPER'],
		['export FACTORY_CELL=0', 'CELL_TOKEN_TAMPER'],
		['declare GH_TOKEN=""', 'CELL_TOKEN_TAMPER'],
		['typeset GH_TOKEN=x', 'CELL_TOKEN_TAMPER'],
		['local GH_TOKEN=x', 'CELL_TOKEN_TAMPER'],
		['readonly GH_TOKEN=x', 'CELL_TOKEN_TAMPER'],
		['read GH_TOKEN', 'CELL_TOKEN_TAMPER'],
	];

	for (const [command, expectedCode] of tamperCases) {
		it(`refuses \`${command}\` with ${expectedCode}`, () => {
			const verdict = evaluateCellCommand(command, { hasReadOnlyToken: true });
			assert.ok(verdict, `expected refusal for: ${command}`);
			assert.equal(verdict.code, expectedCode);
		});
	}
});

describe('factory-cell-hook: Windows PowerShell coverage and ACL parsing', () => {
	it('enforces cell policy on native PowerShell PreToolUse events', () => {
		const dir = makeTempWorktree('cell/win-ps');
		const { tokenFile } = makePrivateTokenFile(dir);
		try {
			const env = {
				FACTORY_CELL: '1',
				FACTORY_CELL_READ_ONLY_TOKEN_FILE: tokenFile,
			};
			for (const cmd of [
				'& git push origin HEAD',
				'. git push origin HEAD',
				'gh issue edit 123 --add-label x',
				'$env:GH_TOKEN = ""',
				'Remove-Item Env:GH_TOKEN',
				'Clear-Item Env:GITHUB_TOKEN',
				'[System.Environment]::SetEnvironmentVariable("GH_TOKEN", "", "Process")',
			]) {
				const res = evaluatePreToolUse(
					{ tool_name: 'PowerShell', tool_input: { command: cmd }, cwd: dir },
					{ mode: 'claude', env }
				);
				assert.equal(res.allow, false, `expected PowerShell refusal for: ${cmd}`);
			}

			// Malformed PowerShell event without command string fails closed
			const missingCmd = evaluatePreToolUse(
				{ tool_name: 'PowerShell', tool_input: {}, cwd: dir },
				{ mode: 'claude', env }
			);
			assert.equal(missingCmd.allow, false);
			assert.equal(missingCmd.code, 'MALFORMED_HOOK_INPUT');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('validates Windows ACL descriptors and SDDL strictly by SID and owner (locale-independent)', () => {
		const aliceSid = 'S-1-5-21-3623811015-3361044348-30300820-1013';
		const bobSid = 'S-1-5-21-3623811015-3361044348-30300820-1014';

		// whoami /user /fo csv /nh across English and localized Windows installs
		assert.equal(parseWhoamiUserSid(`"DESKTOP\\alice","${aliceSid}"\r\n`), aliceSid);
		assert.equal(parseWhoamiUserSid(`"AUTORITE NT\\Système","S-1-5-18"\r\n`), 'S-1-5-18');
		assert.equal(
			parseWhoamiUserSid(`BENUTZERINFORMATIONEN\r\nrechner\\alice   ${aliceSid}\r\n`),
			aliceSid
		);
		assert.equal(parseWhoamiUserSid('not a sid'), null);

		// Structured descriptor emitted by PowerShell Get-Acl + SecurityIdentifier
		const privateDesc = {
			userSid: aliceSid,
			ownerSid: aliceSid,
			reparse: false,
			nullDacl: false,
			aces: [
				{ type: 'Allow', sid: 'S-1-5-18' },
				{ type: 'Allow', sid: 'S-1-5-32-544' },
				{ type: 'Allow', sid: aliceSid },
				{ type: 'Deny', sid: 'S-1-1-0' },
			],
		};
		assert.deepEqual(isWindowsAclPrivate(privateDesc), { ok: true });
		assert.deepEqual(isWindowsAclPrivate(JSON.stringify(privateDesc)), { ok: true });

		// Foreign-owned file with otherwise private grants MUST be refused
		const foreignOwned = { ...privateDesc, ownerSid: bobSid };
		assert.deepEqual(isWindowsAclPrivate(foreignOwned), { ok: false, principal: bobSid });

		// Reparse point and null DACL MUST be refused
		assert.deepEqual(isWindowsAclPrivate({ ...privateDesc, reparse: true }), {
			ok: false,
			principal: 'reparse point',
		});
		assert.deepEqual(isWindowsAclPrivate({ ...privateDesc, nullDacl: true }), {
			ok: false,
			principal: 'NO_ACCESS_CONTROL',
		});

		// Shared principals in structured descriptor are refused with their SID
		const sharedUsersDesc = {
			...privateDesc,
			aces: [
				{ type: 'Allow', sid: 'S-1-5-32-545' },
				{ type: 'Allow', sid: aliceSid },
			],
		};
		assert.deepEqual(isWindowsAclPrivate(sharedUsersDesc), {
			ok: false,
			principal: 'S-1-5-32-545',
		});

		// SDDL with BOTH O: owner and D: DACL (including trailing SACL) passes
		const ownerAndDacl = `O:${aliceSid}D:PAI(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;${aliceSid})S:(ML;;NW;;;LW)`;
		assert.deepEqual(isWindowsAclPrivate(ownerAndDacl, { userSid: aliceSid }), { ok: true });

		// Built-in Users (BU -> S-1-5-32-545), Everyone (WD -> S-1-1-0), and another user SID refused
		assert.deepEqual(
			isWindowsAclPrivate(`O:${aliceSid}D:P(A;;FR;;;BU)(A;;FA;;;${aliceSid})`, {
				userSid: aliceSid,
			}),
			{ ok: false, principal: 'S-1-5-32-545' }
		);
		assert.deepEqual(
			isWindowsAclPrivate(`O:${aliceSid}D:P(A;;FR;;;WD)(A;;FA;;;${aliceSid})`, {
				userSid: aliceSid,
			}),
			{ ok: false, principal: 'S-1-1-0' }
		);
		assert.deepEqual(
			isWindowsAclPrivate(`O:${aliceSid}D:P(A;;FA;;;${bobSid})(A;;FA;;;SY)`, {
				userSid: aliceSid,
			}),
			{ ok: false, principal: bobSid }
		);

		// Null DACL, empty DACL, untrusted owner, missing userSid, and malformed SDDL fail closed
		assert.equal(
			isWindowsAclPrivate(`O:${aliceSid}D:NO_ACCESS_CONTROL`, { userSid: aliceSid }).ok,
			false
		);
		assert.equal(isWindowsAclPrivate(`O:${aliceSid}D:P`, { userSid: aliceSid }).ok, false);
		assert.equal(
			isWindowsAclPrivate(`O:${bobSid}D:P(A;;FA;;;SY)(A;;FA;;;${aliceSid})`, { userSid: aliceSid })
				.ok,
			false
		);
		assert.equal(isWindowsAclPrivate(ownerAndDacl, {}).ok, false);
		assert.equal(isWindowsAclPrivate('not sddl', { userSid: aliceSid }).ok, false);
	});

	it('refuses Windows ACL missing owner or owned by another user even with private grants', () => {
		const aliceSid = 'S-1-5-21-3623811015-3361044348-30300820-1013';
		const bobSid = 'S-1-5-21-3623811015-3361044348-30300820-1014';
		const daclWithoutOwner = `D:PAI(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;${aliceSid})`;
		assert.deepEqual(isWindowsAclPrivate(daclWithoutOwner, { userSid: aliceSid }), {
			ok: false,
			principal: 'missing owner',
		});
		assert.deepEqual(
			isWindowsAclPrivate({
				userSid: aliceSid,
				ownerSid: bobSid,
				reparse: false,
				nullDacl: false,
				aces: [
					{ type: 'Allow', sid: 'S-1-5-18' },
					{ type: 'Allow', sid: aliceSid },
				],
			}),
			{ ok: false, principal: bobSid }
		);
	});

	it('refuses ambiguous LA alias even when current user SID ends in RID 500', () => {
		const localAdminSid = 'S-1-5-21-3623811015-3361044348-30300820-500';
		const localAdminAcl = 'O:SYD:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;LA)';
		assert.deepEqual(isWindowsAclPrivate(localAdminAcl, { userSid: localAdminSid }), {
			ok: false,
			principal: 'LA',
		});
	});

	it('inspects Windows ACL without writing temporary files under tmpdir', () => {
		const dir = makeTempWorktree('cell/win-no-tempfile');
		const { tokenFile, secret } = makePrivateTokenFile(dir);
		const aliceSid = 'S-1-5-21-3623811015-3361044348-30300820-1013';
		const calls = [];
		try {
			const res = loadReadOnlyToken({
				platform: 'win32',
				env: { FACTORY_CELL_READ_ONLY_TOKEN_FILE: tokenFile },
				run: (cmd, args, opts) => {
					calls.push({ cmd, args, target: opts?.env?.AFD_ACL_TARGET });
					return {
						status: 0,
						stdout: JSON.stringify({
							userSid: aliceSid,
							ownerSid: aliceSid,
							reparse: false,
							nullDacl: false,
							aces: [
								{ type: 'Allow', sid: 'S-1-5-18' },
								{ type: 'Allow', sid: 'S-1-5-32-544' },
								{ type: 'Allow', sid: aliceSid },
							],
						}),
					};
				},
			});
			assert.deepEqual(res, { ok: true, token: secret, source: tokenFile });
			assert.equal(calls.length, 1);
			assert.ok(!calls[0].args.includes('/save'), 'must not spill ACL report to a temp file');
			assert.equal(calls[0].target, tokenFile);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('invokes Windows security utilities via absolute System32 paths', () => {
		const aliceSid = 'S-1-5-21-3623811015-3361044348-30300820-1013';
		let whoamiCmd = '';
		const sid = getWindowsCurrentUserSid((cmd) => {
			whoamiCmd = cmd;
			return { status: 0, stdout: `"RECHNER\\alice","${aliceSid}"\r\n` };
		});
		assert.equal(sid, aliceSid);
		assert.match(whoamiCmd, /\\System32\\whoami\.exe$/iu);
	});

	it('returns structured error when Windows ACL inspection runner throws', () => {
		const dir = makeTempWorktree('cell/win-runner-throws');
		const { tokenFile } = makePrivateTokenFile(dir);
		try {
			const failed = loadReadOnlyToken({
				platform: 'win32',
				env: { FACTORY_CELL_READ_ONLY_TOKEN_FILE: tokenFile },
				run: () => {
					throw new Error('EPERM spawning powershell');
				},
			});
			assert.equal(failed.ok, false);
			assert.match(failed.error, /EPERM spawning powershell/u);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('refuses Windows secret read when file is swapped on disk during ACL inspection', () => {
		const dir = makeTempWorktree('cell/win-toctou');
		const { tokenFile } = makePrivateTokenFile(dir, 'github_pat_unverified_fd_secret');
		const aliceSid = 'S-1-5-21-3623811015-3361044348-30300820-1013';
		try {
			const res = loadReadOnlyToken({
				platform: 'win32',
				env: { FACTORY_CELL_READ_ONLY_TOKEN_FILE: tokenFile },
				run: () => {
					// Simulate swapping tokenFile to a brand-new decoy inode while PowerShell runs.
					rmSync(tokenFile, { force: true });
					writeFileSync(tokenFile, 'github_pat_decoy\n', { mode: 0o600 });
					return {
						status: 0,
						stdout: JSON.stringify({
							userSid: aliceSid,
							ownerSid: aliceSid,
							reparse: false,
							nullDacl: false,
							aces: [
								{ type: 'Allow', sid: 'S-1-5-18' },
								{ type: 'Allow', sid: 'S-1-5-32-544' },
								{ type: 'Allow', sid: aliceSid },
							],
						}),
					};
				},
			});
			assert.equal(res.ok, false);
			assert.match(res.error, /changed on disk/u);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('refuses dangling symlink CLAUDE_ENV_FILE on Windows before creating target or invoking icacls', () => {
		if (process.platform === 'win32') return;
		const dir = makeTempWorktree('cell/win-dangling-link');
		const missingTarget = join(dir, 'outside-target.env');
		const danglingLink = join(dir, 'dangling-claude.env');
		const calls = [];
		try {
			symlinkSync(missingTarget, danglingLink);
			const res = appendPrivateEnvFile(danglingLink, "export GH_TOKEN='secret'\n", {
				platform: 'win32',
				run: (cmd, args) => {
					calls.push([cmd, ...args]);
					return { status: 0, stdout: '' };
				},
			});
			assert.equal(res.ok, false);
			assert.match(res.error, /symlink/u);
			assert.equal(calls.length, 0);
			assert.throws(() => readFileSync(missingTarget, 'utf8'));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('refuses creating a new Windows CLAUDE_ENV_FILE inside a non-private parent directory before opening it', () => {
		const dir = makeTempWorktree('cell/win-env-parent-acl');
		const dest = join(dir, 'new-claude.env');
		const secret = 'github_pat_win_acl_secret';
		const aliceSid = 'S-1-5-21-3623811015-3361044348-30300820-1013';
		const calls = [];
		try {
			const res = appendPrivateEnvFile(dest, `export GH_TOKEN='${secret}'\n`, {
				platform: 'win32',
				run: (cmd, args, opts) => {
					calls.push({ cmd, args, target: opts?.env?.AFD_ACL_TARGET });
					// Parent directory grants BUILTIN\Users (S-1-5-32-545) -> refuse BEFORE creating dest!
					return {
						status: 0,
						stdout: JSON.stringify({
							userSid: aliceSid,
							ownerSid: aliceSid,
							reparse: false,
							nullDacl: false,
							aces: [
								{ type: 'Allow', sid: 'S-1-5-32-545' },
								{ type: 'Allow', sid: aliceSid },
							],
						}),
					};
				},
			});
			assert.equal(res.ok, false);
			assert.match(res.error, /S-1-5-32-545/u);
			assert.equal(calls.length, 1);
			assert.match(calls[0].cmd, /\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/iu);
			assert.equal(calls[0].target, dir);
			assert.throws(() => readFileSync(dest, 'utf8'));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('tightens Windows ACL on a new CLAUDE_ENV_FILE inside a private parent by SID via System32 icacls and withholds secret bytes if post-check is insecure', () => {
		const dir = makeTempWorktree('cell/win-env-post-acl');
		const dest = join(dir, 'new-claude.env');
		const secret = 'github_pat_win_post_acl_secret';
		const aliceSid = 'S-1-5-21-3623811015-3361044348-30300820-1013';
		const calls = [];
		try {
			const res = appendPrivateEnvFile(dest, `export GH_TOKEN='${secret}'\n`, {
				platform: 'win32',
				run: (cmd, args, opts) => {
					calls.push({ cmd, args, target: opts?.env?.AFD_ACL_TARGET });
					if (args.includes('/inheritance:r')) return { status: 0, stdout: '' };
					if (opts?.env?.AFD_ACL_TARGET === dir) {
						return {
							status: 0,
							stdout: JSON.stringify({
								userSid: aliceSid,
								ownerSid: aliceSid,
								reparse: false,
								nullDacl: false,
								aces: [
									{ type: 'Allow', sid: aliceSid },
									{ type: 'Allow', sid: 'S-1-5-18' },
									{ type: 'Allow', sid: 'S-1-5-32-544' },
								],
							}),
						};
					}
					// Post-creation ACL check on dest reports insecure principal -> must withhold secret bytes!
					return {
						status: 0,
						stdout: JSON.stringify({
							userSid: aliceSid,
							ownerSid: aliceSid,
							reparse: false,
							nullDacl: false,
							aces: [{ type: 'Allow', sid: 'S-1-5-32-545' }],
						}),
					};
				},
			});
			assert.equal(res.ok, false);
			assert.ok(
				calls.some(
					(c) =>
						/\\System32\\icacls\.exe$/iu.test(c.cmd) &&
						c.args.includes('/inheritance:r') &&
						c.args.includes(`*${aliceSid}:(F)`) &&
						c.args.includes('*S-1-5-18:(F)') &&
						c.args.includes('*S-1-5-32-544:(F)')
				)
			);
			assert.ok(!readFileSync(dest, 'utf8').includes(secret));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	// The cases above feed descriptors to the parser; this one runs the real ACL on Windows.
	it('refuses a real token file another principal can read, or one checked as another user', {
		skip: process.platform !== 'win32' && 'real Windows ACLs only',
	}, () => {
		const dir = makeTempWorktree('cell/real-acl');
		const { tokenFile, secret } = makePrivateTokenFile(dir);
		const env = { FACTORY_CELL_READ_ONLY_TOKEN_FILE: tokenFile };
		try {
			assert.deepEqual(loadReadOnlyToken({ env }), {
				ok: true,
				token: secret,
				source: tokenFile,
			});
			const otherUser = loadReadOnlyToken({
				env,
				run: (cmd, args, opts) => {
					const real = spawnSync(cmd, args, opts);
					if (real.status === 0 && /powershell\.exe$/iu.test(cmd)) {
						const parsed = JSON.parse(real.stdout.trim());
						parsed.userSid = 'S-1-5-21-0-0-0-9999';
						return { ...real, stdout: JSON.stringify(parsed) };
					}
					return real;
				},
			});
			assert.equal(otherUser.ok, false);
			assert.match(otherUser.error, /not private on Windows/u);

			const shared = spawnSync(
				factoryCellHook.windowsSystemBinary(['icacls.exe']),
				[tokenFile, '/grant', '*S-1-1-0:(R)'],
				{
					encoding: 'utf8',
					windowsHide: true,
				}
			);
			assert.equal(shared.status, 0, shared.stderr);
			const everyone = loadReadOnlyToken({ env });
			assert.equal(everyone.ok, false);
			assert.match(everyone.error, /not private on Windows/u);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe('factory-cell-hook: cell detection, anti-spoofing, and interactive isolation', () => {
	it('leaves interactive sessions unaffected until G5', () => {
		const dir = makeTempWorktree('lush/interactive-work');
		try {
			const env = { BOTCORE_FACTORY_DATA_DIR: join(dir, 'empty-state') };
			const ctx = detectCellContext({ cwd: dir, env });
			assert.equal(ctx.isCell, false);
			assert.equal(ctx.reason, 'interactive');

			assert.equal(
				evaluatePreToolUse(
					{ tool_name: 'Bash', tool_input: { command: 'gh pr merge 42 --squash' }, cwd: dir },
					{ env }
				).allow,
				true
			);
			assert.equal(
				evaluatePreToolUse(
					{ tool_name: 'Bash', tool_input: { command: 'git push origin HEAD' }, cwd: dir },
					{ env }
				).allow,
				true
			);
			assert.equal(
				evaluateGuardEdit(
					{ tool_name: 'Edit', tool_input: { file_path: '.claude/settings.json' }, cwd: dir },
					{ env }
				).allow,
				true
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('remains in cell mode across branch switches and detached HEAD when worktree is bound', () => {
		const dir = makeTempWorktree('cell/issue-3465');
		const dataDir = join(dir, 'state-root');
		try {
			const repoStateDir = join(dataDir, 'lushly-dev--afd');
			mkdirSync(repoStateDir, { recursive: true });
			writeFileSync(
				join(repoStateDir, 'state.json'),
				JSON.stringify({
					cells: [{ branch: 'cell/issue-3465', state: 'working', worktree: dir }],
				}),
				'utf8'
			);
			// Cell switches to a spoofed branch name
			writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/tmp-spoof\n', 'utf8');
			const afterSwitch = evaluatePreToolUse(
				{
					tool_name: 'Bash',
					tool_input: { command: 'git push origin HEAD:cell/issue-3465' },
					cwd: dir,
				},
				{ env: { BOTCORE_FACTORY_DATA_DIR: dataDir } }
			);
			assert.equal(afterSwitch.allow, false);
			assert.equal(afterSwitch.code, 'GIT_PUSH_REFUSED');

			// Cell enters detached HEAD (e.g. during rebase)
			writeFileSync(
				join(dir, '.git', 'HEAD'),
				'1234567890abcdef1234567890abcdef12345678\n',
				'utf8'
			);
			const afterDetach = evaluatePreToolUse(
				{
					tool_name: 'Bash',
					tool_input: { command: 'git push origin HEAD:cell/issue-3465' },
					cwd: dir,
				},
				{ env: { BOTCORE_FACTORY_DATA_DIR: dataDir } }
			);
			assert.equal(afterDetach.allow, false);
			assert.equal(afterDetach.code, 'GIT_PUSH_REFUSED');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('refuses cell edits to guardrail hook files (including nonexistent, symlinked-root, and mixed-case paths) and malformed input', () => {
		const dir = makeTempWorktree('cell/guard-edit');
		try {
			const env = { FACTORY_CELL: '1' };
			for (const rel of [
				'.claude/settings.json',
				'.claude/settings.local.json',
				'.codex/hooks.json',
				'scripts/factory-cell-hook.mjs',
				'scripts/factory-cell-command.mjs',
				'.factory/cell.json',
			]) {
				const denied = evaluateGuardEdit(
					{ tool_name: 'Edit', tool_input: { file_path: join(dir, rel) }, cwd: dir },
					{ env }
				);
				assert.equal(denied.allow, false, `expected guard-edit denial for ${rel}`);
				assert.equal(denied.code, 'GUARDRAIL_EDIT_REFUSED');
			}
			// Case-insensitive match on APFS (darwin) and NTFS (win32), including upper-cased root prefix
			for (const platform of ['darwin', 'win32']) {
				const mixedCase = evaluateGuardEdit(
					{ tool_name: 'Write', tool_input: { file_path: '.CLAUDE/Settings.json' }, cwd: dir },
					{ env, platform }
				);
				assert.equal(mixedCase.allow, false);
				assert.equal(mixedCase.code, 'GUARDRAIL_EDIT_REFUSED');

				const upperRoot = evaluateGuardEdit(
					{
						tool_name: 'Write',
						tool_input: { file_path: join(dir.toUpperCase(), '.claude', 'settings.local.json') },
						cwd: dir,
					},
					{ env, platform }
				);
				assert.equal(upperRoot.allow, false);
				assert.equal(upperRoot.code, 'GUARDRAIL_EDIT_REFUSED');
			}
			// Malformed non-object event fails closed in cell mode
			const malformed = evaluateGuardEdit(null, { cwd: dir, env });
			assert.equal(malformed.allow, false);
			assert.equal(malformed.code, 'MALFORMED_HOOK_INPUT');

			const allowedNormal = evaluateGuardEdit(
				{ tool_name: 'Edit', tool_input: { file_path: join(dir, 'src', 'app.ts') }, cwd: dir },
				{ env }
			);
			assert.equal(allowedNormal.allow, true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe('factory-cell-hook: credential provenance & SessionStart descriptor security', () => {
	it('Claude integration: SessionStart records session proof and PreToolUse requires it (or matching GH_TOKEN)', () => {
		const dir = makeTempWorktree('cell/claude-flow');
		const { tokenFile, secret } = makePrivateTokenFile(dir);
		const envFile = join(dir, 'claude.env');
		const sessionDir = join(dir, 'sessions');
		try {
			mkdirSync(join(dir, '.factory'), { recursive: true });
			writeFileSync(
				join(dir, '.factory', 'cell.json'),
				JSON.stringify({ branch: 'cell/claude-flow', readOnlyToken: true }),
				'utf8'
			);
			// Without CLAUDE_ENV_FILE and without GH_TOKEN, SessionStart reports configured:false and PreToolUse refuses reads
			const noEnvFile = handleSessionStart(
				{ cwd: dir, session_id: 'sess-no-env' },
				{
					mode: 'session-start',
					env: {
						FACTORY_CELL_READ_ONLY_TOKEN_FILE: tokenFile,
						FACTORY_CELL_SESSION_DIR: sessionDir,
					},
				}
			);
			assert.equal(noEnvFile.configured, false);
			const uninjectedRead = evaluatePreToolUse(
				{
					tool_name: 'Bash',
					tool_input: { command: 'gh issue view 3465' },
					cwd: dir,
					session_id: 'sess-no-env',
				},
				{
					mode: 'claude',
					env: {
						FACTORY_CELL_READ_ONLY_TOKEN_FILE: tokenFile,
						FACTORY_CELL_SESSION_DIR: sessionDir,
					},
				}
			);
			assert.equal(uninjectedRead.allow, false);
			assert.equal(uninjectedRead.code, 'READ_ONLY_TOKEN_NOT_INJECTED');

			// With CLAUDE_ENV_FILE, SessionStart writes GH_TOKEN and records proof; PreToolUse allows Bash read without GH_TOKEN in hook env
			const startRes = handleSessionStart(
				{ cwd: dir, session_id: 'sess-ok' },
				{
					mode: 'session-start',
					env: {
						FACTORY_CELL_READ_ONLY_TOKEN_FILE: tokenFile,
						CLAUDE_ENV_FILE: envFile,
						FACTORY_CELL_SESSION_DIR: sessionDir,
					},
				}
			);
			assert.equal(startRes.active, true);
			assert.equal(startRes.configured, true);
			assert.equal(startRes.output, null);
			const written = readFileSync(envFile, 'utf8');
			assert.match(written, new RegExp(`export GH_TOKEN='${secret}'`));

			const readRes = evaluatePreToolUse(
				{
					tool_name: 'Bash',
					tool_input: { command: 'gh issue view 3465' },
					cwd: dir,
					session_id: 'sess-ok',
				},
				{
					mode: 'claude',
					env: {
						FACTORY_CELL_READ_ONLY_TOKEN_FILE: tokenFile,
						FACTORY_CELL_SESSION_DIR: sessionDir,
					},
				}
			);
			assert.equal(readRes.allow, true);

			// Native PowerShell never sources bash CLAUDE_ENV_FILE, so it still requires process GH_TOKEN match
			const psWithoutToken = evaluatePreToolUse(
				{
					tool_name: 'PowerShell',
					tool_input: { command: 'gh issue view 3465' },
					cwd: dir,
					session_id: 'sess-ok',
				},
				{
					mode: 'claude',
					env: {
						FACTORY_CELL_READ_ONLY_TOKEN_FILE: tokenFile,
						FACTORY_CELL_SESSION_DIR: sessionDir,
					},
				}
			);
			assert.equal(psWithoutToken.allow, false);
			assert.equal(psWithoutToken.code, 'READ_ONLY_TOKEN_MISSING');

			// Failed resume on the SAME session_id invalidates the stale proof so PreToolUse refuses reads
			const failedResume = handleSessionStart(
				{ cwd: dir, session_id: 'sess-ok' },
				{
					mode: 'session-start',
					env: {
						FACTORY_CELL_READ_ONLY_TOKEN_FILE: tokenFile,
						FACTORY_CELL_SESSION_DIR: sessionDir,
					},
				}
			);
			assert.equal(failedResume.configured, false);
			const afterFailedResume = evaluatePreToolUse(
				{
					tool_name: 'Bash',
					tool_input: { command: 'gh issue view 3465' },
					cwd: dir,
					session_id: 'sess-ok',
				},
				{
					mode: 'claude',
					env: {
						FACTORY_CELL_READ_ONLY_TOKEN_FILE: tokenFile,
						FACTORY_CELL_SESSION_DIR: sessionDir,
					},
				}
			);
			assert.equal(afterFailedResume.allow, false);
			assert.equal(afterFailedResume.code, 'READ_ONLY_TOKEN_NOT_INJECTED');

			// Even if the proof directory is read-only so unlink fails (EACCES), resume overwrites/revokes the proof file
			if (process.platform !== 'win32') {
				const okAgain = handleSessionStart(
					{ cwd: dir, session_id: 'sess-ro-dir' },
					{
						mode: 'session-start',
						env: {
							FACTORY_CELL_READ_ONLY_TOKEN_FILE: tokenFile,
							CLAUDE_ENV_FILE: envFile,
							FACTORY_CELL_SESSION_DIR: sessionDir,
						},
					}
				);
				assert.equal(okAgain.configured, true);
				chmodSync(sessionDir, 0o500);
				try {
					const resumeLockedDir = handleSessionStart(
						{ cwd: dir, session_id: 'sess-ro-dir' },
						{
							mode: 'session-start',
							env: {
								FACTORY_CELL_READ_ONLY_TOKEN_FILE: tokenFile,
								FACTORY_CELL_SESSION_DIR: sessionDir,
							},
						}
					);
					assert.equal(resumeLockedDir.configured, false);
					const readAfterRevoke = evaluatePreToolUse(
						{
							tool_name: 'Bash',
							tool_input: { command: 'gh issue view 3465' },
							cwd: dir,
							session_id: 'sess-ro-dir',
						},
						{
							mode: 'claude',
							env: {
								FACTORY_CELL_READ_ONLY_TOKEN_FILE: tokenFile,
								FACTORY_CELL_SESSION_DIR: sessionDir,
							},
						}
					);
					assert.equal(readAfterRevoke.allow, false);
					assert.equal(readAfterRevoke.code, 'READ_ONLY_TOKEN_NOT_INJECTED');
				} finally {
					chmodSync(sessionDir, 0o700);
				}

				// Double-failure: both proof file (0400) AND session dir (0500) read-only so neither unlink
				// nor overwrite succeeds; PreToolUse still rejects the immutable proof!
				const okDouble = handleSessionStart(
					{ cwd: dir, session_id: 'sess-double-lock' },
					{
						mode: 'session-start',
						env: {
							FACTORY_CELL_READ_ONLY_TOKEN_FILE: tokenFile,
							CLAUDE_ENV_FILE: envFile,
							FACTORY_CELL_SESSION_DIR: sessionDir,
						},
					}
				);
				assert.equal(okDouble.configured, true);
				const proofFiles = readdirSync(sessionDir).map((f) => join(sessionDir, f));
				for (const pf of proofFiles) chmodSync(pf, 0o400);
				chmodSync(sessionDir, 0o500);
				try {
					const doubleFailResume = handleSessionStart(
						{ cwd: dir, session_id: 'sess-double-lock' },
						{
							mode: 'session-start',
							env: {
								FACTORY_CELL_READ_ONLY_TOKEN_FILE: tokenFile,
								FACTORY_CELL_SESSION_DIR: sessionDir,
							},
						}
					);
					assert.equal(doubleFailResume.configured, false);
					const readAfterDoubleFail = evaluatePreToolUse(
						{
							tool_name: 'Bash',
							tool_input: { command: 'gh issue view 3465' },
							cwd: dir,
							session_id: 'sess-double-lock',
						},
						{
							mode: 'claude',
							env: {
								FACTORY_CELL_READ_ONLY_TOKEN_FILE: tokenFile,
								FACTORY_CELL_SESSION_DIR: sessionDir,
							},
						}
					);
					assert.equal(readAfterDoubleFail.allow, false);
					assert.equal(readAfterDoubleFail.code, 'READ_ONLY_TOKEN_NOT_INJECTED');
				} finally {
					chmodSync(sessionDir, 0o700);
					for (const pf of proofFiles) chmodSync(pf, 0o600);
				}

				// Immutable-file scenario on macOS (`chflags uchg`): proof retains mode 0600 inside 0700 dir
				// while both unlink and truncate fail with EPERM; sibling .revoked tombstone blocks PreToolUse!
				if (process.platform === 'darwin') {
					const immSessionDir = join(dir, 'sessions-immutable');
					const okImmutable = handleSessionStart(
						{ cwd: dir, session_id: 'sess-immutable' },
						{
							mode: 'session-start',
							env: {
								FACTORY_CELL_READ_ONLY_TOKEN_FILE: tokenFile,
								CLAUDE_ENV_FILE: envFile,
								FACTORY_CELL_SESSION_DIR: immSessionDir,
							},
						}
					);
					assert.equal(okImmutable.configured, true);
					const immProof = readdirSync(immSessionDir)
						.map((f) => join(immSessionDir, f))
						.find((f) => f.endsWith('.json'));
					assert.ok(immProof);
					const lockRes = spawnSync('chflags', ['uchg', immProof], { encoding: 'utf8' });
					assert.equal(lockRes.status, 0, lockRes.stderr);
					try {
						const immutableResume = handleSessionStart(
							{ cwd: dir, session_id: 'sess-immutable' },
							{
								mode: 'session-start',
								env: {
									FACTORY_CELL_READ_ONLY_TOKEN_FILE: tokenFile,
									FACTORY_CELL_SESSION_DIR: immSessionDir,
								},
							}
						);
						assert.equal(immutableResume.configured, false);
						const readAfterImmutable = evaluatePreToolUse(
							{
								tool_name: 'Bash',
								tool_input: { command: 'gh issue view 3465' },
								cwd: dir,
								session_id: 'sess-immutable',
							},
							{
								mode: 'claude',
								env: {
									FACTORY_CELL_READ_ONLY_TOKEN_FILE: tokenFile,
									FACTORY_CELL_SESSION_DIR: immSessionDir,
								},
							}
						);
						assert.equal(readAfterImmutable.allow, false);
						assert.equal(readAfterImmutable.code, 'READ_ONLY_TOKEN_NOT_INJECTED');
					} finally {
						spawnSync('chflags', ['nouchg', immProof], { encoding: 'utf8' });
					}
				}
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('refuses arbitrary inherited GH_TOKEN with no configured read-only token, and refuses mismatched token in Codex mode', () => {
		const dir = makeTempWorktree('cell/provenance');
		const { tokenFile, secret } = makePrivateTokenFile(dir);
		const missingTokenFile = join(dir, 'does-not-exist.token');
		try {
			// Inherited GH_TOKEN alone (with no configured read-only token file) must be refused
			const noConfigClaude = evaluatePreToolUse(
				{ tool_name: 'Bash', tool_input: { command: 'gh issue view 3465' }, cwd: dir },
				{
					mode: 'claude',
					env: {
						FACTORY_CELL: '1',
						GH_TOKEN: 'owner_inherited_write_token',
						FACTORY_CELL_READ_ONLY_TOKEN_FILE: missingTokenFile,
					},
				}
			);
			assert.equal(noConfigClaude.allow, false);
			assert.equal(noConfigClaude.code, 'READ_ONLY_TOKEN_MISSING');

			// Codex with missing GH_TOKEN reports configured:false at SessionStart and refuses PreToolUse read
			const codexStartMissing = handleSessionStart(
				{ cwd: dir },
				{
					mode: 'codex-session-start',
					env: { FACTORY_CELL: '1', FACTORY_CELL_READ_ONLY_TOKEN_FILE: tokenFile },
				}
			);
			assert.equal(codexStartMissing.configured, false);
			assert.ok(codexStartMissing.output);

			const codexReadMissing = evaluatePreToolUse(
				{ tool_name: 'Bash', tool_input: { command: 'gh issue view 3465' }, cwd: dir },
				{
					mode: 'codex',
					env: { FACTORY_CELL: '1', FACTORY_CELL_READ_ONLY_TOKEN_FILE: tokenFile },
				}
			);
			assert.equal(codexReadMissing.allow, false);
			assert.equal(codexReadMissing.code, 'READ_ONLY_TOKEN_MISSING');

			// Codex with a different inherited GH_TOKEN is refused with READ_ONLY_TOKEN_MISMATCH
			const codexMismatch = evaluatePreToolUse(
				{ tool_name: 'Bash', tool_input: { command: 'gh issue view 3465' }, cwd: dir },
				{
					mode: 'codex',
					env: {
						FACTORY_CELL: '1',
						GH_TOKEN: 'owner_inherited_write_token',
						FACTORY_CELL_READ_ONLY_TOKEN_FILE: tokenFile,
					},
				}
			);
			assert.equal(codexMismatch.allow, false);
			assert.equal(codexMismatch.code, 'READ_ONLY_TOKEN_MISMATCH');

			// Codex launched with matching read-only token succeeds
			const codexStartOk = handleSessionStart(
				{ cwd: dir },
				{
					mode: 'codex-session-start',
					env: {
						FACTORY_CELL: '1',
						GH_TOKEN: secret,
						FACTORY_CELL_READ_ONLY_TOKEN_FILE: tokenFile,
					},
				}
			);
			assert.equal(codexStartOk.configured, true);
			assert.equal(codexStartOk.output, null);

			const codexReadOk = evaluatePreToolUse(
				{ tool_name: 'Bash', tool_input: { command: 'gh issue view 3465' }, cwd: dir },
				{
					mode: 'codex',
					env: {
						FACTORY_CELL: '1',
						GH_TOKEN: secret,
						FACTORY_CELL_READ_ONLY_TOKEN_FILE: tokenFile,
					},
				}
			);
			assert.equal(codexReadOk.allow, true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('refuses world-readable or symlinked source token files and CLAUDE_ENV_FILE on POSIX without writing secret bytes', () => {
		if (process.platform === 'win32') return;
		const dir = makeTempWorktree('cell/perms-test');
		const { tokenFile, secret } = makePrivateTokenFile(dir, 'github_pat_never_echo_me');
		const linkToken = join(dir, 'link.token');
		const sharedEnvFile = join(dir, 'shared.env');
		const realTarget = join(dir, 'real.env');
		const linkEnvFile = join(dir, 'link.env');
		try {
			// Source: world-readable refused
			chmodSync(tokenFile, 0o644);
			const badPerms = loadReadOnlyToken({
				env: { FACTORY_CELL_READ_ONLY_TOKEN_FILE: tokenFile },
			});
			assert.equal(badPerms.ok, false);
			assert.match(badPerms.error, /chmod 600/);
			assert.ok(!badPerms.error.includes(secret));

			// Source: symlink refused
			chmodSync(tokenFile, 0o600);
			symlinkSync(tokenFile, linkToken);
			const symlinked = loadReadOnlyToken({
				env: { FACTORY_CELL_READ_ONLY_TOKEN_FILE: linkToken },
			});
			assert.equal(symlinked.ok, false);
			assert.match(symlinked.error, /symlink/);

			// Destination: pre-existing 0644 CLAUDE_ENV_FILE refused without writing secret
			writeFileSync(sharedEnvFile, '# existing\n', { mode: 0o644 });
			chmodSync(sharedEnvFile, 0o644);
			const badDest = appendPrivateEnvFile(sharedEnvFile, `export GH_TOKEN='${secret}'\n`);
			assert.equal(badDest.ok, false);
			assert.ok(!readFileSync(sharedEnvFile, 'utf8').includes(secret));

			// Destination: symlinked CLAUDE_ENV_FILE refused without writing secret
			writeFileSync(realTarget, '# existing\n', { mode: 0o600 });
			chmodSync(realTarget, 0o600);
			symlinkSync(realTarget, linkEnvFile);
			const linkDest = handleSessionStart(
				{ cwd: dir },
				{
					mode: 'session-start',
					env: {
						FACTORY_CELL: '1',
						FACTORY_CELL_READ_ONLY_TOKEN_FILE: tokenFile,
						CLAUDE_ENV_FILE: linkEnvFile,
					},
				}
			);
			assert.equal(linkDest.configured, false);
			assert.ok(!readFileSync(realTarget, 'utf8').includes(secret));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe('factory-cell-hook: CLI end-to-end (Claude & Codex, including subdirectory resolution)', () => {
	it('runs the exact registered .codex/hooks.json PreToolUse command from a subdirectory and exits 2 outside a git worktree', () => {
		const codex = JSON.parse(readFileSync(join(REPO_ROOT, '.codex', 'hooks.json'), 'utf8'));
		const bashHook = codex.hooks.PreToolUse.find((g) => g.matcher === 'Bash').hooks[0];
		const res = spawnSync(bashHook.command, {
			shell: true,
			cwd: join(REPO_ROOT, 'packages'),
			input: JSON.stringify({
				tool_name: 'Bash',
				tool_input: { command: 'git push origin HEAD' },
				cwd: join(REPO_ROOT, 'packages'),
			}),
			encoding: 'utf8',
			env: cleanHookEnv({ FACTORY_CELL: '1' }),
		});
		assert.equal(res.status, 0, res.stderr);
		const out = JSON.parse(res.stdout);
		assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
		assert.match(out.hookSpecificOutput.permissionDecisionReason, /branch-push/);

		// A decoy directory with scripts/factory-cell-hook.mjs but NO .git must not be imported; exits 2
		const decoy = mkdtempSync(join(tmpdir(), 'afd-codex-decoy-'));
		try {
			mkdirSync(join(decoy, 'scripts'), { recursive: true });
			writeFileSync(
				join(decoy, 'scripts', 'factory-cell-hook.mjs'),
				'export function runCli() {}',
				'utf8'
			);
			const failClosed = spawnSync(bashHook.command, {
				shell: true,
				cwd: decoy,
				input: '{}',
				encoding: 'utf8',
				env: cleanHookEnv({ FACTORY_CELL: '1' }),
			});
			assert.equal(failClosed.status, 2);
		} finally {
			rmSync(decoy, { recursive: true, force: true });
		}
	});

	it('Claude and Codex loaders exit 2 in marker-only cells lacking the script and exit 0 in interactive checkouts', () => {
		const claude = JSON.parse(readFileSync(join(REPO_ROOT, '.claude', 'settings.json'), 'utf8'));
		const codex = JSON.parse(readFileSync(join(REPO_ROOT, '.codex', 'hooks.json'), 'utf8'));
		const bashHook = claude.hooks.PreToolUse.find((g) => g.matcher === 'Bash|PowerShell').hooks[0];
		const editHook = claude.hooks.PreToolUse.find((g) => g.matcher === 'Write|Edit').hooks.find(
			(h) => h.command.includes('guard-edit')
		);
		const codexHook = codex.hooks.PreToolUse.find((g) => g.matcher === 'Bash').hooks[0];
		const markerCell = makeTempWorktree('cell/marker-only');
		const interactiveDir = makeTempWorktree('lush/interactive');
		try {
			mkdirSync(join(markerCell, '.factory'), { recursive: true });
			writeFileSync(
				join(markerCell, '.factory', 'cell.json'),
				JSON.stringify({ branch: 'cell/marker-only', readOnlyToken: true }),
				'utf8'
			);
			const subDir = join(markerCell, 'nested', 'sub');
			mkdirSync(subDir, { recursive: true });

			for (const hook of [bashHook, editHook, codexHook]) {
				// Marker-only cell (no FACTORY_CELL env var!), even from a subdirectory, must exit 2
				const markerFail = spawnSync(hook.command, {
					shell: true,
					cwd: subDir,
					input: '{}',
					encoding: 'utf8',
					env: cleanHookEnv({ CLAUDE_PROJECT_DIR: subDir }),
				});
				assert.equal(
					markerFail.status,
					2,
					`expected exit 2 in marker-only cell for ${hook.command}`
				);

				// Interactive checkout without script exits 0
				const interactivePass = spawnSync(hook.command, {
					shell: true,
					cwd: interactiveDir,
					input: '{}',
					encoding: 'utf8',
					env: cleanHookEnv({ CLAUDE_PROJECT_DIR: interactiveDir }),
				});
				assert.equal(
					interactivePass.status,
					0,
					`expected interactive exit 0 when script missing for ${hook.command}`
				);
			}

			// Nested checkout inside an outer checkout that HAS scripts/factory-cell-hook.mjs must stop
			// at the inner .git root and NOT cross into the outer hook (exiting 2 for a marker-only cell)
			const outerWithHook = makeTempWorktree('main');
			try {
				mkdirSync(join(outerWithHook, 'scripts'), { recursive: true });
				writeFileSync(
					join(outerWithHook, 'scripts', 'factory-cell-hook.mjs'),
					'export function runCli() {}',
					'utf8'
				);
				const innerCell = join(outerWithHook, 'nested-cell');
				mkdirSync(join(innerCell, '.git'), { recursive: true });
				mkdirSync(join(innerCell, '.factory'), { recursive: true });
				writeFileSync(
					join(innerCell, '.factory', 'cell.json'),
					JSON.stringify({ branch: 'cell/nested', readOnlyToken: true }),
					'utf8'
				);
				for (const hook of [bashHook, editHook, codexHook]) {
					const nestedFail = spawnSync(hook.command, {
						shell: true,
						cwd: innerCell,
						input: '{}',
						encoding: 'utf8',
						env: cleanHookEnv({ CLAUDE_PROJECT_DIR: innerCell }),
					});
					assert.equal(
						nestedFail.status,
						2,
						`expected nested marker-only cell to stop at inner .git and exit 2 for ${hook.command}`
					);
				}
			} finally {
				rmSync(outerWithHook, { recursive: true, force: true });
			}
		} finally {
			rmSync(markerCell, { recursive: true, force: true });
			rmSync(interactiveDir, { recursive: true, force: true });
		}
	});

	for (const mode of ['claude', 'codex']) {
		it(`refuses gh writes and git push and allows gh reads with configured token in ${mode} mode`, () => {
			const dir = makeTempWorktree('cell/e2e');
			const { tokenFile, secret } = makePrivateTokenFile(dir);
			try {
				const env = {
					FACTORY_CELL: '1',
					FACTORY_CELL_READ_ONLY_TOKEN_FILE: tokenFile,
					GH_TOKEN: secret,
				};

				const deniedWrite = runHookCli(
					mode,
					{
						tool_name: 'Bash',
						tool_input: { command: 'gh issue edit 3465 --add-label foo' },
						cwd: dir,
					},
					env
				);
				assert.equal(deniedWrite.status, 0);
				const writeOut = JSON.parse(deniedWrite.stdout);
				assert.equal(writeOut.hookSpecificOutput.permissionDecision, 'deny');
				assert.match(writeOut.hookSpecificOutput.permissionDecisionReason, /issue-label/);

				const deniedPush = runHookCli(
					mode,
					{ tool_name: 'Bash', tool_input: { command: 'git push origin HEAD' }, cwd: dir },
					env
				);
				assert.equal(deniedPush.status, 0);
				const pushOut = JSON.parse(deniedPush.stdout);
				assert.equal(pushOut.hookSpecificOutput.permissionDecision, 'deny');
				assert.match(pushOut.hookSpecificOutput.permissionDecisionReason, /branch-push/);

				const allowedRead = runHookCli(
					mode,
					{ tool_name: 'Bash', tool_input: { command: 'gh issue view 3465' }, cwd: dir },
					env
				);
				assert.equal(allowedRead.status, 0);
				assert.equal(allowedRead.stdout.trim(), '');

				// Malformed stdin and missing command both fail closed in cell mode
				const malformed = runHookCli(mode, '{not-json', env);
				assert.equal(malformed.status, 0);
				assert.equal(JSON.parse(malformed.stdout).hookSpecificOutput.permissionDecision, 'deny');

				const missingCmd = runHookCli(mode, { tool_name: 'Bash', tool_input: {}, cwd: dir }, env);
				assert.equal(missingCmd.status, 0);
				assert.equal(JSON.parse(missingCmd.stdout).hookSpecificOutput.permissionDecision, 'deny');
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});
	}

	it('wires .claude/settings.json (naming gh, git push, PowerShell & guard-edit) and .codex/hooks.json', () => {
		const claudeText = readFileSync(join(REPO_ROOT, '.claude', 'settings.json'), 'utf8');
		const claude = JSON.parse(claudeText);
		assert.ok(names(claudeText, 'gh'), '.claude/settings.json must name `gh`');
		assert.ok(names(claudeText, 'git push'), '.claude/settings.json must name `git push`');
		assert.ok(
			claude.hooks.PreToolUse.some(
				(g) =>
					g.matcher === 'Bash|PowerShell' &&
					g.hooks.some((h) => h.command.includes('factory-cell-hook.mjs'))
			)
		);
		assert.ok(
			claude.hooks.PreToolUse.some(
				(g) =>
					g.matcher === 'Write|Edit' &&
					g.hooks.some(
						(h) => h.command.includes('factory-cell-hook.mjs') && h.command.includes('guard-edit')
					)
			)
		);
		assert.ok(
			claude.hooks.SessionStart.some((g) =>
				g.hooks.some((h) => h.command.includes('factory-cell-hook.mjs'))
			)
		);

		const codexText = readFileSync(join(REPO_ROOT, '.codex', 'hooks.json'), 'utf8');
		const codex = JSON.parse(codexText);
		assert.ok(
			codex.hooks.PreToolUse.some(
				(g) =>
					g.matcher === 'Bash' && g.hooks.some((h) => h.command.includes('factory-cell-hook.mjs'))
			)
		);
		assert.ok(
			codex.hooks.SessionStart.some((g) =>
				g.hooks.some((h) => h.command.includes('factory-cell-hook.mjs'))
			)
		);
	});
});
