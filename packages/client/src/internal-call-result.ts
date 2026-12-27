/**
 * @fileoverview Internal entry point exposing `callResult` to sibling AFD packages
 * (such as `@lushly-dev/afd-cli`) so tool-call results are read in one place.
 */

export { callResult } from './tool-outcomes.js';
