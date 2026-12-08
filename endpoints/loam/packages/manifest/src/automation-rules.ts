/**
 * @fileoverview `ui.automations` (phase 7 specification, 13.2; D230), served from manifest version 5: each rule beyond
 * the schema. A trigger's event is named within the app, once, with a payload schema held to 13.1's flat rules; an
 * action is one of the app's own commands, declared, not destructive and offered to agents. Each has a case in
 * `profile-cases.json`.
 */

import { flatSchemaProblem } from './document-rules.js';
import type { ManifestRefusalCode, ManifestV5 } from './types.js';

type Refuse = (
	code: ManifestRefusalCode,
	pointer: string,
	message: string,
	suggestion: string
) => void;

/** `ui.automations`' rules, for a manifest that passed the schema. */
export function automationRules(manifest: ManifestV5, refuse: Refuse): void {
	const automations = manifest.ui?.automations;
	if (!automations) return;
	if (manifest.plugin.kind === 'mounted') {
		refuse(
			'MANIFEST_SURFACE_KIND',
			'/ui/automations',
			"A mounted app offers no automations: its tools are a server's, and it publishes no events.",
			'Remove `ui.automations`, or make the app `native` or `view`.'
		);
		return;
	}
	const events = new Set<string>();
	(automations.triggers ?? []).forEach((trigger, index) => {
		const at = `/ui/automations/triggers/${index}`;
		if (events.has(trigger.event)) {
			refuse(
				'MANIFEST_DUPLICATE',
				`${at}/event`,
				`The event \`${trigger.event}\` is declared twice.`,
				'Declare each event once.'
			);
		}
		events.add(trigger.event);
		const [below, problem] = flatSchemaProblem(trigger.schema) ?? [];
		if (problem !== undefined) {
			refuse(
				'MANIFEST_KIT_SCHEMA_REFUSED',
				`${at}/schema${below}`,
				`This payload \`schema\` is refused: ${problem}.`,
				'Keep the schema flat: an object of 1 to 32 typed properties, with no nesting.'
			);
		}
	});
	const commands = new Map((manifest.commands ?? []).map((command) => [command.name, command]));
	(automations.actions ?? []).forEach((name, index) => {
		const at = `/ui/automations/actions/${index}`;
		const command = commands.get(name);
		if (!command) {
			refuse(
				'MANIFEST_COMMAND_UNKNOWN',
				at,
				`\`${name}\` is not a command of this app.`,
				"Name one of the app's own `[[commands]]`."
			);
			return;
		}
		// Offered to agents as the kernel reads it: `expose.agent` not false, and no `tool_meta.ui.visibility` without `model`.
		const visibility = (command.tool_meta?.ui as { visibility?: unknown } | undefined)?.visibility;
		const hidden = Array.isArray(visibility) && !visibility.includes('model');
		if (command.destructive === true || command.expose?.agent === false || hidden) {
			refuse(
				'MANIFEST_KEY_REFUSED',
				at,
				`\`${name}\` cannot be an automation's action: an action is not \`destructive\` and is offered to agents (13.2).`,
				'Name a command that is not destructive, with `expose.agent` true and, if it sets `tool_meta.ui.visibility`, `model` in it.'
			);
		}
	});
}
