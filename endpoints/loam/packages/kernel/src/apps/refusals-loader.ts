/**
 * @fileoverview The manifest's refusal mapping, imported only when a manifest's schema refuses it (#3143), so a
 * healthy deployment never fetches the `refusals` chunk. A module of its own so a test can make the import fail.
 */

export const loadRefusals = () => import('@lushly-dev/loam-manifest/refusals');
