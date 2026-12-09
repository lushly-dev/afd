/**
 * @fileoverview Affordance grading (phase 7 specification, 13.3; D233): `tests/affordance.json`'s rules and
 * `gradeAffordanceCore`, which asks a model, through `pick`, which command answers each prompt and grades the share it
 * picks right. It runs nothing: a pick is compared by name and, where the prompt gives one, by an input subset, and no
 * picked command is ever called. Loaded with `app-check`'s rules, in their chunk, never in `late` or first paint;
 * `@lushly-dev/loam-testing`'s `gradeAffordance` runs the same core over a phase 5 provider.
 */

import { AFFORDANCE_FILE, type AppCheckFindingV1, shownToAgent } from './records.js';

export { AFFORDANCE_FILE };

/** D233's threshold: a grade below it is the warning `APP_AFFORDANCE_LOW`, never a refusal. */
export const AFFORDANCE_THRESHOLD = 0.75;

/**
 * 13.3's bounds on the prompt file, and on a whole grade's time in `app-check`, which holds the workspace's artifact
 * queue while it asks the model (14.14).
 */
export const AFFORDANCE_LIMITS = Object.freeze({
	prompts: 20,
	promptChars: 500,
	inputBytes: 1_024,
	gradeMs: 120_000,
});

/**
 * The fixed system line of every grading request (13.3): one tool, chosen, and nothing run. The test provider knows a
 * grading request by its first line, as it knows a unit composer's.
 */
export const AFFORDANCE_SYSTEM =
	'Loam affordance grading.\nA person asks for something in one message. Call the one tool that does what they ask, with its input. Do not answer in text. The tool will not run.';

/** One prompt of the file: a request a person might make, and the command that answers it. */
export interface AffordancePromptV1 {
	prompt: string;
	/** The full name of a command the manifest declares. */
	expect: string;
	/** Keys the pick's input must hold with equal values; other keys are not compared. */
	input?: Record<string, unknown>;
}

/** A command as the grading model is shown it: 3.7's form for an artifact, the copilot's (4.5) for a deployment app. */
export interface AffordanceToolV1 {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
}

/** The model's first tool call, or null for a text answer or no call. */
export type AffordancePickV1 = { name: string; input: Record<string, unknown> } | null;

export interface AffordanceMissV1 {
	/** The prompt's index in the file, from 0. */
	prompt: number;
	expected: string;
	/** The command the model picked, by name; null for none, or a name the app does not declare. */
	picked: string | null;
}

/** What `gradeAffordanceCore` gives: 13.3's grade without the model and digest, which its caller adds. */
export interface AffordanceScoreV1 {
	prompts: number;
	correct: number;
	grade: number;
	threshold: typeof AFFORDANCE_THRESHOLD;
	misses: AffordanceMissV1[];
}

/** A graded draft's `affordance` (13.3), kept beside the artifact's `check` and reused while `digest` holds. */
export interface AffordanceGradeV1 extends AffordanceScoreV1 {
	/** The grading model's id. */
	model: string;
	/** SHA-256 of the shown commands, the prompt file and the grading model's provider and id. */
	digest: string;
}

/** A draft with prompts that could not be graded: neither is kept. */
export interface AffordanceUngradedV1 {
	state: 'ungraded';
	reason: 'no-model' | 'provider-failed';
}

export type AffordanceReportV1 = AffordanceGradeV1 | AffordanceUngradedV1;

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const ENCODER = new TextEncoder();

/**
 * JSON text with each object's keys sorted, so two equal values have one text. Written out key by key, so every own key
 * counts, `__proto__` included, which a copy through an object literal would drop.
 */
export function canonicalJson(value: unknown): string {
	if (Array.isArray(value))
		return `[${value.map((item) => canonicalJson(item ?? null)).join(',')}]`;
	if (isRecord(value)) {
		const parts: string[] = [];
		for (const name of Object.keys(value).sort()) {
			const item = value[name];
			if (item === undefined || typeof item === 'function') continue;
			parts.push(`${JSON.stringify(name)}:${canonicalJson(item)}`);
		}
		return `{${parts.join(',')}}`;
	}
	return JSON.stringify(value) ?? 'null';
}

/**
 * Read `tests/affordance.json` against the commands the manifest declares, by full name to its input schema. Each
 * broken rule is the refusal `APP_AFFORDANCE_INVALID`, naming the prompt's index and the rule; the first broken rule of
 * a prompt is reported, and every prompt is read.
 */
export function readAffordanceFile(
	text: string,
	commands: ReadonlyMap<string, unknown>
): { prompts: AffordancePromptV1[] } | { refusals: AppCheckFindingV1[] } {
	const refusals: AppCheckFindingV1[] = [];
	const refuse = (rule: string, message: string, prompt?: number, key?: string): undefined => {
		refusals.push({
			code: 'APP_AFFORDANCE_INVALID',
			path: AFFORDANCE_FILE,
			...(key !== undefined ? { key } : {}),
			message,
			suggestion: `Write ${AFFORDANCE_FILE} as { "prompts": [{ "prompt", "expect", "input"? }] }, 1 to ${AFFORDANCE_LIMITS.prompts} prompts, each naming a command loam-app.toml declares and the agent is shown`,
			details: { rule, ...(prompt !== undefined ? { prompt } : {}) },
		});
		return undefined;
	};
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (cause) {
		refuse('json', `${AFFORDANCE_FILE} is not JSON: ${(cause as Error).message}`);
		return { refusals };
	}
	if (!isRecord(parsed) || Object.keys(parsed).some((key) => key !== 'prompts')) {
		refuse('shape', `${AFFORDANCE_FILE} must be an object with \`prompts\` and nothing else`);
		return { refusals };
	}
	const list = parsed.prompts;
	if (!Array.isArray(list) || list.length < 1 || list.length > AFFORDANCE_LIMITS.prompts) {
		refuse(
			'count',
			`\`prompts\` must be an array of 1 to ${AFFORDANCE_LIMITS.prompts} prompts`,
			undefined,
			'prompts'
		);
		return { refusals };
	}
	const prompts: AffordancePromptV1[] = [];
	const readOne = (each: unknown, index: number): AffordancePromptV1 | undefined => {
		const at = `prompts[${index}]`;
		if (!isRecord(each)) return refuse('prompt', `${at} is not an object`, index, at);
		const extra = Object.keys(each).find((key) => !['prompt', 'expect', 'input'].includes(key));
		if (extra !== undefined)
			return refuse(
				'keys',
				`${at} has \`${extra}\`, which is not a prompt's key`,
				index,
				`${at}.${extra}`
			);
		const { prompt, expect, input } = each;
		if (
			typeof prompt !== 'string' ||
			prompt.length < 1 ||
			prompt.length > AFFORDANCE_LIMITS.promptChars
		)
			return refuse(
				'prompt',
				`${at}.prompt must be 1 to ${AFFORDANCE_LIMITS.promptChars} characters`,
				index,
				`${at}.prompt`
			);
		if (typeof expect !== 'string' || !commands.has(expect))
			return refuse(
				'expect',
				`${at}.expect must be the full name of a command loam-app.toml declares and the agent is shown (not one whose expose.agent is false, nor one tool_meta.ui.visibility hides from the model)`,
				index,
				`${at}.expect`
			);
		if (input !== undefined) {
			if (!isRecord(input))
				return refuse('input', `${at}.input must be an object`, index, `${at}.input`);
			if (ENCODER.encode(JSON.stringify(input)).length > AFFORDANCE_LIMITS.inputBytes)
				return refuse(
					'input',
					`${at}.input is over ${AFFORDANCE_LIMITS.inputBytes} bytes of JSON`,
					index,
					`${at}.input`
				);
			const schema = commands.get(expect);
			const properties = isRecord(schema) && isRecord(schema.properties) ? schema.properties : {};
			const unknown = Object.keys(input).find((key) => !Object.hasOwn(properties, key));
			if (unknown !== undefined)
				return refuse(
					'input',
					`${at}.input has \`${unknown}\`, which ${expect}'s input schema does not name`,
					index,
					`${at}.input.${unknown}`
				);
		}
		return { prompt, expect, ...(input !== undefined ? { input } : {}) };
	};
	for (const [index, each] of list.entries()) {
		const read = readOne(each, index);
		if (read) prompts.push(read);
	}
	return refusals.length > 0 ? { refusals } : { prompts };
}

/**
 * A deployment app's commands as the copilot is shown any app's (phase 5's 4.5): each the agent is shown, by its name,
 * its own description and its input schema, as the registry lists a native command.
 */
export function deploymentAffordanceTools(manifest: unknown): AffordanceToolV1[] {
	const commands = isRecord(manifest) && Array.isArray(manifest.commands) ? manifest.commands : [];
	return commands.filter(isRecord).flatMap((command) =>
		typeof command.name === 'string' && shownToAgent(command)
			? [
					{
						name: command.name,
						description: typeof command.description === 'string' ? command.description : '',
						inputSchema: isRecord(command.input_schema) ? command.input_schema : { type: 'object' },
					},
				]
			: []
	);
}

/**
 * Each command the agent is shown, by its full name to its input schema: what `readAffordanceFile` reads `expect` and
 * `input` against, since a prompt can only be answered by a command the grading model is shown.
 */
export function declaredCommands(manifest: unknown): Map<string, unknown> {
	const declared = new Map<string, unknown>();
	const commands = isRecord(manifest) && Array.isArray(manifest.commands) ? manifest.commands : [];
	for (const command of commands)
		if (isRecord(command) && typeof command.name === 'string' && shownToAgent(command))
			declared.set(command.name, command.input_schema);
	return declared;
}

/** Whether `picked` is `prompt`'s command: its name, and each of the prompt's `input` keys with an equal value. */
export function pickIsCorrect(prompt: AffordancePromptV1, picked: AffordancePickV1): boolean {
	if (picked === null || picked.name !== prompt.expect) return false;
	if (prompt.input === undefined) return true;
	const given = isRecord(picked.input) ? picked.input : {};
	return Object.entries(prompt.input).every(
		([key, value]) =>
			Object.hasOwn(given, key) && canonicalJson(given[key]) === canonicalJson(value)
	);
}

/**
 * Grade `prompts` against `commands` (13.3): `pick` asks a model for one prompt, one request each, in the file's order;
 * the grade is the share picked right, each miss listed by name alone. A pick that throws fails the whole grade, which
 * its caller reports as `provider-failed`. No picked command runs.
 */
export async function gradeAffordanceCore(options: {
	commands: readonly AffordanceToolV1[];
	prompts: readonly AffordancePromptV1[];
	pick(prompt: string, commands: readonly AffordanceToolV1[]): Promise<AffordancePickV1>;
}): Promise<AffordanceScoreV1> {
	const names = new Set(options.commands.map((command) => command.name));
	const misses: AffordanceMissV1[] = [];
	let correct = 0;
	for (const [index, prompt] of options.prompts.entries()) {
		const picked = await options.pick(prompt.prompt, options.commands);
		// Only a shown command can be the right pick: a prompt expecting one the agent is not shown always misses.
		if (picked !== null && names.has(picked.name) && pickIsCorrect(prompt, picked)) correct += 1;
		else
			misses.push({
				prompt: index,
				expected: prompt.expect,
				picked: picked !== null && names.has(picked.name) ? picked.name : null,
			});
	}
	const count = options.prompts.length;
	return {
		prompts: count,
		correct,
		grade: count === 0 ? 0 : correct / count,
		threshold: AFFORDANCE_THRESHOLD,
		misses,
	};
}

/** The warning a report's `affordance` carries, if any (13.3): a low grade, or none at all. */
export function affordanceWarning(affordance: AffordanceReportV1): AppCheckFindingV1 | undefined {
	if ('state' in affordance)
		return {
			code: 'APP_AFFORDANCE_UNGRADED',
			path: AFFORDANCE_FILE,
			message:
				affordance.reason === 'no-model'
					? 'The prompts were not graded: no copilot model is configured here'
					: 'The prompts were not graded: the copilot model failed a request, or the grade took longer than its two minutes',
			suggestion:
				affordance.reason === 'no-model'
					? "Configure the copilot's provider, then run app-check again"
					: 'Run app-check again; the grade is not kept until a model answers every prompt',
		};
	if (affordance.grade >= AFFORDANCE_THRESHOLD) return undefined;
	return {
		code: 'APP_AFFORDANCE_LOW',
		path: AFFORDANCE_FILE,
		message: `A model picked the right command for ${affordance.correct} of ${affordance.prompts} prompts (${affordance.grade.toFixed(2)}), below ${AFFORDANCE_THRESHOLD}`,
		suggestion: `Rename the commands the misses name so their names say what they do, then run app-check again`,
	};
}
