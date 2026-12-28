/**
 * @fileoverview What only a page with a connected app that lists documents needs (D263), as one chunk, which the first such
 * app or document loads: what the commands do with those documents, when the page asks, and what a document's tab shows.
 */

export { connectedMake } from '../documents/connected-make.js';
export {
	canOf,
	connectedSync,
	heldRefusal,
	madeOf,
	syncAsked,
} from '../documents/connected-sync.js';
export { documentPage } from './connected-page.js';
export { pageWatch } from './connected-watch.js';
