import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	Client,
	StreamableHTTPClientTransport,
	type Transport,
} from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import {
	ConformanceRunner,
	HANDSHAKE_META,
	individualToolSurfaceProblems,
	selectCases,
	TOOL_LIST,
	toolListView,
	wireProblems,
	wireSchemaForTool,
} from './conformance.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKENDS = ['ts', 'py', 'rs', 'cpp', 'umbel', 'umbel-mounted'] as const;
type Backend = (typeof BACKENDS)[number];

/** Each backend's language, as `implementedBy` names it; the Umbel todo plugin is the Rust backend. */
const LANGUAGE: Record<Backend, string> = {
	ts: 'typescript',
	py: 'python',
	rs: 'rust',
	cpp: 'cpp',
	umbel: 'rust',
	'umbel-mounted': 'rust',
};

/**
 * How the runner negotiates the MCP protocol revision:
 *
 * - `legacy` (default): the 2025 `initialize` handshake, as every backend speaks today;
 * - `auto`: probe `server/discover`, fall back to `initialize` for a legacy backend;
 * - `modern`: require 2026-07-28 (stateless, per-request `_meta`) and fail otherwise.
 */
const MODES = ['legacy', 'auto', 'modern'] as const;
type Mode = (typeof MODES)[number];

function isBackend(value: string | undefined): value is Backend {
	return BACKENDS.some((backend) => backend === value);
}

function isMode(value: string | undefined): value is Mode {
	return MODES.some((mode) => mode === value);
}

function option(name: string): string | undefined {
	const index = process.argv.indexOf(name);
	return index >= 0 ? process.argv[index + 1] : undefined;
}

/** A free TCP port on 127.0.0.1. */
function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const probe = createServer();
		probe.once('error', reject);
		probe.listen(0, '127.0.0.1', () => {
			const address = probe.address();
			probe.close(() =>
				typeof address === 'object' && address
					? resolve(address.port)
					: reject(new Error('No port assigned'))
			);
		});
	});
}

/** Poll `url` until it answers 200, the process exits, or the timeout passes. */
async function waitForHealth(
	url: string,
	child: ChildProcess,
	timeoutMs: number,
	headers?: Record<string, string>
): Promise<void> {
	// A competing listener could answer /health. Umbel prints its token after binding,
	// and the Rust server announces its own listener on stdout.
	let listening = Boolean(headers);
	let output = '';
	if (!listening) {
		child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
			if (listening) return;
			output += chunk;
			listening = output.includes('Todo Rust backend listening on ');
		});
	}
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (child.exitCode !== null || child.signalCode !== null) {
			throw new Error(`The backend exited with code ${child.exitCode} before it was ready`);
		}
		try {
			if (listening && (await fetch(url, { headers })).ok) return;
		} catch {
			// Not listening yet.
		}
		await new Promise((resolve) => setTimeout(resolve, 250));
	}
	throw new Error(`The backend did not answer ${url} within ${timeoutMs / 1000}s`);
}

/** A started backend: how to reach it, and how to stop everything the runner started for it. */
interface Started {
	transport: Transport;
	stop(): Promise<void>;
}

/** Kill `child` and wait until it is gone (a process already gone is fine). */
async function kill(child: ChildProcess): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return;
	const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
	child.kill();
	const forced = setTimeout(() => child.kill('SIGKILL'), 5000);
	await exited;
	clearTimeout(forced);
}

// The probe releases the port before the child can bind. Retry only a failed
// bind of this listener, after close has drained the child's diagnostics.
async function startHttp(
	server: 'Umbel' | 'Rust',
	launch: (port: number) => Promise<ChildProcess>
) {
	for (let retries = 0; ; retries++) {
		const port = await freePort();
		const address = `127.0.0.1:${port}`;
		const child = await launch(port);
		const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
		let diagnostic = '';
		const capture = (chunk: string) => {
			diagnostic += chunk;
		};
		child.stderr?.setEncoding('utf8').on('data', capture).pipe(process.stderr, { end: false });
		const base = `http://${address}`;
		try {
			await once(child, 'spawn');
			const headers =
				server === 'Umbel' ? { Authorization: `Bearer ${await readToken(child)}` } : undefined;
			await waitForHealth(`${base}/health`, child, server === 'Umbel' ? 300_000 : 60_000, headers);
			return { child, base, headers };
		} catch (error) {
			const failed = child.exitCode !== null && child.exitCode !== 0;
			if (child.pid) await kill(child);
			await closed;
			const bind = diagnostic
				.split('\n')
				.find(
					(line) =>
						line.includes(`Binding ${address} failed:`) ||
						line.includes(`Could not listen on ${address}:`)
				);
			if (
				!failed ||
				retries >= 3 ||
				!bind ||
				!/address already in use|os error (?:48|98|10048)\)/i.test(bind)
			)
				throw error;
		} finally {
			child.stderr?.off('data', capture);
		}
	}
}

/**
 * The Rust backend's binary, which the package scripts build first (`cargo build`), in the
 * target directory cargo uses: `CARGO_TARGET_DIR`, else the backend's own `target`. Spawning it
 * directly, as for C++, keeps each session from waiting on cargo's build lock.
 */
function rustBinary(): string {
	const target = process.env.CARGO_TARGET_DIR ?? path.join(__dirname, '../backends/rust/target');
	const name = process.platform === 'win32' ? 'todo-backend-rust.exe' : 'todo-backend-rust';
	return path.join(path.resolve(target), 'debug', name);
}

/** Where cargo puts Umbel's binaries (`endpoints/umbel` is its own workspace). */
function umbelBinary(name: string): string {
	const target =
		process.env.CARGO_TARGET_DIR ?? path.join(__dirname, '../../../../endpoints/umbel/target');
	return path.join(
		path.resolve(target),
		'debug',
		process.platform === 'win32' ? `${name}.exe` : name
	);
}

/** The committed plugin directory that mounts the Rust backend over HTTP (exit run 4). */
const MOUNT_FIXTURE = path.join(
	__dirname,
	'../../../../endpoints/umbel/tests/fixtures/plugins/todo-http'
);

/**
 * Umbel serves the todo commands over Streamable HTTP behind a bearer token:
 *
 * - `umbel`: `umbel-todo`, the `umbel` command line with the todo plugin compiled in;
 * - `umbel-mounted`: the stock `umbel` binary with no plugin compiled in, which mounts the Rust
 *   backend over HTTP from `plugins/todo` in the workspace.
 *
 * Each connection gets a fresh workspace in the system temporary directory and a fresh process.
 */
async function startUmbel(
	target: 'umbel' | 'umbel-mounted',
	mode: Mode,
	extraEnv: Record<string, string>
): Promise<Started> {
	const confirmations = extraEnv.CONFIRMATIONS === 'enforce' ? 'enforce' : 'off';
	const approvals = extraEnv.APPROVALS === 'agents' ? 'mcp-elicitation' : 'off';
	// MCP 2025 form elicitation needs a stateful back channel (stdio); MCP 2026-07-28 carries
	// elicitations statelessly over Streamable HTTP. The tasks suite runs over stdio too: in auth
	// mode `none` Umbel's HTTP endpoint has one loopback principal for every caller, so it offers
	// no tasks, while stdio keeps AFD's in-memory task store, one per connection (the phase 5
	// specification's 10.2 amendment, "where tasks are shared").
	const useStdio =
		(extraEnv.APPROVALS === 'agents' && mode !== 'modern') || extraEnv.TASK_CONFORMANCE === '1';
	const workspace = await mkdtemp(path.join(tmpdir(), 'umbel-todo-conformance-'));
	const cleanups: Array<() => Promise<void>> = [
		() => rm(workspace, { recursive: true, force: true }),
	];
	const stop = async () => {
		for (const cleanup of cleanups.reverse()) await cleanup();
	};
	try {
		let plugin = '';
		if (target === 'umbel-mounted') {
			// The mount renames tools one by one, so the backend lists one tool per command. Umbel
			// enforces todo-clear's approval policy itself (todo-http/umbel-plugin.toml), so the
			// mounted backend's own approval hold is off.
			const backend = await startHttp('Rust', async (port) =>
				spawn(rustBinary(), ['server'], {
					env: {
						...process.env,
						TOOL_STRATEGY: 'individual',
						APPROVALS: 'off',
						HOST: '127.0.0.1',
						PORT: String(port),
					},
					stdio: ['ignore', 'pipe', 'pipe'],
				})
			);
			cleanups.push(() => kill(backend.child));
			await mkdir(path.join(workspace, 'plugins'));
			await cp(MOUNT_FIXTURE, path.join(workspace, 'plugins/todo'), { recursive: true });
			plugin = `\n[plugins.todo]\nsource = "plugins/todo"\nurl = "${backend.base}/mcp"\nrequired = true\n`;
		}
		const writeConfig = (port: number) =>
			writeFile(
				path.join(workspace, 'umbel.toml'),
				`config_version = 10\n\n[plugins]\nenabled = ["todo"]\n${plugin}\n[mcp]\nconfirmations = "${confirmations}"\napprovals = "${approvals}"\n\n[http]\nbind = "127.0.0.1:${port}"\n`
			);
		const bin = umbelBinary(target === 'umbel' ? 'umbel-todo' : 'umbel');
		if (useStdio) {
			await writeConfig(await freePort());
			return {
				transport: new StdioClientTransport({
					command: bin,
					args: ['--workspace', workspace, 'serve', '--stdio'],
					env: process.env as Record<string, string>,
				}),
				stop,
			};
		}
		const { child, base, headers } = await startHttp('Umbel', async (port) => {
			await writeConfig(port);
			return spawn(bin, ['--workspace', workspace, 'serve', '--http', '--print-token'], {
				stdio: ['ignore', 'pipe', 'pipe'],
			});
		});
		cleanups.push(() => kill(child));
		return {
			transport: new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
				requestInit: { headers },
			}),
			stop,
		};
	} catch (error) {
		await stop();
		throw error;
	}
}

/** The bearer token `--print-token` writes as the first line of stdout; the rest is drained. */
function readToken(child: ChildProcess): Promise<string> {
	return new Promise((resolve, reject) => {
		const stdout = child.stdout;
		if (!stdout) {
			reject(new Error('The Umbel process has no stdout'));
			return;
		}
		let buffer = '';
		let found = false;
		stdout.setEncoding('utf8');
		stdout.on('data', (chunk: string) => {
			if (found) return;
			buffer += chunk;
			const end = buffer.indexOf('\n');
			if (end >= 0) {
				found = true;
				resolve(buffer.slice(0, end).trim());
			}
		});
		child.once('exit', (code) =>
			reject(new Error(`Umbel exited with code ${code} before it printed its token`))
		);
	});
}

/** Start `target` (stdio, or HTTP for Umbel) with `extraEnv` added to its environment. */
async function startBackend(
	target: Backend,
	mode: Mode,
	extraEnv: Record<string, string>
): Promise<Started> {
	if (target === 'umbel' || target === 'umbel-mounted') {
		return startUmbel(target, mode, extraEnv);
	}
	// The todo and confirmation suites reset with a clear, which an agent's approval hold would
	// stop, so they run with APPROVALS=off, as they set CONFIRMATIONS; the approvals suite turns
	// it on.
	const env = {
		...process.env,
		APPROVALS: 'off',
		...extraEnv,
		TODO_STORE_TYPE: 'memory',
	} as Record<string, string>;
	if (target === 'ts') {
		const serverScript =
			option('--server-script') ?? path.join(__dirname, '../backends/typescript/dist/server.js');
		return {
			transport: new StdioClientTransport({
				command: 'node',
				args: [serverScript],
				env: { ...env, PORT: '3101' },
			}),
			stop: async () => {},
		};
	}
	if (target === 'py') {
		return {
			transport: new StdioClientTransport({
				command: 'uv',
				args: ['run', '--project', path.join(__dirname, '../backends/python'), 'todo-server'],
				env,
			}),
			stop: async () => {},
		};
	}
	if (target === 'rs') {
		// Built by `pnpm test:conformance:rs`.
		return {
			transport: new StdioClientTransport({ command: rustBinary(), args: ['stdio'], env }),
			stop: async () => {},
		};
	}
	if (target === 'cpp') {
		// Built by `pnpm test:conformance:cpp` (CMake); speaks MCP over stdio like ts and py.
		const executable = process.platform === 'win32' ? 'todo-server-cpp.exe' : 'todo-server-cpp';
		// A multi-config generator (Visual Studio, Xcode) puts the Release build in a `Release` folder.
		const build = path.join(__dirname, '../backends/cpp/build/release');
		const single = path.join(build, executable);
		return {
			transport: new StdioClientTransport({
				command: existsSync(single) ? single : path.join(build, 'Release', executable),
				env,
			}),
			stop: async () => {},
		};
	}
	throw new Error(`Unknown backend: ${target}`);
}

/** How a confirmation-suite client answers elicitations; `acknowledge` declares none. */
const CONFIRMATION_CLIENTS = ['acknowledge', 'accept', 'decline'] as const;
type ConfirmationClient = (typeof CONFIRMATION_CLIENTS)[number];

/**
 * The tasks suite's clients: `tasks` and `no-tasks` declare the extension or not; `tasks-accept`
 * and `tasks-decline` also declare form elicitation against a server under
 * `CONFIRMATIONS=enforce`, and answer a task's question (`input_required`) through `tasks/update`.
 */
const TASK_CLIENTS = ['tasks', 'no-tasks', 'tasks-accept', 'tasks-decline'] as const;
const TASKS_EXTENSION_ID = 'io.modelcontextprotocol/tasks';
const TASK_SENTINEL = '__afd_conformance_task__';
const PASS_THROUGH_SCHEMA = {
	'~standard': {
		version: 1,
		vendor: 'afd-conformance',
		validate: (value: unknown) => ({ value }),
	},
} as const;

interface Session {
	client: Client;
	/** The `_meta` object captured from `server/discover` (modern) or `initialize` (legacy). */
	handshakeMeta?: Record<string, unknown>;
	interceptedTasks: Map<string, Record<string, unknown>>;
	/** When each intercepted task answer arrived (`performance.now()`), by the same token. */
	taskAnsweredAt: Map<string, number>;
	/**
	 * The latest `tasks/get` answer for each task id, as it came over the wire: the SDK client's
	 * `request` result drops `resultType`, which Claude Code's client reads.
	 */
	taskGets: Map<string, Record<string, unknown>>;
	/** The first `tasks/get` answer for each task id, off the wire: usually one still `working`. */
	taskFirstGets: Map<string, Record<string, unknown>>;
	close(): Promise<void>;
}

async function connect(
	target: Backend,
	mode: Mode,
	extraEnv: Record<string, string>,
	options: {
		answer?: Exclude<ConfirmationClient, 'acknowledge'>;
		tasks?: boolean;
	} = {}
): Promise<Session> {
	const { answer, tasks } = options;
	const { transport, stop } = await startBackend(target, mode, extraEnv);
	const capabilities: Record<string, unknown> = {};
	if (answer) capabilities.elicitation = { form: {} };
	if (tasks) capabilities.extensions = { [TASKS_EXTENSION_ID]: {} };
	const client = new Client(
		{ name: 'conformance-runner', version: '1.0.0' },
		{
			capabilities: capabilities as never,
			versionNegotiation: {
				mode: mode === 'modern' ? { pin: '2026-07-28' } : mode,
			},
		}
	);
	if (answer) {
		// Accept says yes to whatever is asked: each boolean field of the form (a confirmation's
		// `confirm`, an approval's `approve`) is answered true.
		client.setRequestHandler('elicitation/create', async (request) => {
			if (answer === 'decline') return { action: 'decline' };
			const schema = (request.params as { requestedSchema?: { properties?: object } })
				.requestedSchema;
			const fields = Object.entries(schema?.properties ?? {}).filter(
				([, field]) => (field as { type?: string }).type === 'boolean'
			);
			return {
				action: 'accept',
				content: Object.fromEntries(fields.map(([name]) => [name, true])),
			};
		});
	}
	let handshakeMeta: Record<string, unknown> | undefined;
	let sdkOnMessage = transport.onmessage;
	Object.defineProperty(transport, 'onmessage', {
		configurable: true,
		enumerable: true,
		get: () => sdkOnMessage,
		set: (handler: typeof sdkOnMessage) => {
			if (!handler) {
				sdkOnMessage = handler;
				return;
			}
			sdkOnMessage = (message) => {
				const msg = message as { result?: Record<string, unknown> };
				if (
					!handshakeMeta &&
					msg &&
					typeof msg === 'object' &&
					'result' in msg &&
					msg.result &&
					typeof msg.result === 'object' &&
					msg.result._meta &&
					typeof msg.result._meta === 'object' &&
					('supportedVersions' in msg.result ||
						('protocolVersion' in msg.result && 'serverInfo' in msg.result))
				) {
					handshakeMeta = msg.result._meta as Record<string, unknown>;
				}
				handler(message);
			};
		},
	});
	try {
		await client.connect(transport);
	} catch (error) {
		await stop();
		throw error;
	}
	const interceptedTasks = new Map<string, Record<string, unknown>>();
	const taskAnsweredAt = new Map<string, number>();
	const taskGets = new Map<string, Record<string, unknown>>();
	const taskFirstGets = new Map<string, Record<string, unknown>>();
	if (tasks) {
		let seq = 0;
		const deliver = transport.onmessage;
		transport.onmessage = (message) => {
			const msg = message as { id?: string | number; result?: Record<string, unknown> };
			const answer = msg?.result;
			if (
				answer &&
				typeof answer === 'object' &&
				answer.resultType !== 'task' &&
				typeof answer.taskId === 'string' &&
				typeof answer.status === 'string'
			) {
				taskGets.set(answer.taskId, { ...answer });
				if (!taskFirstGets.has(answer.taskId)) taskFirstGets.set(answer.taskId, { ...answer });
			}
			if (
				msg &&
				typeof msg === 'object' &&
				'result' in msg &&
				msg.result &&
				typeof msg.result === 'object' &&
				msg.result.resultType === 'task'
			) {
				const token = String(++seq);
				interceptedTasks.set(token, msg.result);
				taskAnsweredAt.set(token, performance.now());
				deliver?.({
					jsonrpc: '2.0',
					id: msg.id as string | number,
					result: {
						resultType: 'complete',
						content: [],
						_meta: { [TASK_SENTINEL]: token },
					},
				} as never);
				return;
			}
			deliver?.(message);
		};
	}
	const discoverMeta = (
		client.getDiscoverResult?.() as { _meta?: Record<string, unknown> } | undefined
	)?._meta;
	if (!handshakeMeta && discoverMeta && typeof discoverMeta === 'object') {
		handshakeMeta = discoverMeta;
	}
	console.log(
		`Connected: ${client.getProtocolEra()} era, protocol ${client.getNegotiatedProtocolVersion()}.`
	);
	return {
		client,
		handshakeMeta,
		interceptedTasks,
		taskAnsweredAt,
		taskGets,
		taskFirstGets,
		async close() {
			await client.close();
			await stop();
		},
	};
}

/** Call a tool, parse its result and check the wire format and contract JSON Schema. */
function toolCaller(
	session: Session,
	taskWire?: {
		expectTaskFor?: ReadonlySet<string>;
		taskIds: string[];
		/**
		 * How the task's owner answers a question the task asks (`input_required`) through
		 * `tasks/update`: each boolean field true, or a decline. Unset: a question fails the case.
		 */
		answerInput?: 'accept' | 'decline';
	}
) {
	const { client, interceptedTasks, taskAnsweredAt, taskGets, taskFirstGets } = session;
	return async (name: string, args: unknown, meta?: Record<string, unknown>) => {
		if (name === HANDSHAKE_META) {
			return {
				success: true,
				data: {
					contract: session.handshakeMeta?.['dev.afd/contract'] ?? null,
				},
			};
		}
		if (name === TOOL_LIST) {
			console.log('Listing tools');
			const listed = await client.listTools();
			return {
				success: true,
				data: toolListView(listed.tools as Parameters<typeof toolListView>[0]),
			};
		}
		console.log(`Calling tool: ${name}`, args);
		const sentAt = performance.now();
		const raw = (await client.callTool({
			name,
			arguments: args as Record<string, unknown>,
			...(meta ? { _meta: meta } : {}),
		})) as {
			content: Array<{ text: string }>;
			isError?: boolean;
			_meta?: Record<string, unknown>;
		};
		const taskToken = raw._meta?.[TASK_SENTINEL];
		const startedAsTask = typeof taskToken === 'string';
		const shouldBeTask = taskWire?.expectTaskFor?.has(name) === true;
		if (taskWire) {
			if (shouldBeTask && !startedAsTask) {
				throw new Error(
					`Expected '${name}' to start an MCP task (resultType: 'task'), but it ran inline`
				);
			}
			if (!shouldBeTask && startedAsTask) {
				throw new Error(`Expected '${name}' to run inline, but it started an MCP task`);
			}
		}

		let result: { content: Array<{ text: string }>; isError?: boolean } = raw;
		/** The task's wire messages, which a case reads under `$task` (task-cases.json). */
		let taskView: Record<string, unknown> | undefined;
		if (startedAsTask) {
			const seed = interceptedTasks.get(taskToken);
			const answeredAt = taskAnsweredAt.get(taskToken) ?? performance.now();
			interceptedTasks.delete(taskToken);
			taskAnsweredAt.delete(taskToken);
			if (!seed || typeof seed.taskId !== 'string' || !/^[a-z2-7]{26}$/.test(seed.taskId)) {
				throw new Error(`Invalid task seed from '${name}': ${JSON.stringify(seed)}`);
			}
			if (seed.status !== 'working' || typeof seed.ttlMs !== 'number' || seed.ttlMs <= 0) {
				throw new Error(`Unexpected task seed fields from '${name}': ${JSON.stringify(seed)}`);
			}
			taskWire?.taskIds.push(seed.taskId);
			const deadline = Date.now() + 10_000;
			let settled: Record<string, unknown> | undefined;
			/** The first `tasks/get` that asked a question, with its one key and request. */
			let asked: Record<string, unknown> | undefined;
			const answered = new Set<string>();
			/** The last `tasks/get`, so a timeout says where the task stopped. */
			let last: Record<string, unknown> | undefined;
			while (Date.now() < deadline) {
				const got = (await client.request(
					{ method: 'tasks/get', params: { taskId: seed.taskId } },
					PASS_THROUGH_SCHEMA as never
				)) as Record<string, unknown>;
				last = got;
				if (got.status === 'input_required') {
					const requests = (got.inputRequests ?? {}) as Record<
						string,
						{ params?: { requestedSchema?: { properties?: object } } }
					>;
					const keys = Object.keys(requests);
					asked ??= {
						status: got.status,
						statusMessage: got.statusMessage,
						keyCount: keys.length,
						key: keys[0],
						request: keys[0] === undefined ? undefined : requests[keys[0]],
					};
					const answer = taskWire?.answerInput;
					if (!answer) {
						throw new Error(`Task ${seed.taskId} for '${name}' asked a question no case answers`);
					}
					// Answer each key once, as Claude Code does, even when a poll repeats it.
					const fresh = keys.filter((key) => !answered.has(key));
					if (fresh.length > 0) {
						const inputResponses = Object.fromEntries(
							fresh.map((key) => {
								answered.add(key);
								if (answer === 'decline') return [key, { action: 'decline' }];
								const fields = Object.entries(
									requests[key]?.params?.requestedSchema?.properties ?? {}
								).filter(([, field]) => (field as { type?: string }).type === 'boolean');
								return [
									key,
									{
										action: 'accept',
										content: Object.fromEntries(fields.map(([field]) => [field, true])),
									},
								];
							})
						);
						await client.request(
							{ method: 'tasks/update', params: { taskId: seed.taskId, inputResponses } },
							PASS_THROUGH_SCHEMA as never
						);
					}
				} else if (got.status !== 'working') {
					settled = got;
					break;
				}
				await new Promise((r) => setTimeout(r, 15));
			}
			const view = () => {
				const got = {
					answer: seed,
					firstGet: taskFirstGets.get(seed.taskId as string),
					get: taskGets.get(seed.taskId as string) ?? settled,
					answeredMs: answeredAt - sentAt,
					...(asked ? { asked } : {}),
				};
				taskGets.delete(seed.taskId as string);
				taskFirstGets.delete(seed.taskId as string);
				return got;
			};
			// A failed task has no CommandResult, only the JSON-RPC error a case reads under `$task`.
			if (settled?.status === 'failed') {
				return { success: false, $task: view() } as {
					success?: boolean;
					data?: unknown;
					error?: { message: string };
				};
			}
			if (settled?.status !== 'completed' || !settled.result) {
				throw new Error(
					settled
						? `Task ${seed.taskId} for '${name}' did not reach status 'completed': ${JSON.stringify(settled)}`
						: `Task ${seed.taskId} for '${name}' did not settle within 10 s; last status ${JSON.stringify(last?.status)}, answered keys ${JSON.stringify([...answered])}`
				);
			}
			result = settled.result as { content: Array<{ text: string }>; isError?: boolean };
			taskView = view();
		}

		const text = result.content[0]?.text;
		let parsed: unknown;
		try {
			parsed = text ? JSON.parse(text) : result;
		} catch (e) {
			console.error(`Failed to parse JSON from tool ${name}. Raw text:`, text);
			throw e;
		}
		const problems = wireProblems(parsed, result.isError === true, wireSchemaForTool(name));
		if (problems.length > 0) {
			throw new Error(`${name} broke the wire format (spec/wire): ${problems.join('; ')}`);
		}
		// Added after the wire check: `$task` is the runner's, never the server's.
		if (taskView && parsed && typeof parsed === 'object') {
			Object.assign(parsed, { $task: taskView });
		}
		return parsed as { success?: boolean; data?: unknown; error?: { message: string } };
	};
}

const SUITES = ['todo', 'protocol', 'confirmations', 'approvals', 'tasks'] as const;

/** Empty the live list without a clear, which the approvals suite's agent cannot run unasked. */
async function resetByDeleting(
	call: (name: string, args: unknown) => Promise<{ success?: boolean; data?: unknown }>
): Promise<{ success?: boolean; error?: { message: string } }> {
	const listed = await call('todo-list', { limit: 100 });
	const ids = ((listed.data as { todos?: { id: string }[] } | undefined)?.todos ?? []).map(
		(todo) => todo.id
	);
	if (ids.length === 0) return listed;
	return call('todo-delete-batch', { ids });
}
type Suite = (typeof SUITES)[number];

async function run() {
	const target = option('--backend');
	const mode = option('--mode') ?? 'legacy';
	const suite = (option('--suite') ?? 'todo') as Suite;
	if (!isBackend(target) || !isMode(mode) || !SUITES.includes(suite)) {
		console.error(
			`Usage: tsx dx/run-conformance.ts --backend <${BACKENDS.join('|')}> [--mode <${MODES.join('|')}>] [--suite <${SUITES.join('|')}>]`
		);
		process.exit(1);
	}

	console.log(`Running ${suite} conformance tests against: ${target} (protocol mode: ${mode})`);
	const results: Array<{ name: string; success: boolean; error?: string }> = [];

	if (suite === 'todo') {
		const session = await connect(target, mode, {});
		try {
			results.push(
				...(await new ConformanceRunner(toolCaller(session)).run(
					path.join(__dirname, '../spec/test-cases.json'),
					{ language: LANGUAGE[target], backend: target }
				))
			);
		} finally {
			await session.close();
		}
		if (target !== 'umbel' && target !== 'umbel-mounted') {
			const individual = await connect(target, mode, { TOOL_STRATEGY: 'individual' });
			try {
				const listed = await individual.client.listTools();
				const problems = individualToolSurfaceProblems(
					listed.tools as Parameters<typeof individualToolSurfaceProblems>[0],
					['todo-list', 'todo-get', 'todo-stats', 'todo-history'],
					[
						'todo-create',
						'todo-update',
						'todo-toggle',
						'todo-delete',
						'todo-clear',
						'todo-create-batch',
						'todo-delete-batch',
						'todo-toggle-batch',
						'todo-restore',
					]
				);
				results.push({
					name: 'tool_list_individual_readonly_and_output_schema',
					success: problems.length === 0,
					...(problems.length > 0 ? { error: problems.join('; ') } : {}),
				});
			} finally {
				await individual.close();
			}
		}
	} else if (suite === 'protocol') {
		const session = await connect(target, mode, { PROTOCOL_CONFORMANCE: '1' });
		const era =
			session.client.getNegotiatedProtocolVersion() === '2026-07-28' ? 'modern' : 'legacy';
		try {
			results.push(
				...(await new ConformanceRunner(toolCaller(session)).run(
					path.join(__dirname, '../../../../spec/protocol-conformance.json'),
					{ era, language: LANGUAGE[target], backend: target }
				))
			);
		} finally {
			await session.close();
		}
	} else if (suite === 'tasks') {
		if (mode !== 'modern') {
			throw new Error('The tasks suite requires --mode modern (MCP 2026-07-28)');
		}
		const specPath = path.join(__dirname, '../spec/task-cases.json');
		for (const kind of TASK_CLIENTS) {
			const filter = { client: kind, language: LANGUAGE[target], backend: target };
			if ((await selectCases(specPath, filter)).length === 0) {
				console.log(
					`Skipping the ${kind} client: no case in ${suite} is for ${filter.language} yet`
				);
				continue;
			}
			const asksPerson = kind === 'tasks-accept' || kind === 'tasks-decline';
			const isTasksClient = kind === 'tasks' || asksPerson;
			// TASK_CONFORMANCE adds todo-slow-task, which a case runs as a task to see the answer
			// arrive while the work is still running, todo-unserializable-task, whose task fails,
			// and todo-confirm-task, whose task asks the person under CONFIRMATIONS=enforce.
			const session = await connect(
				target,
				mode,
				asksPerson
					? { TASK_CONFORMANCE: '1', CONFIRMATIONS: 'enforce' }
					: { TASK_CONFORMANCE: '1' },
				// An inline question (the reset's own todo-clear) is accepted; the task's
				// question is answered by `answerInput` below.
				asksPerson ? { tasks: true, answer: 'accept' } : { tasks: isTasksClient }
			);
			try {
				const taskWire = {
					expectTaskFor: isTasksClient
						? new Set([
								'todo-create-batch',
								'todo-slow-task',
								'todo-unserializable-task',
								'todo-confirm-task',
							])
						: new Set<string>(),
					taskIds: [] as string[],
					...(asksPerson
						? { answerInput: kind === 'tasks-accept' ? ('accept' as const) : ('decline' as const) }
						: {}),
				};
				if (isTasksClient) {
					const serverCaps = session.client.getServerCapabilities() as {
						extensions?: Record<string, unknown>;
					};
					if (!serverCaps.extensions || !(TASKS_EXTENSION_ID in serverCaps.extensions)) {
						results.push({
							name: `Server advertises io.modelcontextprotocol/tasks capability (${kind} client)`,
							success: false,
							error: `Missing ${TASKS_EXTENSION_ID} in server/discover capabilities: ${JSON.stringify(serverCaps)}`,
						});
					} else {
						results.push({
							name: `Server advertises io.modelcontextprotocol/tasks capability (${kind} client)`,
							success: true,
						});
					}
				}
				const runner = new ConformanceRunner(
					toolCaller(session, taskWire),
					asksPerson
						? // The reset is confirm-gated under enforce: acknowledge it.
							{ reset: (call) => call('todo-clear', { all: true, confirm: true }) }
						: undefined
				);
				results.push(...(await runner.run(specPath, filter)));
				if (kind === 'tasks') {
					const lastId = taskWire.taskIds.at(-1);
					if (lastId) {
						try {
							await session.client.request(
								{ method: 'tasks/update', params: { taskId: lastId, inputResponses: {} } },
								PASS_THROUGH_SCHEMA as never
							);
							await session.client.request(
								{ method: 'tasks/cancel', params: { taskId: lastId } },
								PASS_THROUGH_SCHEMA as never
							);
							results.push({
								name: 'tasks/update and tasks/cancel acknowledge a completed task',
								success: true,
							});
						} catch (error) {
							results.push({
								name: 'tasks/update and tasks/cancel acknowledge a completed task',
								success: false,
								error: error instanceof Error ? error.message : String(error),
							});
						}
					}
					try {
						await session.client.request(
							{ method: 'tasks/get', params: { taskId: 'a'.repeat(26) } },
							PASS_THROUGH_SCHEMA as never
						);
						results.push({
							name: 'tasks/get on unknown taskId returns -32602',
							success: false,
							error: 'Expected -32602 error, got success',
						});
					} catch (error) {
						const code = (error as { code?: number }).code;
						results.push(
							code === -32602
								? { name: 'tasks/get on unknown taskId returns -32602', success: true }
								: {
										name: 'tasks/get on unknown taskId returns -32602',
										success: false,
										error: `Expected code -32602, got ${String(code)}: ${String(error)}`,
									}
						);
					}
				}
			} finally {
				await session.close();
			}
		}
		if (target === 'ts' || target === 'py' || target === 'rs') {
			// Verify post-completion retention and execution run budget across TS, Python, and Rust
			// (spec/tasks.md).
			const maxRunMs = 900;
			const retentionMs = 1200;
			const delayMs = 300;
			const session = await connect(
				target,
				mode,
				{
					TASK_CONFORMANCE: '1',
					TASK_MAX_RUN_MS: String(maxRunMs),
					TASK_RETENTION_MS: String(retentionMs),
					TASK_POLL_INTERVAL_MS: '50',
					TASK_CHECK_INTERVAL_MS: '25',
				},
				{ tasks: true }
			);
			try {
				const startSlow = async (ms: number) => {
					const raw = (await session.client.callTool({
						name: 'todo-slow-task',
						arguments: { delayMs: ms },
					})) as { _meta?: Record<string, unknown> };
					const token = raw._meta?.[TASK_SENTINEL];
					if (typeof token !== 'string') {
						throw new Error('Expected todo-slow-task to start an MCP task');
					}
					const seed = session.interceptedTasks.get(token);
					session.interceptedTasks.delete(token);
					session.taskAnsweredAt.delete(token);
					if (!seed || typeof seed.taskId !== 'string') {
						throw new Error(`Invalid task seed: ${JSON.stringify(seed)}`);
					}
					return seed;
				};
				const pollSettled = async (taskId: string) => {
					const deadline = Date.now() + 10_000;
					while (Date.now() < deadline) {
						const got = (await session.client.request(
							{ method: 'tasks/get', params: { taskId } },
							PASS_THROUGH_SCHEMA as never
						)) as Record<string, unknown>;
						if (got.status !== 'working') return got;
						await new Promise((r) => setTimeout(r, 25));
					}
					throw new Error(`Task ${taskId} did not settle in time`);
				};

				// 1. Task finishing within maxRunMs stays readable past maxRunMs until finishedAt + retentionMs.
				try {
					const startedWall = Date.now();
					const seed = await startSlow(delayMs);
					if (seed.ttlMs !== maxRunMs + retentionMs) {
						throw new Error(
							`Expected initial ttlMs=${maxRunMs + retentionMs}, got ${String(seed.ttlMs)}`
						);
					}
					const settled = await pollSettled(String(seed.taskId));
					if (settled.status !== 'completed') {
						throw new Error(`Expected completed, got ${JSON.stringify(settled)}`);
					}
					const settledRes = settled.result as {
						isError?: boolean;
						content?: Array<{ text?: string }>;
					};
					const settledBody = JSON.parse(settledRes?.content?.[0]?.text ?? '{}') as {
						success?: boolean;
						data?: { delayedMs?: number };
					};
					if (
						settledRes?.isError === true ||
						settledBody.success !== true ||
						settledBody.data?.delayedMs !== delayMs
					) {
						throw new Error(
							`Expected successful todo-slow-task result { delayedMs: ${delayMs} }, got ${JSON.stringify(settled)}`
						);
					}
					const createdAtMs = Date.parse(String(settled.createdAt));
					const finishedAtMs = Date.parse(String(settled.lastUpdatedAt));
					const expectedTtlMs =
						Math.min(maxRunMs, Math.max(0, finishedAtMs - createdAtMs)) + retentionMs;
					if (
						!Number.isFinite(createdAtMs) ||
						!Number.isFinite(finishedAtMs) ||
						settled.ttlMs !== expectedTtlMs
					) {
						throw new Error(
							`Expected exact tightened ttlMs=${expectedTtlMs} from server timestamps, got ${String(settled.ttlMs)}`
						);
					}
					// Wait past original maxRunMs (still well inside retentionMs after finish).
					const pastRunBudget = startedWall + maxRunMs + 150 - Date.now();
					if (pastRunBudget > 0) await new Promise((r) => setTimeout(r, pastRunBudget));
					const stillReadable = (await session.client.request(
						{ method: 'tasks/get', params: { taskId: String(seed.taskId) } },
						PASS_THROUGH_SCHEMA as never
					)) as Record<string, unknown>;
					if (stillReadable.status !== 'completed') {
						throw new Error(
							`Expected completed past maxRunMs, got ${JSON.stringify(stillReadable)}`
						);
					}
					// Wait past server's createdAt + settled.ttlMs and confirm -32602.
					const pastRetention = createdAtMs + expectedTtlMs + 200 - Date.now();
					if (pastRetention > 0) await new Promise((r) => setTimeout(r, pastRetention));
					let expiredCode: number | undefined;
					try {
						await session.client.request(
							{ method: 'tasks/get', params: { taskId: String(seed.taskId) } },
							PASS_THROUGH_SCHEMA as never
						);
					} catch (error) {
						expiredCode = (error as { code?: number }).code;
					}
					if (expiredCode !== -32602) {
						throw new Error(`Expected -32602 after retention elapsed, got ${String(expiredCode)}`);
					}
					results.push({
						name: 'Finished task stays readable past maxRunMs and expires after post-completion retention',
						success: true,
					});
				} catch (error) {
					results.push({
						name: 'Finished task stays readable past maxRunMs and expires after post-completion retention',
						success: false,
						error: error instanceof Error ? error.message : String(error),
					});
				}

				// 2. Working task exceeding maxRunMs stops with TIMEOUT and retains that result without widening ttlMs.
				try {
					const seed = await startSlow(3_000);
					const settled = await pollSettled(String(seed.taskId));
					if (settled.status !== 'completed') {
						throw new Error(`Expected completed TIMEOUT, got ${JSON.stringify(settled)}`);
					}
					if (
						typeof settled.ttlMs !== 'number' ||
						settled.ttlMs < retentionMs ||
						settled.ttlMs > maxRunMs + retentionMs
					) {
						throw new Error(
							`Expected TIMEOUT ttlMs in [${retentionMs}, ${maxRunMs + retentionMs}], got ${String(settled.ttlMs)}`
						);
					}
					const toolRes = settled.result as {
						isError?: boolean;
						content?: Array<{ text?: string }>;
					};
					const body = JSON.parse(toolRes?.content?.[0]?.text ?? '{}') as {
						error?: { code?: string; retryable?: boolean };
					};
					if (
						toolRes?.isError !== true ||
						body.error?.code !== 'TIMEOUT' ||
						body.error?.retryable !== true
					) {
						throw new Error(`Unexpected TIMEOUT payload: ${JSON.stringify(settled)}`);
					}
					await new Promise((r) => setTimeout(r, 200));
					const retained = (await session.client.request(
						{ method: 'tasks/get', params: { taskId: String(seed.taskId) } },
						PASS_THROUGH_SCHEMA as never
					)) as Record<string, unknown>;
					if (retained.status !== 'completed') {
						throw new Error(`Expected TIMEOUT result retained, got ${JSON.stringify(retained)}`);
					}
					results.push({
						name: 'Working task exceeding maxRunMs stops with TIMEOUT and retains its result',
						success: true,
					});
				} catch (error) {
					results.push({
						name: 'Working task exceeding maxRunMs stops with TIMEOUT and retains its result',
						success: false,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			} finally {
				await session.close();
			}
		}
		if (results.length === 0) {
			throw new Error(
				`No case in ${specPath} is for ${LANGUAGE[target]}: this backend does not implement the suite yet`
			);
		}
	} else {
		// One backend per client kind: a client declares its capabilities once, so the
		// elicitation and acknowledgement paths need separate connections.
		const approvals = suite === 'approvals';
		const specPath = path.join(
			__dirname,
			approvals ? '../spec/approval-cases.json' : '../spec/confirmation-cases.json'
		);
		for (const kind of CONFIRMATION_CLIENTS) {
			// A client kind whose cases this language does not implement yet is skipped, and said
			// so; the suite still fails when it leaves the language no case at all.
			const filter = { client: kind, language: LANGUAGE[target], backend: target };
			if ((await selectCases(specPath, filter)).length === 0) {
				console.log(
					`Skipping the ${kind} client: no case in ${suite} is for ${filter.language} yet`
				);
				continue;
			}
			const session = await connect(
				target,
				mode,
				approvals ? { APPROVALS: 'agents' } : { CONFIRMATIONS: 'enforce' },
				{ answer: kind === 'acknowledge' ? undefined : kind }
			);
			try {
				const runner = new ConformanceRunner(toolCaller(session), {
					reset: approvals
						? // A clear is held for an agent, so empty the live list with a batch delete
							resetByDeleting
						: // The reset itself is confirm-gated: acknowledge it.
							(call) => call('todo-clear', { all: true, confirm: true }),
				});
				results.push(...(await runner.run(specPath, filter)));
			} finally {
				await session.close();
			}
		}
		if (results.length === 0) {
			throw new Error(
				`No case in ${specPath} is for ${LANGUAGE[target]}: this backend does not implement the suite yet`
			);
		}
	}

	let passed = 0;
	for (const result of results) {
		if (result.success) {
			passed++;
			console.log(`✅ ${result.name}`);
		} else {
			console.log(`❌ ${result.name}: ${result.error}`);
		}
	}
	console.log(`\nSummary: ${passed}/${results.length} passed`);
	process.exit(passed === results.length ? 0 : 1);
}

run().catch((error) => {
	console.error(error);
	process.exit(1);
});
