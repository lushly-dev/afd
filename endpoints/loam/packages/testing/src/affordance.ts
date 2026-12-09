/**
 * @fileoverview `gradeAffordance` (phase 7 specification, 13.3; D233): whether a model picks an app's commands from
 * what it is shown of them. Each prompt is one request to `model`, a phase 5 provider (the test provider in CI, a real
 * one as an operator step), through the copilot's own runtime and the kernel's trusted half of its ports, exactly as
 * `app-check` grades a draft in the shell; no picked command runs.
 */

import { createInProcessLauncher } from '@lushly-dev/loam-copilot';
import {
	AFFORDANCE_SYSTEM,
	type AffordanceGradeV1,
	type AffordanceToolV1,
	artifactAffordanceTools,
	declaredCommands,
	deploymentAffordanceTools,
	gradeAffordanceCore,
	readAffordanceFile,
} from '@lushly-dev/loam-kernel/affordance';
import { type CopilotProviderV1, createCopilotHost } from '@lushly-dev/loam-kernel/copilot';

/** A phase 5 provider: its identity, never a key, and a transport that answers a request body with its stream. */
export interface AffordanceModelV1 {
	provider: CopilotProviderV1;
	send(
		body: Record<string, unknown>,
		signal: AbortSignal
	): Promise<{ status: number; body: AsyncIterable<Uint8Array> }>;
}

export interface GradeAffordanceOptions {
	/** The app's manifest as read (`readAppManifest` from `@lushly-dev/loam-cli`): its `commands` are graded. */
	manifest: unknown;
	/** `tests/affordance.json`, as text or parsed. */
	prompts: string | { prompts: unknown };
	model: AffordanceModelV1;
	/**
	 * How the model is shown the commands: `deployment` (the default) as the copilot shows any app's (phase 5's 4.5),
	 * with their own descriptions; `artifact` as it shows a builder's app's (3.7), by name, the shell's line and
	 * structural schemas alone.
	 */
	form?: 'deployment' | 'artifact';
}

/** The grade, or the refusals of a prompt file that breaks 13.3's rules. */
export type GradeAffordanceResult =
	| { ok: true; affordance: Omit<AffordanceGradeV1, 'digest'>; shown: AffordanceToolV1[] }
	| { ok: false; refusals: Array<{ code: string; key?: string; message: string }> };

/**
 * Grade `manifest`'s commands against `prompts` with `model` (13.3). A request the provider fails rejects with its code;
 * a prompt file that breaks 13.3's rules answers its refusals, as `app-check` gives them.
 */
export async function gradeAffordance(
	options: GradeAffordanceOptions
): Promise<GradeAffordanceResult> {
	const text =
		typeof options.prompts === 'string' ? options.prompts : JSON.stringify(options.prompts);
	const read = readAffordanceFile(text, declaredCommands(options.manifest));
	if ('refusals' in read) return { ok: false, refusals: read.refusals };
	const id = (options.manifest as { plugin?: { id?: unknown } } | null)?.plugin?.id;
	const shown =
		options.form === 'artifact'
			? artifactAffordanceTools(options.manifest, typeof id === 'string' ? id : 'app')
			: deploymentAffordanceTools(options.manifest);
	const host = createCopilotHost({
		launcher: createInProcessLauncher(),
		transport: { send: (_provider, body, signal) => options.model.send(body, signal) },
	});
	try {
		const score = await gradeAffordanceCore({
			commands: shown,
			prompts: read.prompts,
			async pick(prompt, commands) {
				const answer = await host.pick({
					provider: options.model.provider,
					system: AFFORDANCE_SYSTEM,
					prompt,
					tools: commands,
				});
				if (!answer.ok)
					throw Object.assign(new Error(`The provider failed a grading request: ${answer.code}`), {
						code: answer.code,
					});
				return answer.picked;
			},
		});
		return { ok: true, affordance: { ...score, model: options.model.provider.model }, shown };
	} finally {
		host.reset();
	}
}
