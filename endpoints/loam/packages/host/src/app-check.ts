/**
 * @fileoverview The check the hosted server injects into its kernel (phase 7 specification, 10.5; D213, D223): phase
 * 1's `checkApp` and `parseManifestToml` from `@lushly-dev/loam-cli/check`, and the surface rules from
 * `@lushly-dev/afd-testing/browser`, as `web`'s `app-check.ts` gives the browser's. `app-version-offer` checks an offer's
 * files with it and links their bundles with the server's own copy of the SDK's remote entry; it never runs them. The
 * module itself is the port (`AppCheckPortV1`), loaded the first time an offer arrives.
 */

import { validateCommandSurface } from '@lushly-dev/afd-testing/browser';
import type { AppCheckPortV1 } from '@lushly-dev/loam-kernel';

export { checkApp, parseManifestToml } from '@lushly-dev/loam-cli/check';

export const surface: NonNullable<AppCheckPortV1['surface']> = (commands) =>
	validateCommandSurface(commands).findings;
