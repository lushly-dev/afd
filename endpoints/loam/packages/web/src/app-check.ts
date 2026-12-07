/**
 * @fileoverview The check the browser and desktop shells inject for `app-check` (phase 7 specification, section 9;
 * D213): phase 1's `checkApp` and `parseManifestToml` from `@lushly-dev/loam-cli/check`, and the surface rules from
 * `@lushly-dev/afd-testing/browser`. The kernel cannot import the CLI (the CLI → theme → kernel cycle), so the host
 * hands it this port. The module itself is the port (`AppCheckPortV1`), so the host's loader is a bare `import()`,
 * and it is a chunk of its own, loaded the first time `app-check` runs, never at first paint.
 */

import { validateCommandSurface } from '@lushly-dev/afd-testing/browser';
import type { AppCheckPortV1 } from '@lushly-dev/loam-kernel';

export { checkApp, parseManifestToml } from '@lushly-dev/loam-cli/check';

export const surface: NonNullable<AppCheckPortV1['surface']> = (commands) =>
	validateCommandSurface(commands).findings;
