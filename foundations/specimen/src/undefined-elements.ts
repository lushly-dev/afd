/**
 * How a capture records a custom element nothing defines. The page writes the sentence among its
 * limitations and a page check reads the tags back, so both use this module.
 */
const SENTENCE = /^Custom element <([^>]+)> was still undefined when captured\.$/;

export const undefinedElement = (tag: string): string =>
	`Custom element <${tag}> was still undefined when captured.`;

/** The tags a capture's limitations name as undefined. */
export const undefinedElementsIn = (limitations: readonly string[]): string[] =>
	limitations.flatMap((limitation) => limitation.match(SENTENCE)?.[1] ?? []);
