/**
 * @lushly-dev/loam-chrome/copilot: the copilot's panel (phase 5 specification, 2 and 3.2), a chunk of its own that
 * the shell loads when its agents' pane first opens (#5767).
 */

import type { FASTElement } from '@lushly-dev/fast-element';
import type { CopilotSideV1 } from '../agent-log/agent-log.js';
import type { AgentLogKernelV1 } from '../agent-log/log.js';
import { type LoamDesktopModelEmpty, mountDesktopEmptyModel } from './empty-model.js';
import {
	COPILOT_PANEL_DEFINITION,
	type CopilotPanelHostV1,
	type CopilotPanelKernelV1,
	LoamCopilotPanel,
} from './panel.js';

export { requestShellReload } from '../elements/reload-guard.js';
export { type ConversationViewV1, CopilotConversation } from './conversation.js';
export { LoamDesktopModelEmpty, mountDesktopEmptyModel } from './empty-model.js';
export { askCopilot, focusCopilot } from './focus.js';
export {
	type CopilotPanelHostV1,
	type CopilotPanelKernelV1,
	DESKTOP_KEY_MISSING_NOTICE,
	DESKTOP_NO_MODEL_NOTICE,
	LoamCopilotPanel,
	NO_MODEL_NOTICE,
	specialistWords,
	toolState,
} from './panel.js';

/** On the desktop, their log beside the copilot's side once its host takes agents from outside Loam (#5745). */
function besideAgents<T extends CopilotSideV1>(copilot: T, kernel: CopilotPanelKernelV1): T {
	void (async () => {
		const { agentLogOf } = await import('../agent-log/log.js');
		await agentLogOf(kernel as AgentLogKernelV1).served;
		const { mountAgentLog } = await import('../agent-log/index.js');
		await mountAgentLog(copilot, kernel as AgentLogKernelV1);
	})().catch(reportError);
	return copilot;
}

type DesktopSetupInvoke = (command: string, args: Record<string, unknown>) => Promise<unknown>;

/** Define the panel once, and put it in the shell's agents' pane in place of its empty state. */
export async function mountCopilotPanel(
	part: HTMLElement,
	options: {
		kernel: CopilotPanelKernelV1;
		host?: CopilotPanelHostV1 | undefined;
		desktop?: boolean | DesktopSetupInvoke | null | undefined;
		configure?: (() => void) | undefined;
	}
): Promise<LoamCopilotPanel | LoamDesktopModelEmpty> {
	const desktopInvoke = typeof options.desktop === 'function' ? options.desktop : null;
	if (!options.host && (options.configure || desktopInvoke)) {
		const configure =
			options.configure ??
			(() => {
				void desktopInvoke?.('setup_open', { section: 'models' }).catch(reportError);
			});
		const empty = await mountDesktopEmptyModel(part, configure);
		return options.desktop ? besideAgents(empty, options.kernel) : empty;
	}
	if (!customElements.get(COPILOT_PANEL_DEFINITION.name))
		await (LoamCopilotPanel as unknown as typeof FASTElement).define(COPILOT_PANEL_DEFINITION);
	const panel = part.ownerDocument.createElement(COPILOT_PANEL_DEFINITION.name) as LoamCopilotPanel;
	panel.kernel = options.kernel;
	panel.host = options.host ?? null;
	panel.desktop = Boolean(options.desktop);
	for (const empty of part.querySelectorAll(':scope > loam-empty-state'))
		empty.setAttribute('hidden', '');
	part.append(panel);
	return options.desktop ? besideAgents(panel, options.kernel) : panel;
}
