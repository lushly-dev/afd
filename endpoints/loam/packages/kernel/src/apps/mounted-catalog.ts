/**
 * @fileoverview What discovery says a mounted instance serves (phase 5 specification, 7.6): its commands, its warnings and
 * its views, as the journal holds them and a replay registers them again. Types alone.
 */

import type { TrustedCallV1 } from '../scope/phase4-records.js';
import type { CommandFlags } from './exposure.js';
import type { MountedViewEntry } from './plain-mcp.js';

/** One command of a catalog: what discovery built, journaled so a replay rebuilds it (7.6). */
export interface CatalogCommandV1 extends CommandFlags {
	workspaceFolder?: string;
	/** What an agent's call of it does while its app is trusted, for one the manifest lists (#5633). */
	trust?: TrustedCallV1;
	/** Whether it sends something out, by its manifest or deployer (#5633, #6172). */
	sends?: true;
	/** Its manifest says that only a person may run it (#6402): closed to agents and apps, whatever opens the rest. */
	peopleOnly?: true;
	name: string;
	/** The server's own name for it. */
	tool: string;
	firstClass: boolean;
	title?: string;
	description: string;
	inputSchema: unknown;
	/**
	 * Discovery replaced the server's schema, omitted or with a root not an object's, with `{ type: 'object' }`: whether
	 * `{}` meets the server's own is not known, so no chord runs it (step 7's R11; the sixth and seventh rounds' 1).
	 * Discovery always says, so a journaled command that does not predates the flag (#1673; {@link journaledReplaced}).
	 */
	replaced?: boolean;
	undoable?: boolean;
	approval?: 'required';
	task?: 'optional' | 'required';
	/** The page its server names for it, `_meta.ui.resourceUri` (D270): a document's tab shows it. */
	page?: string;
}

export interface MountWarningV1 {
	code: string;
	message: string;
	suggestion: string;
}

export interface InstanceCatalogV1 {
	protocolVersion: string;
	/** The transport's word that its lane carries a person's approval (phase 5 specification, 7.2). */
	approvals?: true;
	/** Server advertised `capabilities.resources.subscribe === true` on a lane that supports subscriptions (#4861). */
	resourcesSubscribe?: true;
	toolStrategy?: string;
	/** Set when discovery fell back to plain MCP `tools/list` (phase 5 specification, 9.7, T43). */
	plainMcp?: true;
	/** Discovered `ui://` views when the deployer enabled `views = true` (phase 5 specification, 9.7). */
	views?: MountedViewEntry[];
	commands: CatalogCommandV1[];
	warnings: MountWarningV1[];
}
