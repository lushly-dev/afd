/**
 * @fileoverview What the title bar's count and the inbox both ask (phase 4 specification, 10.3): which calls change whose
 * inbox may be read. Its own module, so the count's chunk loads none of the inbox's.
 */

import type { KernelEvent } from '@lushly-dev/loam-kernel';

/**
 * A change of person, or of what they may enter (the reviews' item 4): the inbox and its count are read again, and
 * nothing read before stays on screen meanwhile.
 */
export const accessChanged = (event: KernelEvent): boolean =>
	event.actorChanged === true ||
	(event.success &&
		event.mutation &&
		/^(auth-|session-|member-|project-(update|archive|restore)$|workspace-app-set$|agent-member-)/.test(
			event.command
		));
