/** Types for `frame-out.mjs` (#4766). */

/** Runs `write(dir)` on an empty staging folder beside `out`, then replaces `out` with it whole. */
export function buildInto(out: string, write: (dir: string) => Promise<void>): Promise<void>;
