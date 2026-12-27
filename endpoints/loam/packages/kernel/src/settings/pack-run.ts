/**
 * @fileoverview An agent pack's prompt commands run from the palette (phase 5's 9.6, T42): parameter entry, where one
 * has any, then a confirmation of the rendered text, then `copilot-message-send`. `palette-run` loads it with the first
 * of them, or once the palette lists one; it shares the prompts a fill has taken and those that are spent.
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import type { OverlayRefV1, PromptInputV1 } from '@lushly-dev/loam-sdk';
import type { ScopeV1 } from '../scope/records.js';
import type { ConfirmationDeps } from './confirmations.js';
import type { PaletteRunInput, PaletteRunShared } from './palette-run.js';

export interface PackRunShared extends Pick<PaletteRunShared, 'fail' | 'scopeOf' | 'consumed'> {
	/** The prompts spent, which no later fill runs. */
	dead: Set<string>;
	notOpen(prompt: string): CommandResult<never>;
	withoutSeq(result: CommandResult): CommandResult;
	/** Rendered pack command confirmations awaiting explicit human approval before `copilot-message-send` (9.6). */
	packConfirm: Map<string, { text: string; scope: ScopeV1 }>;
	/** Refused for the prompt already open, journaled in the order it happened. */
	busy(context: CommandContext): CommandResult<never>;
	/** Whether `prompt` is the shell's, open for `command`, and no fill has taken or spent it. */
	opensFor(prompt: string, command: string): boolean;
	/** Opens the shell's prompt for `command`; as a replay does, with nothing of the pack's, where no more is said. */
	openPackPrompt(
		context: CommandContext,
		command: string,
		scope: ScopeV1,
		title?: string,
		body?: string,
		schema?: PromptInputV1['schema'],
		confirmLabel?: string
	): OverlayRefV1;
}

export function createPackRun(deps: ConfirmationDeps, shared: PackRunShared) {
	const { kit, overlays } = deps;
	const { fail, scopeOf, consumed, dead, notOpen, withoutSeq, packConfirm } = shared;
	const { busy, opensFor, openPackPrompt } = shared;
	const prunePackConfirm = () => {
		for (const id of [...packConfirm.keys()]) if (!overlays.get(id)) packConfirm.delete(id);
	};

	return async (
		input: PaletteRunInput,
		context: CommandContext,
		traceId: string
	): Promise<CommandResult<unknown>> => {
		if (input.suggestion !== undefined) {
			return fail(
				'VALIDATION_ERROR',
				'Pack palette commands cannot be run as copilot suggestions',
				'Run the pack command from the palette directly'
			);
		}
		const currentScope = scopeOf(context);
		if (input.prompt === undefined) {
			if (input.input !== undefined) {
				return fail(
					'VALIDATION_ERROR',
					'input fills an open prompt, which prompt names',
					'Open the prompt with palette-run { command } first'
				);
			}
			const packCmd = deps.packCommand?.(input.command, currentScope);
			if (!packCmd) {
				return fail(
					'COMMAND_NOT_FOUND',
					`'${input.command}' is not an agent pack command available here`,
					'Search the palette with palette-search'
				);
			}
			if (overlays.modalOpen()) return busy(context);
			if (!packCmd.hasParameters) {
				const rendered = packCmd.render({});
				if (!rendered.ok) {
					return fail(
						'VALIDATION_ERROR',
						`The input does not fit '${input.command}': ${rendered.message}`,
						'Fix the pack command template'
					);
				}
				const prompt = openPackPrompt(
					context,
					input.command,
					currentScope,
					packCmd.title,
					`${packCmd.description}\n\nSends to copilot:\n${rendered.text}`
				);
				packConfirm.set(prompt.overlayId, { text: rendered.text, scope: currentScope });
				prunePackConfirm();
				return kit.success({ prompt });
			}
			const prompt = openPackPrompt(
				context,
				input.command,
				currentScope,
				packCmd.title,
				`${packCmd.description}\n\nTemplate:\n${packCmd.template}`,
				packCmd.schema,
				'Review message'
			);
			packConfirm.delete(prompt.overlayId);
			prunePackConfirm();
			return kit.success({ prompt });
		}
		const asked = overlays.forOf(input.prompt);
		const packScope = asked?.scope ?? currentScope;
		const packCmd = deps.packCommand?.(input.command, packScope);
		const pending = packConfirm.get(input.prompt);
		if (!opensFor(input.prompt, input.command) || !packCmd || !deps.runPackPrompt) {
			return notOpen(input.prompt);
		}
		if (!pending) {
			// Step 2 for parameterized pack commands: render exact substituted prompt and require explicit human confirmation BEFORE calling copilot-message-send (T42).
			const rendered = packCmd.render(input.input ?? {});
			if (!rendered.ok) {
				(context as { replay?: string }).replay = 'recorded';
				return fail(
					'VALIDATION_ERROR',
					`The input does not fit '${input.command}': ${rendered.message}`,
					'Correct the input in the prompt, then send it again',
					{ details: { overlay: input.prompt } }
				);
			}
			const providerMissing = deps.checkPackPromptProvider?.();
			if (providerMissing) {
				(context as { replay?: string }).replay = 'recorded';
				return providerMissing;
			}
			overlays.close(input.prompt, 'confirm', 'replaced');
			const prompt = openPackPrompt(
				context,
				input.command,
				packScope,
				packCmd.title,
				`${packCmd.description}\n\nSends to copilot:\n${rendered.text}`
			);
			packConfirm.set(prompt.overlayId, { text: rendered.text, scope: packScope });
			prunePackConfirm();
			return kit.success({ prompt });
		}
		if (input.input !== undefined && JSON.stringify(input.input) !== '{}') {
			(context as { replay?: string }).replay = 'recorded';
			return fail(
				'VALIDATION_ERROR',
				'This confirmation sends the rendered message as shown',
				'Confirm without extra input, or cancel to change parameters'
			);
		}
		const providerMissing = deps.checkPackPromptProvider?.();
		if (providerMissing) {
			(context as { replay?: string }).replay = 'recorded';
			return providerMissing;
		}
		const promptId = input.prompt;
		consumed.add(promptId);
		packConfirm.delete(promptId);
		dead.add(promptId);
		const fields: Record<string | symbol, unknown> = {
			origin: traceId,
			...(context.actor !== undefined ? { actor: context.actor } : {}),
			scope: pending.scope,
		};
		let result: CommandResult;
		try {
			const closed = await deps.runBoot('prompt-settle', { close: promptId, reason: 'user' });
			if (!closed.success) return closed;
			result = await deps.runPackPrompt(pending.text, pending.scope, fields);
		} finally {
			consumed.delete(promptId);
		}
		return withoutSeq(result);
	};
}
