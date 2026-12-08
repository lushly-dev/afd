/**
 * @fileoverview The server kernel's parts, loaded together by `trust-wiring.ts`'s one import: phase 6's trust records
 * and phase 7's team versions (its 10.5). The team versions are the builder domain's (they check and digest an
 * artifact as the builder does), which the `server` domain may not import, so they meet here, in `late/`.
 */

import { wireTeamVersions as wire } from '../builder/team-server.js';
import { DOCUMENT_KIT } from './command-kit.js';

export * from '../server/trust-records.js';

/** The team commands on the server's kernel, with the document kit. */
export const wireTeamVersions = (
	byName: Parameters<typeof wire>[0],
	deps: Parameters<typeof wire>[1],
	personKey: Parameters<typeof wire>[2]
): ReturnType<typeof wire> => wire(byName, deps, personKey, DOCUMENT_KIT);
