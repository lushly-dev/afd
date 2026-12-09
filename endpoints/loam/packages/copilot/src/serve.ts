/**
 * @fileoverview A session's runtime over its three ports (phase 5 specification, 3.2): a run arrives on the panel
 * port with the kernel's history, its events go back out on it, and it ends with one `end` message. The runtime
 * learns nothing else: a stopped run is aborted, and its later events are dropped by the kernel's half.
 */

import { AgentPort, ModelPort } from './ports.js';
import type {
	AgUiEventV1,
	AttachedContentV1,
	ContextMessageV1,
	CopilotProviderV1,
	CopilotRuntimeV1,
	DirectDelegationRunV1,
	PackSkillContextV1,
	PortLike,
	RuntimePortsV1,
	SpecialistDescriptorV1,
	ToolDescriptorV1,
} from './types.js';

interface RunMessage {
	key: 'run';
	runId: string;
	threadId: string;
	text: string;
	history: ContextMessageV1[];
	attachments?: AttachedContentV1[];
	provider: CopilotProviderV1;
	specialists?: SpecialistDescriptorV1[];
	packSkills?: PackSkillContextV1[];
	preamble?: string;
	nonce?: string;
	limits?: { iterations?: number; outputTokens?: number; delegations?: number; seconds?: number };
}

/** Phase 7's grading request (13.3): one prompt, answered by the model's first tool call. */
interface PickMessage {
	key: 'affordance-pick';
	runId: string;
	provider: CopilotProviderV1;
	system: string;
	prompt: string;
	tools: ToolDescriptorV1[];
}

interface DirectDelegationMessage {
	key: 'run-delegation';
	runId: string;
	threadId: string;
	provider: CopilotProviderV1;
	nonce?: string;
	delegation: DirectDelegationRunV1;
}

/** Serve one session's ports with `runtime`. Returns a stop, which aborts every run. */
export function serveRuntime(ports: RuntimePortsV1, runtime: CopilotRuntimeV1): () => void {
	const agent = new AgentPort(ports.agent);
	const model = new ModelPort(ports.model);
	const runs = new Map<string, AbortController>();
	const post = (message: Record<string, unknown>) => {
		try {
			ports.panel.postMessage(message);
		} catch {
			// An event that does not clone is sent as JSON.
			ports.panel.postMessage(JSON.parse(JSON.stringify(message)));
		}
	};

	async function run(message: RunMessage): Promise<void> {
		const controller = new AbortController();
		runs.set(message.runId, controller);
		let state: 'done' | 'failed' | 'limit' = 'done';
		let code: string | undefined;
		try {
			const tools = await agent.listCommands();
			const events = runtime.turn(
				{
					session: { id: message.threadId },
					runId: message.runId,
					provider: message.provider,
					history: message.history,
					text: message.text,
					...(message.attachments && message.attachments.length > 0
						? { attachments: message.attachments }
						: {}),
					tools,
					...(message.specialists && message.specialists.length > 0
						? { specialists: message.specialists }
						: {}),
					...(message.packSkills && message.packSkills.length > 0
						? { packSkills: message.packSkills }
						: {}),
					...(typeof message.preamble === 'string' ? { preamble: message.preamble } : {}),
					...(message.nonce !== undefined ? { nonce: message.nonce } : {}),
					...(message.limits ? { limits: message.limits } : {}),
				},
				{ agent, model, signal: controller.signal }
			);
			for await (const event of events) {
				if (controller.signal.aborted) break;
				post({ key: 'event', runId: message.runId, event });
				if (event.type === 'RUN_ERROR') {
					state = 'failed';
					code = typeof event.code === 'string' ? event.code : undefined;
				}
				if (event.type === 'RUN_FINISHED' && loopStopped(event)) state = 'limit';
			}
		} catch (error) {
			state = 'failed';
			code = (error as { code?: string })?.code;
		} finally {
			runs.delete(message.runId);
		}
		if (!controller.signal.aborted)
			post({ key: 'end', runId: message.runId, state, code: code ?? 'RUN_ERROR' });
	}

	/** One grading request (13.3): its answer is `picked`, with the call's name and input, none, or the failure's code. */
	async function pick(message: PickMessage): Promise<void> {
		const controller = new AbortController();
		runs.set(message.runId, controller);
		let answer: Record<string, unknown>;
		try {
			if (!runtime.pick)
				throw Object.assign(new Error('No pick'), { code: 'COPILOT_PORT_REFUSED' });
			const picked = await runtime.pick(
				{
					provider: message.provider,
					system: message.system,
					prompt: message.prompt,
					tools: message.tools,
				},
				{ model, signal: controller.signal }
			);
			answer = picked ? { name: picked.name, input: picked.input } : {};
		} catch (error) {
			const code = (error as { code?: unknown })?.code;
			answer = { code: typeof code === 'string' ? code : 'RUN_ERROR' };
		} finally {
			runs.delete(message.runId);
		}
		if (!controller.signal.aborted) post({ key: 'picked', runId: message.runId, ...answer });
	}

	async function runDelegation(
		message: DirectDelegationMessage,
		transferred: readonly PortLike[] | undefined
	): Promise<void> {
		const controller = new AbortController();
		runs.set(message.runId, controller);
		let state: 'done' | 'failed' | 'limit' = 'done';
		let code: string | undefined;
		const [childAgentPort, childModelPort] = transferred ?? [];
		let childAgent: AgentPort | undefined;
		let childModel: ModelPort | undefined;
		try {
			if (!runtime.delegate || !childAgentPort || !childModelPort) {
				state = 'failed';
				code = 'COPILOT_PORT_REFUSED';
			} else {
				childAgent = new AgentPort(childAgentPort, controller.signal);
				childModel = new ModelPort(childModelPort, controller.signal);
				const events = runtime.delegate(
					{
						session: { id: message.threadId },
						runId: message.runId,
						provider: message.provider,
						...(message.nonce !== undefined ? { nonce: message.nonce } : {}),
						delegation: message.delegation,
					},
					{ agent: childAgent, model: childModel, signal: controller.signal }
				);
				for await (const event of events) {
					if (controller.signal.aborted) break;
					post({ key: 'event', runId: message.runId, event });
					if (event.type === 'RUN_ERROR') {
						const errCode = typeof event.code === 'string' ? event.code : undefined;
						state = errCode === 'DELEGATION_LIMIT_EXCEEDED' ? 'limit' : 'failed';
						code = errCode;
					}
					if (event.type === 'RUN_FINISHED' && loopStopped(event)) {
						state = 'limit';
						code = 'DELEGATION_LIMIT_EXCEEDED';
					}
				}
			}
		} catch (error) {
			const errCode = (error as { code?: string })?.code;
			state = errCode === 'DELEGATION_LIMIT_EXCEEDED' ? 'limit' : 'failed';
			code = errCode;
		} finally {
			runs.delete(message.runId);
			childAgent?.close();
			childModel?.close();
			childAgentPort?.close?.();
			childModelPort?.close?.();
		}
		if (!controller.signal.aborted)
			post({ key: 'end', runId: message.runId, state, code: code ?? 'RUN_ERROR' });
	}

	ports.panel.onmessage = ({ data, ports: transferred }) => {
		const message = (data ?? {}) as Omit<Partial<RunMessage>, 'key'> & {
			key?: string;
			runId?: string;
		};
		if (message.key === 'abort' && typeof message.runId === 'string') {
			runs.get(message.runId)?.abort();
			return;
		}
		if (message.key === 'run' && typeof message.runId === 'string') void run(message as RunMessage);
		if (message.key === 'affordance-pick' && typeof message.runId === 'string')
			void pick(message as unknown as PickMessage);
		if (message.key === 'run-delegation' && typeof message.runId === 'string') {
			void runDelegation(message as unknown as DirectDelegationMessage, transferred);
		}
	};

	return () => {
		for (const controller of runs.values()) controller.abort();
	};
}

/** TanStack marks the last `RUN_FINISHED` of a run its loop strategy stopped (S103). */
function loopStopped(event: AgUiEventV1): boolean {
	const tanstack = (event.metadata as { tanstack?: { loopStopped?: boolean } } | undefined)
		?.tanstack;
	return event.loopStopped === true || tanstack?.loopStopped === true;
}
