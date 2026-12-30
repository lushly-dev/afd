/**
 * @fileoverview The operating system's own password store (D166): Windows Credential Manager, the macOS keychain, or
 * Linux's Secret Service. Each system's own tool reads and writes it, and a key goes in by standard input and comes out
 * by standard output, never on a command line. Nothing here logs, and no error holds a key or a tool's words.
 */

import { spawn } from 'node:child_process';
import { join } from 'node:path';

export interface PasswordStore {
	/** What a person knows it by, to begin a sentence with. */
	readonly title: string;
	/** The secrets there are for `accounts`. An account with none is left out. */
	read(service: string, accounts: readonly string[]): Promise<Map<string, string>>;
	/** Keeps `secret`, in place of any that was there. */
	write(service: string, account: string, secret: string): Promise<void>;
	/** Removes it. One that is not there is removed already. */
	remove(service: string, account: string): Promise<void>;
}

/** The service and account of an entry, as the deployment's schema has them. */
export const STORE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** Printable ASCII with no space, quote or backslash: a line of each tool's input holds it as it is. */
const SECRET = /^[!#-[\]-~]{8,4096}$/;

/**
 * The longest line that macOS' `/usr/bin/security -i` takes: `readline.c` reads into 4,096 bytes. A longer one would be cut
 * off, and `-U` would put the cut key in place of a good one before anything could be read back.
 */
export const MACOS_SECURITY_LINE_MAX_BYTES = 4094;

/** What a tool answered. Nobody may log either text: one of them can hold a key. */
export interface ToolAnswer {
	readonly code: number | null;
	readonly stdout: string;
	readonly stderr: string;
}
/** Runs `program` to its end, with `input` as its whole input. */
export type RunTool = (
	program: string,
	args: string[],
	input?: string,
	env?: NodeJS.ProcessEnv
) => Promise<ToolAnswer>;

/** How long a tool may take. It can be waiting for the person to unlock the store, and meanwhile nothing else gets a key. */
const TOOL_MS = 60_000;

const runTool: RunTool = (program, args, input, env) =>
	new Promise((resolve, reject) => {
		const child = spawn(program, args, {
			stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
			windowsHide: true,
			timeout: TOOL_MS,
			...(env ? { env } : {}),
		});
		const said: Record<'stdout' | 'stderr', Buffer[]> = { stdout: [], stderr: [] };
		child.stdout?.on('data', (chunk: Buffer) => said.stdout.push(chunk));
		child.stderr?.on('data', (chunk: Buffer) => said.stderr.push(chunk));
		child.stdin?.on('error', () => {});
		child.on('error', reject);
		child.on('close', (code) =>
			resolve({
				code,
				stdout: Buffer.concat(said.stdout).toString('utf8'),
				stderr: Buffer.concat(said.stderr).toString('utf8'),
			})
		);
		child.stdin?.end(input);
	});

/**
 * Windows' `CredReadW`, `CredWriteW` and `CredDeleteW`. An entry is a generic credential of this user on this computer, its
 * target `<service>/<account>` and its secret UTF-16, as the desktop's Rust host reads it. 1168 is "not found".
 */
const WINDOWS = `$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class LoamCred {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct CREDENTIAL { public int Flags; public int Type; public string TargetName; public string Comment;
    public long LastWritten; public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist;
    public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName; }
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern bool CredWriteW(ref CREDENTIAL credential, int flags);
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern bool CredReadW(string target, int type, int flags, out IntPtr credential);
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern bool CredDeleteW(string target, int type, int flags);
  [DllImport("advapi32.dll")]
  public static extern void CredFree(IntPtr buffer);
  static void Check(bool worked) {
    int error = Marshal.GetLastWin32Error();
    if (!worked && error != 1168) { throw new System.ComponentModel.Win32Exception(error); }
  }
  public static void Write(string target, string user, string comment, string secret) {
    byte[] blob = System.Text.Encoding.Unicode.GetBytes(secret);
    IntPtr buffer = Marshal.AllocHGlobal(blob.Length);
    try {
      Marshal.Copy(blob, 0, buffer, blob.Length);
      CREDENTIAL c = new CREDENTIAL();
      c.Type = 1; c.TargetName = target; c.UserName = user; c.CredentialBlob = buffer;
      c.CredentialBlobSize = blob.Length; c.Persist = 2; c.Comment = comment;
      if (!CredWriteW(ref c, 0)) { throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error()); }
    } finally { Marshal.FreeHGlobal(buffer); }
  }
  public static string Read(string target) {
    IntPtr found;
    bool worked = CredReadW(target, 1, 0, out found);
    Check(worked);
    if (!worked) { return ""; }
    try {
      CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(found, typeof(CREDENTIAL));
      return c.CredentialBlobSize == 0 ? "" : Marshal.PtrToStringUni(c.CredentialBlob, c.CredentialBlobSize / 2);
    } finally { CredFree(found); }
  }
  public static void Remove(string target) { Check(CredDeleteW(target, 1, 0)); }
}
"@
foreach ($account in $env:LOAM_KEY_ACCOUNT.Split(' ')) {
  $target = $env:LOAM_KEY_SERVICE + '/' + $account
  switch ($env:LOAM_KEY_DO) {
    'write' { [LoamCred]::Write($target, $account, $env:LOAM_KEY_COMMENT, [Console]::In.ReadLine()) }
    'read' { [Console]::Out.WriteLine($account + ' ' + [LoamCred]::Read($target)) }
    'remove' { [LoamCred]::Remove($target) }
  }
}
`;

const failed = (what: string) => new Error(`The password store did not ${what}`);

type SystemStore = Omit<PasswordStore, 'title'>;

function windows(run: RunTool, comment: string): SystemStore {
	async function tool(what: string, service: string, accounts: readonly string[], input?: string) {
		const root = process.env.SystemRoot ?? process.env.windir;
		if (!root) throw failed(what);
		const { code, stdout } = await run(
			join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
			['-NoProfile', '-NonInteractive', '-Command', WINDOWS],
			input,
			{
				...process.env,
				LOAM_KEY_DO: what,
				LOAM_KEY_SERVICE: service,
				LOAM_KEY_ACCOUNT: accounts.join(' '),
				LOAM_KEY_COMMENT: comment,
			}
		);
		if (code !== 0) throw failed(what);
		return stdout;
	}
	return {
		async read(service, accounts) {
			const found = new Map<string, string>();
			for (const line of (await tool('read', service, accounts)).split(/\r?\n/)) {
				const [account, secret] = line.split(' ');
				if (account && secret && accounts.includes(account)) found.set(account, secret);
			}
			return found;
		},
		async write(service, account, secret) {
			await tool('write', service, [account], `${secret}\n`);
		},
		async remove(service, account) {
			await tool('remove', service, [account]);
		},
	};
}

/** `security` exits with this when the keychain has no such entry (`errSecItemNotFound`). */
const MACOS_NOT_FOUND = 44;

function macos(run: RunTool, label: string): SystemStore {
	const security = (args: string[], input?: string) => run('/usr/bin/security', args, input);
	const entry = (service: string, account: string) => ['-s', service, '-a', account];
	async function read(service: string, account: string) {
		const { code, stdout, stderr } = await security([
			'find-generic-password',
			...entry(service, account),
			'-w',
		]);
		if (code === MACOS_NOT_FOUND) return;
		if (code !== 0 || stderr.length > 0) throw failed('read');
		return stdout.replace(/\r?\n$/, '');
	}
	return {
		async read(service, accounts) {
			const found = new Map<string, string>();
			for (const account of accounts) {
				const secret = await read(service, account);
				if (secret) found.set(account, secret);
			}
			return found;
		},
		async write(service, account, secret) {
			// The names and the key hold no quote, space or backslash, so each is one quoted word.
			const line = `add-generic-password -U -s "${service}" -a "${account}" -l "${label}" -w "${secret}"\n`;
			if (Buffer.byteLength(line, 'utf8') > MACOS_SECURITY_LINE_MAX_BYTES) throw failed('write');
			// `security -i` exits with 0 whatever went wrong, so any word of its is a failure, and the key is read back.
			const written = await security(['-i'], line);
			if (written.code !== 0 || written.stderr.length > 0) throw failed('write');
			if ((await read(service, account)) !== secret) throw failed('write');
		},
		async remove(service, account) {
			const { code } = await security(['delete-generic-password', ...entry(service, account)]);
			if (code !== 0 && code !== MACOS_NOT_FOUND) throw failed('remove');
		},
	};
}

function linux(run: RunTool, label: string): SystemStore {
	const tool = (args: string[], input?: string) => run('secret-tool', args, input);
	const entry = (service: string, account: string) => ['service', service, 'account', account];
	/**
	 * `secret-tool` exits with 1 and says nothing for an entry that is not there, and also for one it can't get at: `clear`
	 * passes over a locked one, and a person can dismiss the question to unlock it. Only `search` lists those too, and exits
	 * with 0 when there are none.
	 */
	async function isMissing({ code, stderr }: ToolAnswer, service: string, account: string) {
		if (code !== 1 || stderr.length > 0) return false;
		const found = await tool(['search', '--all', ...entry(service, account)]);
		return found.code === 0 && `${found.stdout}${found.stderr}`.trim() === '';
	}
	return {
		async read(service, accounts) {
			const found = new Map<string, string>();
			for (const account of accounts) {
				const answer = await tool(['lookup', ...entry(service, account)]);
				if (answer.code === 0) {
					const secret = answer.stdout.replace(/\r?\n$/, '');
					if (secret) found.set(account, secret);
				} else if (!(await isMissing(answer, service, account))) throw failed('read');
			}
			return found;
		},
		async write(service, account, secret) {
			// It reads the secret from its input when that is no terminal, to the end.
			const named = `${label} ${service}/${account}`;
			const { code } = await tool(['store', '--label', named, ...entry(service, account)], secret);
			if (code !== 0) throw failed('write');
		},
		async remove(service, account) {
			const answer = await tool(['clear', ...entry(service, account)]);
			// It removes what is unlocked and exits with 0 for that, whatever is left.
			const looked: ToolAnswer = answer.code === 0 ? { code: 1, stdout: '', stderr: '' } : answer;
			if (!(await isMissing(looked, service, account))) throw failed('remove');
		},
	};
}

/** This computer's own store. `label` is what its entries are called where a person looks at them. */
export function systemPasswordStore(
	label = 'Loam key',
	platform: NodeJS.Platform = process.platform,
	run: RunTool = runTool
): PasswordStore {
	const store =
		platform === 'win32'
			? windows(run, label)
			: platform === 'darwin'
				? macos(run, label)
				: linux(run, label);
	const named = (...names: readonly string[]) => {
		if (!names.every((name) => STORE_NAME.test(name))) throw failed('take that name');
	};
	return {
		title:
			platform === 'win32'
				? 'Windows Credential Manager'
				: platform === 'darwin'
					? 'Your Mac’s Keychain'
					: 'This computer’s password store',
		async read(service, accounts) {
			named(service, ...accounts);
			return accounts.length === 0 ? new Map() : store.read(service, accounts);
		},
		async write(service, account, secret) {
			named(service, account);
			if (!SECRET.test(secret)) throw failed('take that key');
			await store.write(service, account, secret);
		},
		async remove(service, account) {
			named(service, account);
			await store.remove(service, account);
		},
	};
}
