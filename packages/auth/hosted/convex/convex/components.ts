import type { ComponentApi as CoreApi } from '@convex-dev/auth/_generated/component.js';
import type { ComponentApi as EmailApi } from '@convex-dev/auth/components/email/_generated/component.js';
import type { ComponentApi as GithubApi } from '@convex-dev/auth/components/github/_generated/component.js';
import type { ComponentApi as PasswordApi } from '@convex-dev/auth/components/password/_generated/component.js';
import { componentsGeneric } from 'convex/server';

/**
 * The Convex Auth components convex.config.ts mounts, under their default names. The fixture
 * runs without generated code (`convex/_generated`), so it types them from the package's own
 * component APIs.
 */
export const components = componentsGeneric() as unknown as {
	auth: CoreApi;
	authEmail: EmailApi;
	authPassword: PasswordApi;
	authGithub: GithubApi;
};
