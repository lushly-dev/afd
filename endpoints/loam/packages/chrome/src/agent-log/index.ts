/**
 * @fileoverview The tab that shows what agents outside Loam do, beside the copilot (#5745): a chunk of its own, which the
 * panel loads once its host takes such agents. No browser loads it, since none can reach one.
 */

import type { FASTElement } from '@lushly-dev/fast-element';
import { AGENT_LOG_DEFINITION, type CopilotSideV1, LoamAgentLog } from './agent-log.js';
import { type AgentLogKernelV1, agentLogOf } from './log.js';

/** Put the tabs above the copilot's side of the panel. */
export async function mountAgentLog(
	copilot: CopilotSideV1,
	kernel: AgentLogKernelV1
): Promise<LoamAgentLog> {
	if (!customElements.get(AGENT_LOG_DEFINITION.name))
		await (LoamAgentLog as unknown as typeof FASTElement).define(AGENT_LOG_DEFINITION);
	const made = copilot.ownerDocument.createElement(AGENT_LOG_DEFINITION.name) as LoamAgentLog;
	made.kernel = kernel;
	made.log = agentLogOf(kernel);
	made.copilot = copilot;
	copilot.before(made);
	return made;
}
