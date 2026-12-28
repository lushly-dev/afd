/**
 * @fileoverview What only a page with a connected app that lists documents needs (D263), as one chunk, which the first such
 * app or document loads: what the commands do with those documents, and when the page asks.
 */

export {
	connectedSync,
	heldRefusal,
	openHeld,
	syncAsked,
} from '../documents/connected-sync.js';
export { pageWatch } from './connected-watch.js';
