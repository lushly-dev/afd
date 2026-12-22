/** A data question, separate from the confirmation and approval of the completed call. */
import { type CommandError, ErrorCodes, type JsonSchema } from '@lushly-dev/afd-core';
import { safeParse } from 'zod/v4/core';
import { confirmationBinding } from './confirmation-gate.js';
import { type ConfirmationStep, InputRequiredSignal } from './confirmations.js';
import type { Asked, RoundAnswers } from './elicitation-state.js';
import type { AnyZodCommandDefinition } from './schema.js';

export const INPUT_KEY = 'input';

interface InputRound {
	read(): Promise<RoundAnswers>;
	keepInput(item: Asked): void;
	ask(
		question: { k: string; b: string; c: string },
		message: string,
		schema: unknown
	): Promise<unknown>;
}

export type InputCompletion = { input: Record<string, unknown> } | { error: CommandError };

function fieldSchema(field: JsonSchema | undefined) {
	if (!field || field.format === 'password' || 'writeOnly' in field) return;
	const { type, description } = field;
	if (!['string', 'number', 'integer', 'boolean'].includes(type)) return;
	// Advertise only MCP form keywords. The command schema still validates every constraint.
	// Older terminals answer every boolean in a form with a single yes. Require
	// individual choices for data, even when all the missing fields are flags.
	return {
		...(type === 'boolean' ? { type: 'string', enum: ['true', 'false'] } : { type }),
		...(type === 'string' &&
			field.enum?.length &&
			field.enum.every((value) => typeof value === 'string') && { enum: field.enum }),
		...(description && { description }),
	};
}

function missingForm(command: AnyZodCommandDefinition, input: Record<string, unknown>) {
	const { required, properties } = command.jsonSchema;
	if (!Array.isArray(required) || !properties || !Array.isArray(command.elicitInput)) return;
	const missing = required.filter((name) => !Object.hasOwn(input, name));
	if (!missing.length) return;
	const fields = new Map<string, NonNullable<ReturnType<typeof fieldSchema>>>();
	for (const name of missing) {
		if (
			!command.elicitInput.includes(name) ||
			!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(name) ||
			['confirm', 'approve', 'approval', 'constructor', 'prototype'].includes(name)
		)
			return;
		const schema = fieldSchema(properties[name]);
		if (!schema) return;
		fields.set(name, schema);
	}
	// A presentation schema can differ from the validator. Never ask about an optional
	// field or try to repair a different error in the same call.
	const parsed = safeParse(command.inputSchema, input);
	if (
		parsed.success ||
		!parsed.error.issues.every(
			({ path }) => path.length === 1 && typeof path[0] === 'string' && fields.has(path[0])
		) ||
		!missing.every((name) => parsed.error.issues.some((issue) => issue.path[0] === name))
	)
		return;
	return { type: 'object', properties: Object.fromEntries(fields), required: missing };
}

function invalidAnswer(): CommandError {
	return {
		code: ErrorCodes.VALIDATION_ERROR,
		message: 'Input validation failed',
		suggestion: 'Check the required fields with afd-detail and start a new call with valid values.',
		retryable: false,
		recovery: { kind: 'fix-input' },
	};
}

/** The tool and arguments must still match before a grouped or meta-tool can pick a target. */
export function checkInputRetry(
	answers: RoundAnswers,
	call: ConfirmationStep,
	canElicit: boolean,
	hasReply: boolean
): CommandError | undefined {
	if (answers.declined.some((item) => item.k === INPUT_KEY)) {
		return {
			code: ErrorCodes.COMMAND_CANCELLED,
			message: 'The user declined or cancelled the input request.',
			suggestion: 'Do not repeat this call without asking the user.',
			retryable: false,
			recovery: { kind: 'stop' },
		};
	}
	const question = answers.inputQuestion;
	if (!question) return hasReply || answers.invalidState ? invalidAnswer() : undefined;
	if (!canElicit || !answers.accepted.some((item) => item.k === INPUT_KEY)) return invalidAnswer();
	try {
		if (question.c !== confirmationBinding([call])) return invalidAnswer();
	} catch {
		return invalidAnswer();
	}
}

export async function completeInput(
	command: AnyZodCommandDefinition,
	input: Record<string, unknown>,
	round: InputRound,
	retry: boolean,
	call: ConfirmationStep
): Promise<InputCompletion | undefined> {
	const answers = await round.read();
	const invalid: InputCompletion = { error: invalidAnswer() };
	let callBinding: string;
	let form: ReturnType<typeof missingForm>;
	let binding: string;
	try {
		form = missingForm(command, input);
		if (!form) return answers.inputQuestion ? invalid : undefined;
		callBinding = confirmationBinding([call]);
		binding = confirmationBinding([{ command: command.name, input: [input, form] }]);
	} catch {
		return invalid;
	}
	if (!retry) {
		const message = `Provide the missing input for ${command.name}: ${form.required.join(', ')}. This does not confirm the command.`;
		throw new InputRequiredSignal(
			await round.ask({ k: INPUT_KEY, b: binding, c: callBinding }, message, form)
		);
	}
	const item = answers.accepted.find((item) => item.k === INPUT_KEY && item.b === binding);
	if (!item) return invalid;
	const answer = item.fields;
	if (!answer || Object.keys(answer).length !== form.required.length) return invalid;
	const completed = { ...input };
	for (const name of form.required) {
		if (!Object.hasOwn(answer, name)) return invalid;
		const field = form.properties[name];
		if (!field) return invalid;
		const type = field.type;
		const value = answer[name];
		if (type === 'integer' ? !Number.isInteger(value) : typeof value !== type) return invalid;
		if (typeof value === 'number' && !Number.isFinite(value)) return invalid;
		if (command.jsonSchema.properties?.[name]?.type === 'boolean') {
			if (value !== 'true' && value !== 'false') return invalid;
			completed[name] = value === 'true';
		} else completed[name] = value;
	}
	try {
		if (!safeParse(command.inputSchema, completed).success) return invalid;
	} catch {
		return invalid;
	}
	round.keepInput(item);
	return { input: completed };
}
