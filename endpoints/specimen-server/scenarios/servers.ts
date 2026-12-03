/**
 * The two servers the Patterns scenarios call, each the built program over stdio: `specimen-mcp` for
 * `specimen-*` and `umbel-first-party` for `components-*`.
 */
import { existsSync } from 'node:fs';
import { cp, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CommandResult } from '@lushly-dev/afd-core';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { resolveCargoTargetDir } from '../../../scripts/cargo-target.mjs';
import { overrideDirectory, prepareWorkspace } from '../../../scripts/umbel-components.mjs';

const SPECIMEN = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
/** The debug build the suite's own build step makes, and no other, which could hold older code. */
const UMBEL =
	process.env.UMBEL_FIRST_PARTY ??
	join(
		resolveCargoTargetDir(fileURLToPath(new URL('../../umbel', import.meta.url))),
		'debug',
		process.platform === 'win32' ? 'umbel-first-party.exe' : 'umbel-first-party'
	);

export class Servers {
	#specimen = new Map<string, Client>();
	#umbel: Client | undefined;
	#deployments = 0;

	constructor(readonly directory: string) {}

	/** Runs a Specimen command in one project. */
	async specimen(root: string, command: string, input: object): Promise<CommandResult<unknown>> {
		let client = this.#specimen.get(root);
		if (!client) {
			client = await connect(process.execPath, [SPECIMEN, '--root', root]);
			this.#specimen.set(root, client);
		}
		return call(client, command, input);
	}

	/** Deploys exported packs to a new Umbel workspace, and serves it from now on. */
	async deploy(exported: string): Promise<void> {
		await this.#umbel?.close();
		if (!existsSync(UMBEL))
			throw new Error(
				`${UMBEL} does not exist: run \`cargo build --locked -p umbel-first-party --bin umbel-first-party\` in endpoints/umbel, or set UMBEL_FIRST_PARTY.`
			);
		const workspace = join(this.directory, `umbel-${++this.#deployments}`);
		await mkdir(workspace);
		prepareWorkspace(workspace);
		await cp(exported, overrideDirectory(workspace), { recursive: true });
		this.#umbel = await connect(UMBEL, ['serve', '--stdio', '--workspace', workspace]);
	}

	async umbel(command: string, input: object): Promise<CommandResult<unknown>> {
		if (!this.#umbel) throw new Error(`${command} was called before a pack was deployed`);
		return call(this.#umbel, command, input);
	}

	async close(): Promise<void> {
		await Promise.all([...this.#specimen.values(), this.#umbel].map((client) => client?.close()));
	}
}

/** The SDK passes a server only a few variables; Specimen reads its host and Chromium settings from more. */
const inherited = Object.fromEntries(
	Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)
);

async function connect(command: string, args: string[]): Promise<Client> {
	const client = new Client({ name: 'patterns-scenarios', version: '1.0.0' });
	await client.connect(
		new StdioClientTransport({ command, args, env: inherited, stderr: 'inherit' })
	);
	return client;
}

/** Calls a command as an agent does, through `afd-call`, and returns its result. */
async function call(
	client: Client,
	command: string,
	input: object
): Promise<CommandResult<unknown>> {
	const result = await client.callTool(
		{ name: 'afd-call', arguments: { command, input } },
		undefined,
		{ timeout: 180_000 }
	);
	const [content] = result.content as { type: string; text?: string }[];
	if (content?.type !== 'text' || content.text === undefined)
		throw new Error(`${command} answered with no text`);
	return JSON.parse(content.text) as CommandResult<unknown>;
}
