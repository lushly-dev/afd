/**
 * @fileoverview Whether the kernel's projection backs a port to the hosted server (phase 6 specification, 6.1; #3833).
 * The one decision `wireTrustRecords` routes by and `account-delete` cleans up by, so the two never disagree.
 */

/**
 * True when the deployment the kernel was given names the `hosted` host, or, with none, its boot does (`readBoot`'s
 * `hosted`). A kernel given neither, which an embedder may make, is not told its host, so its port decides. A port the
 * host gives is never enough on its own for a kernel that has a projection.
 */
export function projectionBacksPort(deps: {
	readonly deployment?: unknown;
	readonly boot?: { readonly hosted?: boolean } | undefined;
}): boolean {
	if (deps.deployment !== undefined)
		return (deps.deployment as { host?: { kind?: unknown } }).host?.kind === 'hosted';
	return deps.boot === undefined || deps.boot.hosted === true;
}
