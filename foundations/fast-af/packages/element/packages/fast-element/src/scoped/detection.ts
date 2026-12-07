/**
 * Detection and polyfill loading for Scoped Custom Element Registries.
 */

import { isDevMode } from "../dev-mode.js";

declare global {
    interface GlobalThis {
        __scopedRegistryPolyfillApplied?: boolean;
        __scopedRegistryPolyfillPromise?: Promise<void>;
    }
}

/**
 * Robust feature detection for Scoped Custom Element Registries.
 *
 * @remarks
 * Tests the full API surface, not just the constructor existence.
 * This ensures the browser actually supports attaching a custom registry
 * to a shadow root, which is the critical functionality.
 *
 * @returns true if the browser supports scoped custom element registries
 *
 * @example
 * ```typescript
 * if (supportsScopedRegistries()) {
 *   const registry = new CustomElementRegistry();
 *   element.attachShadow({ mode: 'open', customElementRegistry: registry });
 * }
 * ```
 *
 * @public
 */
export function supportsScopedRegistries(): boolean {
    return scopedSupport() > 0;
}

/**
 * How a root attached with a new registry, under both keys, gets it: 2 when the root
 * reports it as `customElementRegistry` (native, or a polyfill that maps the standard
 * key), 1 when only as `registry` (the polyfill alone), 0 when not at all.
 */
function scopedSupport(): number {
    try {
        // Test 1: Can we construct a CustomElementRegistry?
        const reg = new CustomElementRegistry();

        // Test 2: Can we use it with attachShadow?
        const shadow = document.createElement("div").attachShadow({
            mode: "open",
            customElementRegistry: reg,
            registry: reg,
        } as ShadowRootInit) as ShadowRoot & {
            customElementRegistry?: CustomElementRegistry;
            registry?: CustomElementRegistry;
        };

        return shadow.customElementRegistry === reg ? 2 : shadow.registry === reg ? 1 : 0;
    } catch {
        return 0;
    }
}

/**
 * Idempotency-safe polyfill loading for Scoped Custom Element Registries.
 *
 * @remarks
 * Safe to call from multiple micro-frontend bundles. Uses a global flag
 * (`window.__scopedRegistryPolyfillApplied`) to prevent double-patching
 * which could corrupt the CustomElementRegistry prototype.
 *
 * If native support is detected, returns without loading the polyfill. If a polyfill
 * loaded elsewhere is detected, loads only the small module that maps the standard
 * `customElementRegistry` option onto it; a failure there rejects with the loader's own
 * error, and nothing is cached, so a later call retries.
 * On polyfill load failure, the flag is reset to allow retry on subsequent calls.
 *
 * @throws Error if the polyfill fails to load (network error, etc.)
 *
 * @example
 * ```typescript
 * // At app startup
 * await ensureScopedRegistrySupport();
 *
 * // Now safe to use scoped registries
 * const registry = new CustomElementRegistry();
 * ```
 *
 * @public
 */
export async function ensureScopedRegistrySupport(): Promise<void> {
    const scope = globalThis as typeof globalThis & {
        __scopedRegistryPolyfillApplied?: boolean;
        __scopedRegistryPolyfillPromise?: Promise<void>;
    };

    // Check native support first
    const support = scopedSupport();
    if (support) {
        // A polyfill loaded elsewhere (a host script, another bundle) reads only the older
        // key: map the standard one onto it without loading the polyfill again.
        if (support < 2) {
            (await import("./map.js")).default();
        }
        return;
    }

    if (scope.__scopedRegistryPolyfillPromise) {
        return scope.__scopedRegistryPolyfillPromise;
    }

    // Loads the polyfill and maps the standard key onto it (#4329).
    scope.__scopedRegistryPolyfillPromise = import("./polyfill.js")
        .then(() => {
            scope.__scopedRegistryPolyfillApplied = true;

            if (isDevMode()) {
                console.info("[fast-af] Scoped registry polyfill loaded successfully");
            }
        })
        .catch(e => {
            scope.__scopedRegistryPolyfillApplied = false;
            scope.__scopedRegistryPolyfillPromise = void 0;
            const error = new Error("[fast-af] Failed to load scoped registry polyfill");
            (error as Error & { cause?: unknown }).cause = e;
            throw error;
        });

    return scope.__scopedRegistryPolyfillPromise;
}
