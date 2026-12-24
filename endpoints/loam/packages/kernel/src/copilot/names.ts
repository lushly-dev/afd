/**
 * @fileoverview The copilot's names and fixed numbers (phase 5 specification, 3.4 and 3.5): its tables, its human
 * commands and queries, their exposure and a turn's default limits. Apart from `commands.ts`, which re-exports them,
 * so the commands' file holds the commands.
 */

/** The person's records (3.4, 9.5): sessions listed by `person`, turns and delegations by `session`. */
export const COPILOT_SESSION_TABLE = 'copilot-session';
export const COPILOT_TURN_TABLE = 'copilot-turn';

export const COPILOT_HUMAN_COMMANDS = Object.freeze([
	'copilot-session-start',
	'copilot-message-send',
	'copilot-turn-stop',
	'copilot-delegate',
] as const);
export const COPILOT_QUERIES = Object.freeze([
	'copilot-session-list',
	'copilot-session-get',
	'copilot-provider-list',
	'approval-health-get',
] as const);
export const COPILOT_EXPOSE = Object.freeze({
	palette: true,
	agent: false,
	mcp: false,
	cli: false,
});

/** The agent port's refusal, an internal command so it is journaled (3.2). */
export const COPILOT_PORT_REFUSE = 'copilot-port-refuse';

/** The kernel's own write of a settled turn: boot-only, so no person, app or agent reaches it. */
export const COPILOT_TURN_SETTLE = 'copilot-turn-settle';

/** 3.5: `copilot-message-send` with `wait` returns after this long with the turn still `running`. */
export const MESSAGE_WAIT_MS = 50_000;

export const TURN_LIMITS = Object.freeze({
	calls: 200,
	iterations: 50,
	seconds: 1_800,
	inputTokens: 4_000_000,
	outputTokens: 16_384,
});

export const TOOLS_MAX = 128;
