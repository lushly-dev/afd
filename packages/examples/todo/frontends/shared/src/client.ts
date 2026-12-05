/**
 * @fileoverview The page's connection to a to-do backend: `BrowserMcpClient`, AFD's browser client
 * on MCP Streamable HTTP at `/mcp`, which reads each command's structured `CommandResult` and says
 * when a lost answer leaves a change's outcome unknown.
 *
 * The client declares form elicitation, so when the server holds a call for a person (an agent's
 * `todo-clear`, through the approval middleware's `mcp-elicitation` relay) or asks to confirm one,
 * the question comes to the page, which shows it and answers with the person's choice.
 */

import {
	BrowserMcpClient,
	type ElicitationRequest,
	type ElicitationResponse,
} from '@lushly-dev/afd-client/browser';
import type { CommandError, CommandResult } from '@lushly-dev/afd-core';

/** Asks the person a server's question and returns their answer. */
export type AskPerson = (request: ElicitationRequest) => Promise<ElicitationResponse>;

/** A command call, as the command log records it. */
export interface CallRecord {
	id: number;
	command: string;
	input: Record<string, unknown>;
	startedAt: number;
	durationMs?: number;
	result?: CommandResult<unknown>;
}

export interface TodoClientOptions {
	/** The backend, such as `http://localhost:3100` (the page adds `/mcp`). */
	baseUrl: string;
	ask: AskPerson;
	/** Told about every call when it starts and again when it ends. */
	onCall?: (record: CallRecord) => void;
	/** The `fetch` to use; tests pass one. */
	fetch?: typeof fetch;
}

/** How long a call may wait, including for the person to answer the server's question. */
const ANSWER_TIMEOUT_MS = 10 * 60_000;

/** A connection failure as a `CommandResult`, so the page handles every outcome one way. */
function unreachable(error: unknown): CommandResult<never> {
	return {
		success: false,
		error: {
			code: 'BACKEND_UNREACHABLE',
			message: error instanceof Error ? error.message : String(error),
			suggestion:
				'Start a backend (pnpm dev:ts from packages/examples/todo, or TRANSPORT=http pnpm start in backends/typescript), then retry',
			retryable: true,
		},
	};
}

/**
 * Whether a call failed because the backend could not be reached: nothing came back, so the page
 * drops the connection and opens a new one on the next call.
 */
function lostConnection(error: CommandError | undefined): boolean {
	return (
		error?.code === 'NOT_CONNECTED' ||
		error?.code === 'CONNECTION_ERROR' ||
		(error?.code === 'OUTCOME_UNKNOWN' && error.details?.cause === 'CONNECTION_ERROR')
	);
}

/**
 * A call the backend did not answer, as `BACKEND_UNREACHABLE`. When the client could not tell
 * whether a change ran (`OUTCOME_UNKNOWN`), the page says so and keeps the client's error.
 */
function unanswered(error: CommandError): CommandResult<never> {
	const unknown = error.code === 'OUTCOME_UNKNOWN';
	return {
		success: false,
		error: {
			code: 'BACKEND_UNREACHABLE',
			message: error.message,
			suggestion: unknown
				? 'Start the backend again, then check the list before you retry: the change may have been made'
				: 'Start a backend (pnpm dev:ts from packages/examples/todo, or TRANSPORT=http pnpm start in backends/typescript), then retry',
			retryable: !unknown,
			cause: error,
		},
	};
}

export class TodoClient {
	private client: BrowserMcpClient | undefined;
	/** The connection being opened, shared by every call that needs one meanwhile. */
	private connecting: Promise<BrowserMcpClient> | undefined;
	private nextId = 1;
	/** Rises on every disconnect, so a connection that finishes opening after one is closed. */
	private generation = 0;

	private readonly options: TodoClientOptions;

	constructor(options: TodoClientOptions) {
		this.options = options;
	}

	/** Connect afresh, dropping any current connection. */
	async connect(): Promise<void> {
		this.disconnect();
		await this.clientFor();
	}

	get connected(): boolean {
		return this.client !== undefined;
	}

	/** The open connection, or the one being opened; opens one if there is none. */
	private clientFor(): Promise<BrowserMcpClient> {
		if (this.client) return Promise.resolve(this.client);
		this.connecting ??= this.open().finally(() => {
			this.connecting = undefined;
		});
		return this.connecting;
	}

	private async open(): Promise<BrowserMcpClient> {
		const generation = this.generation;
		const client = new BrowserMcpClient(`${this.options.baseUrl}/mcp`, {
			clientName: 'todo-page',
			clientVersion: '1.0.0',
			onElicitation: (request) => this.options.ask(request),
			...(this.options.fetch && { fetch: this.options.fetch }),
		});
		await client.connect();
		if (generation !== this.generation) {
			// Disconnected while this was opening: close it rather than leave it open
			client.disconnect();
			throw new Error('Disconnected while connecting');
		}
		this.client = client;
		return client;
	}

	/**
	 * Run one command and return its `CommandResult`; a connection failure is one too. `log: false`
	 * keeps a background read (the page's polling) out of the command log.
	 */
	async call<T>(
		command: string,
		input: Record<string, unknown> = {},
		options: { log?: boolean } = {}
	): Promise<CommandResult<T>> {
		const log = options.log !== false;
		const record: CallRecord = { id: this.nextId++, command, input, startedAt: Date.now() };
		if (log) this.options.onCall?.(record);
		let result: CommandResult<T>;
		let used: BrowserMcpClient | undefined;
		try {
			used = await this.clientFor();
			// A call the person makes may be held for their answer (an approval or a confirmation)
			// inside the request, so it gets minutes; a background read keeps the default 30 seconds.
			result = await used.call<T>(command, input, log ? { timeout: ANSWER_TIMEOUT_MS } : {});
			if (!result.success && lostConnection(result.error)) {
				this.drop(used);
				result = unanswered(result.error as CommandError);
			}
		} catch (error) {
			if (used) this.drop(used);
			result = unreachable(error);
		}
		const done = { ...record, durationMs: Date.now() - record.startedAt, result };
		if (log) this.options.onCall?.(done);
		return result;
	}

	/** Drop only the connection a call used; another call may already have opened a new one. */
	private drop(used: BrowserMcpClient): void {
		if (this.client === used) {
			used.disconnect();
			this.client = undefined;
		}
	}

	disconnect(): void {
		this.generation++;
		this.connecting = undefined;
		this.client?.disconnect();
		this.client = undefined;
	}
}
