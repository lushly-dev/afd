/** JSON-only CLI adapter over the shared AFD command definitions. */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import type { CommandResult } from '@lushly-dev/afd-core';
import { failure, success } from '@lushly-dev/afd-server/define';
import { createSpecimenBench, type SpecimenServer, serveSpecimens } from '@lushly-dev/specimen';
import type { BenchOptions } from '@lushly-dev/specimen/types';
import {
	executeSpecimenBrief,
	executeSpecimenCommand,
	executeSpecimenDiff,
	executeSpecimenPageCheck,
	observationSchema,
	type SpecimenCommandBench,
} from '@lushly-dev/specimen-afd';
import { z } from 'zod';
import { namedCommand, requestedHelp } from './help.js';
import {
	OPTIONAL_SINGLE_POSITIONAL,
	SINGLE_REQUIRED_POSITIONAL,
	VARIADIC_LIST_POSITIONAL,
} from './positionals.js';
import {
	buildInputFromOptions,
	buildSpecimenCliSpecs,
	type CommandCliSpec,
	formatCliUsageSuggestion,
	type ParsedCliArgs,
	parseSpecimenArgs,
} from './schema-cli.js';

interface CliBench extends SpecimenCommandBench {
	close(): Promise<void>;
}

export interface CliIO {
	stdout?: (text: string) => void;
	stderr?: (text: string) => void;
	createBench?: (options: BenchOptions) => Promise<CliBench>;
	/**
	 * Interactive person confirmation callback for host-verified CLI commands (`decision-record`
	 * card mode, `design-release`, and `panel-calibrate` record mode). Defaults to prompting on
	 * an interactive TTY (`stdin.isTTY && stderr.isTTY`) and refusing non-interactive runs (`PERSON_REQUIRED`).
	 */
	confirmPrompt?: (
		prompt: string
	) => Promise<boolean | { confirmed: boolean; confirmedBy?: string }>;
	/** Starts the interactive bench for `serve`; `serveSpecimens` by default. */
	serve?: typeof serveSpecimens;
	/** Resolves when `serve` should stop; by default on SIGINT or SIGTERM. */
	untilStopped?: () => Promise<void>;
}

const SPECIMEN_CLI_SPECS = buildSpecimenCliSpecs();

async function promptCliHumanConfirmation(
	prompt: string,
	customPrompt?: CliIO['confirmPrompt']
): Promise<{ humanConfirmed: true; channel: 'cli'; confirmedBy?: string } | undefined> {
	if (customPrompt) {
		const answer = await customPrompt(prompt);
		if (typeof answer === 'boolean') {
			return answer ? { humanConfirmed: true, channel: 'cli' } : undefined;
		}
		return answer.confirmed
			? {
					humanConfirmed: true,
					channel: 'cli',
					...(answer.confirmedBy ? { confirmedBy: answer.confirmedBy } : {}),
				}
			: undefined;
	}
	if (!process.stdin.isTTY || !process.stderr.isTTY) {
		return undefined;
	}
	const rl = createInterface({ input: process.stdin, output: process.stderr });
	try {
		const reply = (await rl.question(`${prompt} [y/N]: `)).trim().toLowerCase();
		if (reply === 'y' || reply === 'yes') {
			const user = process.env.USER ?? process.env.USERNAME;
			return {
				humanConfirmed: true,
				channel: 'cli',
				...(user ? { confirmedBy: user } : {}),
			};
		}
		return undefined;
	} finally {
		rl.close();
	}
}

const SUITE_SELECTING_ACTIONS = new Set(['run', 'a11y', 'profile', 'baseline', 'themes']);
const SUITE_ONLY_OPTIONS = new Set([
	'file',
	'ids',
	'tag',
	'tags',
	'match',
	'kind',
	'pattern',
	'filter',
	'workers',
	'retry',
	'no-retry',
	'flake-cap',
]);
const DEFAULT_EMPTY_CONTEXT_ACTIONS = new Set([
	'render',
	'inspect',
	'run',
	'a11y',
	'themes',
	'profile',
	'baseline',
]);

/** Validate positional counts and option pairing before launching a browser bench. */
function validatePositionalShape(parsed: ParsedCliArgs): void {
	const { action, positionals, options, flags } = parsed;

	if (action === 'diff') {
		const hasLeftSet = options.has('left-set');
		const hasLeftId = options.has('left-id');
		const hasRightSet = options.has('right-set');
		const hasRightId = options.has('right-id');
		if (hasLeftSet !== hasLeftId) throw new Error('Pass both --left-set and --left-id together.');
		if (hasRightSet !== hasRightId) {
			throw new Error('Pass both --right-set and --right-id together.');
		}
		const expectedFiles =
			2 -
			(hasLeftSet || options.has('left') ? 1 : 0) -
			(hasRightSet || options.has('right') ? 1 : 0);
		if (positionals.length !== expectedFiles) {
			throw new Error(
				`diff expects ${expectedFiles} positional argument${expectedFiles === 1 ? '' : 's'}`
			);
		}
		return;
	}

	if (action === 'capture') {
		if (options.has('ids') && positionals.length > 0) {
			throw new Error('Give specimen ids positionally or with --ids, not both.');
		}
		if (options.has('ids') || positionals.length > 0) {
			for (const opt of ['file', 'tag', 'tags', 'match', 'kind', 'filter']) {
				if (options.has(opt)) {
					throw new Error(`Option --${opt} cannot be combined with explicit specimen ids`);
				}
			}
		}
		return;
	}

	if (action === 'brief' || action === 'compare' || action === 'design-states') {
		const flag = VARIADIC_LIST_POSITIONAL[action] as string;
		if (options.has(flag) && positionals.length > 0) {
			throw new Error(`Give ${flag} positionally or with --${flag}, not both.`);
		}
		return;
	}

	if (action === 'review') {
		const hasBefore = options.has('before');
		const hasAfter = options.has('after');
		if (hasBefore !== hasAfter) {
			throw new Error('Pass both --before and --after together, or pass both positionally.');
		}
		if (hasBefore && positionals.length > 0) {
			throw new Error('Pass before and after positionally or with --before/--after, not both.');
		}
		if (!hasBefore && positionals.length !== 2) {
			throw new Error('review expects <before> <after> or --before <set> --after <set>.');
		}
		return;
	}

	if (action === 'point') {
		const hasExplicitTarget = options.has('id') || options.has('pointer');
		if (!hasExplicitTarget && positionals.length !== 1) {
			throw new Error('point expects 1 positional argument');
		}
		if (hasExplicitTarget && positionals.length > 0) {
			throw new Error('Give point target positionally or with --id/--pointer, not both.');
		}
		return;
	}

	if (action === 'point-move') {
		const expected = (options.has('id') ? 0 : 1) + (options.has('to') ? 0 : 1);
		if (positionals.length !== expected) {
			throw new Error(
				`point-move expects ${expected} positional argument${expected === 1 ? '' : 's'}`
			);
		}
		return;
	}

	if (action === 'note-add') {
		const hasPoint = options.has('point');
		const hasPointer = options.has('pointer');
		if (hasPoint && hasPointer) throw new Error('Give either --point or --pointer, not both.');
		if ((hasPoint || hasPointer) && positionals.length > 0) {
			throw new Error('Give a point/pointer positionally or via --point/--pointer, not both.');
		}
		if (!hasPoint && !hasPointer && positionals.length !== 1) {
			throw new Error('note-add expects a --point, --pointer, or 1 positional target');
		}
		return;
	}

	if (action === 'note-move') {
		const hasPoint = options.has('point');
		const hasPointer = options.has('pointer');
		if (hasPoint && hasPointer) throw new Error('Give either --point or --pointer, not both.');
		const needsId = !options.has('id');
		const expected = (needsId ? 1 : 0) + (hasPoint || hasPointer ? 0 : 1);
		if (positionals.length !== expected) {
			throw new Error(
				`note-move expects ${expected} positional argument${expected === 1 ? '' : 's'}`
			);
		}
		return;
	}

	if (action === 'note-resolve') {
		if ((options.has('ids') || options.has('id')) && positionals.length > 0) {
			throw new Error('Give note ids positionally or with --ids, not both.');
		}
		if (!options.has('ids') && !options.has('id') && positionals.length === 0) {
			throw new Error('note-resolve expects at least 1 note id positionally or via --ids');
		}
		return;
	}

	if (action === 'suggest') {
		const tagless = options.has('pattern') && options.has('gaps');
		const hasComponent = options.has('component');
		if (hasComponent && positionals.length > 0) {
			throw new Error('Give component positionally or with --component, not both.');
		}
		if (!tagless && !hasComponent && positionals.length !== 1) {
			throw new Error('suggest expects 1 positional argument');
		}
		if (positionals.length > 1) throw new Error('suggest expects at most 1 positional argument');
		return;
	}

	if (action === 'pattern-fork') {
		if (options.has('source') && positionals.length > 0) {
			throw new Error('Give source positionally or with --source, not both.');
		}
		if (positionals.length > 2)
			throw new Error('pattern-fork expects at most 2 positional arguments');
		return;
	}

	if (action === 'decision-discard' || action === 'decision-restore') {
		const hasDecision = options.has('decision');
		const hasVariants = options.has('variants');
		if (hasVariants && positionals.length > (hasDecision ? 0 : 1)) {
			throw new Error('Give variants positionally or with --variants, not both.');
		}
		return;
	}

	if (action === 'design-observe') {
		const maxPos = (options.has('decision') ? 0 : 1) + (options.has('journal') ? 0 : 1);
		if (positionals.length > maxPos) {
			throw new Error('Give decision/journal positionally or with --decision/--journal, not both.');
		}
		return;
	}

	if (action === 'panel-review' || action === 'panel-calibrate') {
		const maxPos = action === 'panel-calibrate' ? 2 : 1;
		if (positionals.length > maxPos) {
			throw new Error(`${action} received too many positional arguments`);
		}
		return;
	}

	const requiredField = SINGLE_REQUIRED_POSITIONAL[action];
	if (requiredField) {
		const flagName = requiredField.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
		const expected = options.has(flagName) ? 0 : 1;
		if (positionals.length !== expected) {
			throw new Error(
				`${action} expects ${expected} positional argument${expected === 1 ? '' : 's'}`
			);
		}
		return;
	}

	const optionalField = OPTIONAL_SINGLE_POSITIONAL[action];
	if (optionalField) {
		if (positionals.length > 1) {
			throw new Error(`${action} expects at most 1 positional argument`);
		}
		const optFlag = optionalField.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
		if (options.has(optFlag) && positionals.length > 0) {
			throw new Error(`Give ${optionalField} positionally or with --${optFlag}, not both.`);
		}
		if (SUITE_SELECTING_ACTIONS.has(action) && (positionals.length === 1 || options.has('id'))) {
			for (const opt of SUITE_ONLY_OPTIONS) {
				if (options.has(opt) || flags.has(opt)) {
					throw new Error(`Option --${opt} selects many; omit the id to use it`);
				}
			}
		}
		return;
	}

	if (positionals.length !== 0) {
		throw new Error(`${action} expects 0 positional arguments`);
	}
}

/** Merge positional arguments and CLI path resolution into the schema-coerced input. */
function applyCommandPositionalsAndPaths(
	parsed: ParsedCliArgs,
	input: Record<string, unknown>,
	root: string
): void {
	const { action, positionals, options } = parsed;

	const reqField = SINGLE_REQUIRED_POSITIONAL[action];
	if (reqField && positionals[0] !== undefined && input[reqField] === undefined) {
		input[reqField] = positionals[0];
	}
	const optField = OPTIONAL_SINGLE_POSITIONAL[action];
	if (optField && positionals[0] !== undefined && input[optField] === undefined) {
		input[optField] = positionals[0];
	}
	const varField = VARIADIC_LIST_POSITIONAL[action];
	if (varField && positionals.length > 0 && input[varField] === undefined) {
		input[varField] = positionals;
	}

	if (action === 'build' && typeof input.outDir === 'string') {
		input.outDir = resolve(root, input.outDir);
	} else if (action === 'pack-export' && typeof input.directory === 'string') {
		input.directory = resolve(root, input.directory);
	} else if ((action === 'render' || action === 'run') && typeof input.screenshot === 'string') {
		input.screenshot = resolve(root, input.screenshot);
	} else if (action === 'review' && positionals.length === 2) {
		input.before = positionals[0];
		input.after = positionals[1];
	} else if (
		action === 'suggest' &&
		positionals[0] !== undefined &&
		input.component === undefined
	) {
		input.component = positionals[0];
	} else if (action === 'matrix' && input.axes === undefined) {
		input.axes = {};
	} else if (action === 'point') {
		applyPointInput(parsed, input);
	} else if (action === 'point-move') {
		let idx = 0;
		if (input.id === undefined && positionals[idx] !== undefined) input.id = positionals[idx++];
		if (input.to === undefined && positionals[idx] !== undefined) input.to = positionals[idx++];
	} else if (action === 'note-add') {
		const targetPos = positionals[0];
		if (targetPos !== undefined && input.point === undefined && input.pointer === undefined) {
			if (targetPos.startsWith('specimen:')) input.pointer = targetPos;
			else input.point = targetPos;
		}
		if (input.text === undefined) input.text = '';
	} else if (action === 'note-move') {
		let idx = 0;
		if (input.id === undefined && positionals[idx] !== undefined) input.id = positionals[idx++];
		const targetPos = positionals[idx];
		if (targetPos !== undefined && input.point === undefined && input.pointer === undefined) {
			if (targetPos.startsWith('specimen:')) input.pointer = targetPos;
			else input.point = targetPos;
		}
	} else if (action === 'note-resolve' && positionals.length > 0) {
		if (positionals.length === 1) input.id = positionals[0];
		else input.ids = positionals;
	} else if (action === 'pattern-fork') {
		if (input.source === undefined && positionals[0] !== undefined) input.source = positionals[0];
		if (input.target === undefined && positionals[1] !== undefined) input.target = positionals[1];
	} else if (action === 'decision-discard' || action === 'decision-restore') {
		let idx = 0;
		if (input.decision === undefined && positionals[idx] !== undefined) {
			input.decision = positionals[idx++];
		}
		if (input.variants === undefined && idx < positionals.length) {
			input.variants = positionals.slice(idx);
		}
	} else if (action === 'design-observe') {
		let idx = 0;
		if (input.decision === undefined && positionals[idx] !== undefined) {
			input.decision = positionals[idx++];
		}
		if (input.journal === undefined && positionals[idx] !== undefined) {
			input.journal = positionals[idx++];
		}
	} else if (action === 'panel-review') {
		if (input.action === 'withdraw') {
			if (input.run === undefined && positionals[0] !== undefined) input.run = positionals[0];
		} else {
			if (input.change === undefined && positionals[0] !== undefined) input.change = positionals[0];
		}
	} else if (action === 'panel-calibrate') {
		let idx = 0;
		if (input.action === undefined && positionals[idx] !== undefined) {
			input.action = positionals[idx++];
		}
		if (input.action === 'record') {
			if (input.sample === undefined && positionals[idx] !== undefined) {
				input.sample = positionals[idx++];
			}
			if (input.judgements === undefined) input.judgements = [];
		}
	} else if (action === 'panel-walk') {
		if (
			options.has('requested-tools') &&
			Array.isArray(input.requestedTools) &&
			input.requestedTools.length === 0
		) {
			throw new Error('--requested-tools expects at least one tool name');
		}
	}

	if (
		DEFAULT_EMPTY_CONTEXT_ACTIONS.has(action) &&
		input.context === undefined &&
		input.set === undefined
	) {
		input.context = {};
	}
}

function applyPointInput(parsed: ParsedCliArgs, input: Record<string, unknown>): void {
	const role = parsed.options.get('role');
	const name = parsed.options.get('name');
	const selector = parsed.options.get('selector');
	if (role && selector) throw new Error('Give either --role or --selector, not both');
	if (name !== undefined && !role) throw new Error('Option --name requires --role');

	if (role || selector || input.target !== undefined) {
		if (input.id === undefined && parsed.positionals[0] !== undefined) {
			input.id = parsed.positionals[0];
		}
	} else {
		if (input.context !== undefined || input.checkpoint !== undefined) {
			throw new Error(
				'Pointer URI carries its own context and checkpoint; omit context flags or pass --role / --selector'
			);
		}
		if (input.pointer === undefined && parsed.positionals[0] !== undefined) {
			input.pointer = parsed.positionals[0];
		}
	}
}

/** A run the stories or job failed: the command succeeded, but a script calling it must see the failure. */
function storiesFailed(result: CommandResult<unknown>): boolean {
	const data = result.data as
		| {
				valid?: boolean;
				status?: string;
				cases?: { failed?: unknown[] };
				outcome?: string | { status?: string };
				counts?: { failed?: number; errored?: number };
		  }
		| undefined;
	if (data?.counts?.failed || data?.counts?.errored || data?.cases?.failed?.length) return true;
	if (data?.valid === false || data?.status === 'failed') return true;
	const outcome = data?.outcome;
	if (typeof outcome === 'string') return outcome === 'failed' || outcome === 'failed-after-retry';
	return outcome?.status === 'failed';
}

const resultCapture = z.object({ success: z.literal(true), data: observationSchema }).passthrough();

async function readCapture(file: string): Promise<unknown> {
	const value: unknown = JSON.parse(await readFile(file, 'utf8'));
	const wrapped = resultCapture.safeParse(value);
	return wrapped.success ? wrapped.data.data : value;
}

async function saveResult(file: string, result: CommandResult<unknown>): Promise<void> {
	await mkdir(dirname(file), { recursive: true });
	const temporary = `${file}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, `${JSON.stringify(result, null, 2)}\n`, { flag: 'wx' });
		await rename(temporary, file);
	} finally {
		await rm(temporary, { force: true });
	}
}

async function resolveConfirmation(
	spec: CommandCliSpec,
	input: Record<string, unknown>,
	customPrompt?: CliIO['confirmPrompt']
) {
	if (
		spec.action === 'decision-record' &&
		(input.card !== undefined || input.cards !== undefined)
	) {
		const target = String(
			input.card ?? (Array.isArray(input.cards) ? input.cards.join(',') : 'card(s)')
		);
		return promptCliHumanConfirmation(
			`Confirm decision-record (${String(input.chosen ?? '')}) for ${target}?`,
			customPrompt
		);
	}
	if (spec.action === 'design-release') {
		const count = Array.isArray(input.decisions) ? input.decisions.length : 0;
		return promptCliHumanConfirmation(
			`Confirm design-release ${String(input.release ?? '')} with ${count} decision(s)?`,
			customPrompt
		);
	}
	if (spec.action === 'panel-calibrate' && input.action === 'record') {
		const count = Array.isArray(input.judgements) ? input.judgements.length : 0;
		return promptCliHumanConfirmation(
			`Confirm panel-calibrate record for sample ${String(input.sample ?? '')} (${count} judgement(s))?`,
			customPrompt
		);
	}
	return undefined;
}

const SERVE_OPTIONS = new Set(['port', 'host', 'root', 'config']);
const SERVE_USAGE =
	'Use specimen serve [--port N] [--host ADDRESS] [--root DIR] [--config FILE]; the port is 0 to 65535 (0, the default, takes any free one). specimen serve --help explains them.';

/** Until the person stops the process: the first SIGINT or SIGTERM. */
function untilSignal(): Promise<void> {
	return new Promise((done) => {
		const stop = () => {
			process.off('SIGINT', stop);
			process.off('SIGTERM', stop);
			done();
		};
		process.on('SIGINT', stop);
		process.on('SIGTERM', stop);
	});
}

function parseServeArgs(args: string[]): Map<string, string> {
	const options = new Map<string, string>();
	for (let index = 0; index < args.length; index++) {
		const arg = args[index] as string;
		if (!arg.startsWith('--')) throw new Error(`serve expects 0 positional arguments: ${arg}`);
		const [name, inline] = arg.slice(2).split(/=(.*)/s, 2) as [string, string | undefined];
		if (!SERVE_OPTIONS.has(name)) throw new Error(`Unknown option for serve: --${name}`);
		if (options.has(name)) throw new Error(`Option --${name} was given twice`);
		const value = inline ?? args[++index];
		if (value === undefined || !value.trim() || (inline === undefined && value.startsWith('--')))
			throw new Error(`Option --${name} needs a value`);
		options.set(name, value);
	}
	const port = options.get('port');
	if (port !== undefined && (!/^\d+$/.test(port) || Number(port) > 65_535))
		throw new Error(`Option --port must be an integer from 0 to 65535: ${port}`);
	return options;
}

/**
 * `specimen serve`: one CommandResult once the bench listens (or why it could not), then serve
 * until stopped. Reload failures and the stop go to stderr, so stdout keeps exactly one value.
 */
async function runServe(
	args: string[],
	io: CliIO,
	stdout: (text: string) => void,
	stderr: (text: string) => void
): Promise<number> {
	let server: SpecimenServer;
	try {
		const options = parseServeArgs(args);
		const root = resolve(options.get('root') ?? process.cwd());
		const port = options.get('port');
		const host = options.get('host');
		const configFile = options.get('config');
		server = await (io.serve ?? serveSpecimens)({
			root,
			...(configFile === undefined ? {} : { configFile }),
			...(port === undefined ? {} : { port: Number(port) }),
			...(host === undefined ? {} : { host }),
			onReloadError: (error) =>
				stderr(`[serve] Kept the last catalog; the configuration did not load: ${error.message}\n`),
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const { code, suggestion } = error as { code?: unknown; suggestion?: unknown };
		const inUse = code === 'PORT_IN_USE' || code === 'EADDRINUSE';
		stderr(`${message}\n`);
		stdout(
			`${JSON.stringify(
				failure({
					code: inUse
						? 'PORT_IN_USE'
						: typeof code === 'string' && code
							? code
							: 'SPECIMEN_CLI_ERROR',
					message,
					suggestion: inUse
						? 'Pass another --port, or omit it to take any free port'
						: typeof suggestion === 'string' && suggestion
							? suggestion
							: SERVE_USAGE,
				})
			)}\n`
		);
		return 1;
	}
	stdout(
		`${JSON.stringify(
			success(
				{
					url: server.url,
					host: server.host,
					port: server.port,
					pages: { index: `${server.url}/`, preview: `${server.url}/specimen.html` },
				},
				{
					reasoning:
						'Serving the bench from the project sources; an edited source is rebuilt on its next load. Stop with Ctrl+C.',
				}
			)
		)}\n`
	);
	stderr(`[serve] ${server.url}/ (Ctrl+C stops it)\n`);
	let code = 0;
	try {
		await (io.untilStopped ?? untilSignal)();
	} catch (error) {
		stderr(`${error instanceof Error ? error.message : String(error)}\n`);
		code = 1;
	}
	try {
		await server.close();
	} catch (error) {
		stderr(`${error instanceof Error ? error.message : String(error)}\n`);
		code = 1;
	}
	return code;
}

/**
 * The arguments of a `serve` call, with `--root` and `--config` accepted before the command as
 * every other command accepts them; `undefined` when the command is another.
 */
function serveArgs(args: string[]): string[] | undefined {
	for (let index = 0; index < args.length; index++) {
		const arg = args[index] as string;
		if (arg === 'serve') return [...args.slice(0, index), ...args.slice(index + 1)];
		if (/^--(?:root|config)=/.test(arg)) continue;
		if (arg === '--root' || arg === '--config') {
			index++;
			continue;
		}
		return undefined;
	}
	return undefined;
}

/** The result of a call the CLI could not carry out, pointing at the help on what it named. */
function refusal(
	error: unknown,
	args: string[],
	stderr: (text: string) => void
): CommandResult<unknown> {
	const message = error instanceof Error ? error.message : String(error);
	stderr(`${message}\n`);
	return failure({
		code: 'SPECIMEN_CLI_ERROR',
		message,
		suggestion: formatCliUsageSuggestion(
			SPECIMEN_CLI_SPECS,
			namedCommand(args, SPECIMEN_CLI_SPECS)
		),
	});
}

/**
 * Return an exit code; stdout always contains exactly one CommandResult JSON value. `serve` writes
 * its value once the bench listens and returns when it is stopped.
 */
export async function runCli(args: string[], io: CliIO = {}): Promise<number> {
	const stdout = io.stdout ?? ((text: string) => process.stdout.write(text));
	const stderr = io.stderr ?? ((text: string) => process.stderr.write(text));
	try {
		const help = requestedHelp(args, SPECIMEN_CLI_SPECS);
		if (help) {
			stdout(`${JSON.stringify(success(help))}\n`);
			return 0;
		}
	} catch (error) {
		stdout(`${JSON.stringify(refusal(error, args, stderr))}\n`);
		return 1;
	}
	const serve = serveArgs(args);
	if (serve) return runServe(serve, io, stdout, stderr);
	let bench: CliBench | undefined;
	let result: CommandResult<unknown>;
	let output: string | undefined;
	let reportPackProgress: BenchOptions['onPackProgress'];

	try {
		const { parsed, spec } = parseSpecimenArgs(args, SPECIMEN_CLI_SPECS);
		validatePositionalShape(parsed);
		if (parsed.action === 'pack-check') {
			reportPackProgress = (message) => stderr(`[pack-check] ${message}\n`);
		}
		const root = resolve(parsed.options.get('root') ?? process.cwd());
		output = parsed.options.get('output');
		if (output) output = resolve(root, output);

		if (parsed.action === 'diff') {
			const input = buildInputFromOptions(parsed, spec);
			const files = [...parsed.positionals];
			if (input.left === undefined) {
				input.left =
					parsed.options.has('left-set') && parsed.options.has('left-id')
						? {
								set: parsed.options.get('left-set') as string,
								id: parsed.options.get('left-id') as string,
							}
						: await readCapture(resolve(root, files.shift() ?? ''));
			}
			if (input.right === undefined) {
				input.right =
					parsed.options.has('right-set') && parsed.options.has('right-id')
						? {
								set: parsed.options.get('right-set') as string,
								id: parsed.options.get('right-id') as string,
							}
						: await readCapture(resolve(root, files.shift() ?? ''));
			}
			result = await executeSpecimenDiff(input, { root });
		} else if (parsed.action === 'brief') {
			const input = buildInputFromOptions(parsed, spec);
			applyCommandPositionalsAndPaths(parsed, input, root);
			result = await executeSpecimenBrief(input, {
				root,
				configFile: parsed.options.get('config'),
				anyPack: true,
			});
		} else if (parsed.action === 'page-check') {
			const input = buildInputFromOptions(parsed, spec);
			applyCommandPositionalsAndPaths(parsed, input, root);
			result = await executeSpecimenPageCheck(input, {
				root,
				configFile: parsed.options.get('config'),
			});
		} else {
			bench = await (io.createBench ?? createSpecimenBench)({
				root,
				configFile: parsed.options.get('config'),
				...(reportPackProgress ? { onPackProgress: reportPackProgress } : {}),
			});
			const input = buildInputFromOptions(parsed, spec);
			applyCommandPositionalsAndPaths(parsed, input, root);
			const confirmation = await resolveConfirmation(spec, input, io.confirmPrompt);
			result = await executeSpecimenCommand(bench, spec.commandName, input, confirmation);

			if (parsed.action === 'suggest') {
				const out = parsed.options.get('out');
				// Never overwrite a file someone may have corrected.
				if (out && result.success) {
					await writeFile(resolve(root, out), (result.data as { source: string }).source, {
						flag: 'wx',
					});
				}
			}
		}

		if (!result.success && result.error?.code === 'VALIDATION_ERROR') {
			const help = formatCliUsageSuggestion(SPECIMEN_CLI_SPECS, parsed.action);
			const suggestion = [result.error.suggestion, help].filter(Boolean).join(' ');
			result = { ...result, error: { ...result.error, suggestion } };
		}

		if (bench) reportPackProgress?.('Shutting down');
		await bench?.close();
		bench = undefined;
		if (output) await saveResult(output, result);
	} catch (error) {
		result = refusal(error, args, stderr);
	} finally {
		if (bench) {
			try {
				reportPackProgress?.('Shutting down');
				await bench.close();
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				stderr(`${message}\n`);
				result = failure({
					code: 'SPECIMEN_DISPOSAL_FAILED',
					message,
					suggestion: 'Inspect the browser/server cleanup failure before reusing this environment.',
				});
			}
		}
	}

	stdout(`${JSON.stringify(result)}\n`);
	return result.success && !storiesFailed(result) ? 0 : 1;
}
