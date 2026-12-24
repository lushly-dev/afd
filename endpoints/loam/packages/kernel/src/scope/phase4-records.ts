/**
 * @fileoverview Shared phase 4 storage table names, section/key constants, and record shapes read across kernel
 * domains (`settings`, `identity`, `server`) without crossing domain boundaries (phase 5 step 16, 10.1.2).
 */

import type { Actor } from '@lushly-dev/afd-core';
import type {
	ConfirmationRecordV1,
	ConfirmationStateV1,
	NotificationV1,
} from '@lushly-dev/loam-sdk';

/** Workspace settings table (phase 4, 3.4). */
export const SETTING_TABLE = 'setting';

/** A stored setting value with its write metadata (phase 4, 3.3). */
export interface StoredSettingV1 {
	value: unknown;
	updatedAt: number;
	updatedBy: string;
}

/** A stored workspace/project settings row (phase 4, 3.4). */
export interface SettingRowV1 {
	id: string;
	workspace: string;
	section: string;
	level: 'workspace' | 'project';
	project?: string;
	values: Record<string, StoredSettingV1>;
	updatedAt: number;
	updatedBy: string;
}

/** The person's settings record (phase 4, 3.4): `{ [section]: { [key]: { value, updatedAt, updatedBy } } }`. */
export type PersonSettingsV1 = Record<string, Record<string, StoredSettingV1>>;

/** Autonomy table and person-cap section/key (phase 4, 4.1). */
export const AUTONOMY_TABLE = 'autonomy';
export const AUTONOMY_SECTION = 'loam.autonomy';
export const CAP_KEY = 'cap';

/** D41's three modes, strictest first. */
export const AUTONOMY_MODES = ['suggest', 'ask', 'act'] as const;
export type AutonomyModeV1 = (typeof AUTONOMY_MODES)[number];

/**
 * What an agent's call of a listed command does in a trusted app: `runs`; or asks first, since it cannot be undone or is
 * its server's to approve (`held`), since it sends something out (`sends`), or since it changes something and nobody says
 * what (`unsaid`).
 */
export type TrustedCallV1 = 'runs' | 'held' | 'sends' | 'unsaid';

/** A stored autonomy row (phase 4, 4.1). */
export interface AutonomyRowV1 {
	/** `<level>/<project or ->/<instance or *>/<command or *>`. */
	id: string;
	level: 'workspace' | 'project';
	project?: string;
	/** An instance, or `shell`; required with `command`. */
	instance?: string;
	/** A command `instance` registers. */
	command?: string;
	/**
	 * **Amended (step 8, R2):** the identity of the app the owner decided about, stored with a row naming an instance:
	 * `SHELL_IDENTITY` for the shell's, `plugin:<plugin id>` for a native or view app, and for a mounted instance
	 * `mounted:<app>:<transport>:<route>` as its deployment entry names its server. A row whose instance's identity
	 * changes is orphaned, and only the same identity backs it again.
	 */
	app?: string;
	/**
	 * The mode. **Amended (step 8):** absent only on the workspace's general row while it holds a `ceiling` alone, so an
	 * owner can let projects go further without changing the workspace's own mode from the default.
	 */
	mode?: AutonomyModeV1;
	/** The workspace's general row only. */
	ceiling?: AutonomyModeV1;
	/**
	 * Set when `command` or `instance` no longer exists, or the instance's app changed (R2). **Amended (step 8, R1):**
	 * ignored as a mode, but still a bound wherever it would apply, so flagging a row never loosens a resolution.
	 */
	orphan?: true;
	updatedAt: number;
	updatedBy: string;
}

/** Workspace experiment-enablement table, person section, and id syntax (phase 4, 5.1). */
export const EXPERIMENT_TABLE = 'experiment-enablement';
export const EXPERIMENTS_SECTION = 'loam.experiments';
export const EXPERIMENT_ID = /^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]{0,39}$/;

/** Shell notifications and confirmations table (phase 4, 10.1). */
export const NOTIFICATION_TABLE = 'notification';

/** A confirmation's row as the store keeps it: the record, and what the kernel alone reads, never listed. */
export type StoredConfirmation = NotificationV1 & {
	kind: 'confirmation';
	confirmation: ConfirmationRecordV1;
	/** The key (F4): the caller, the command, the input's digest and the scope, of one person in one workspace. */
	ckey: string;
	/** The copilot's key without its session (phase 5's 10.2.4, T11): the decline window holds across its sessions. */
	cdkey?: string;
	/** The actor that asked, and the interface it asked through: the shell's run is the same call (7.2). */
	cactor?: Actor;
	ciface: 'palette' | 'agent' | 'apps' | 'mcp';
	/**
	 * Who raised it, as the kernel tells callers apart (the trust review's R1): an app's instance, or the agent
	 * interface's bucket, one per person (the copilot and each named inbound client apart), since an agent's name is the
	 * caller's own choice. The key,
	 * the limits and who reads or withdraws it go by it; `source` and `confirmation.caller` only say who asked.
	 */
	cbucket: string;
	/** A decline in the slot, kept so the window holds across a reload and the inbox's path (blocker 6). */
	cslot?: true;
	/** The agent that raised it, by id (phase 5's 9.2 and 9.3): whom `event-list` and `shell-open` let read it. */
	raiserAgent?: string;
	/** The act's claim, as a notice's (step 5): a confirm runs once. */
	claim?: string;
	/** Mail F8 (§6.3): confirmation raised for `task-start`; confirming dispatches `task-start { command, input }`. */
	ctask?: true;
};

/** The fields a confirmation row carries that no list shows (phase 4, 10.2). */
export const KERNEL_ONLY_FIELDS = [
	'ckey',
	'cdkey',
	'cactor',
	'ciface',
	'cbucket',
	'cslot',
	'claim',
	'raiserAgent',
	'ctask',
] as const;

/** A confirmation's live state at `now` (phase 4, 7.2). */
export function stateNow(record: ConfirmationRecordV1, now: number): ConfirmationStateV1 {
	return record.state === 'pending' && now >= record.expiresAt ? 'expired' : record.state;
}
