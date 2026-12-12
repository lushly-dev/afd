import { registry } from '../registry.js';
import { proposalApplyCommand } from './apply.js';
import { proposalCreateCommand } from './create.js';
import { proposalDeclineCommand } from './decline.js';
import { proposalGetCommand } from './get.js';
import { proposalListCommand } from './list.js';
import { proposalRevertCommand } from './revert.js';

export { proposalCreateCommand } from './create.js';
export { proposalListCommand } from './list.js';
export { proposalGetCommand } from './get.js';
export { proposalApplyCommand } from './apply.js';
export { proposalDeclineCommand } from './decline.js';
export { proposalRevertCommand } from './revert.js';
export * from './protection.js';
export { MAX_PROPOSAL_PAGE } from './shared.js';

/** Register all `violet-proposal-*` commands on the shared registry (idempotent). */
export function registerProposalCommands(): void {
	if (!registry.get(proposalCreateCommand.name)) registry.register(proposalCreateCommand);
	if (!registry.get(proposalListCommand.name)) registry.register(proposalListCommand);
	if (!registry.get(proposalGetCommand.name)) registry.register(proposalGetCommand);
	if (!registry.get(proposalApplyCommand.name)) registry.register(proposalApplyCommand);
	if (!registry.get(proposalDeclineCommand.name)) registry.register(proposalDeclineCommand);
	if (!registry.get(proposalRevertCommand.name)) registry.register(proposalRevertCommand);
}
