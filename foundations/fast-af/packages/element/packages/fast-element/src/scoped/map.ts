/**
 * The standard `customElementRegistry` option for the scoped registry polyfill, loaded
 * only where `ensureScopedRegistrySupport()` finds the polyfill in use.
 */

/**
 * Makes the polyfill honour the standard `customElementRegistry` option.
 *
 * @remarks
 * `@webcomponents/scoped-custom-element-registry` 0.0.x reads only the older
 * `registry` (or `customElements`) key on `attachShadow`, so a root attached
 * with only the standard key silently falls back to the global registry
 * (#4329). This wraps the polyfilled `attachShadow` to copy the standard key
 * to `registry` and drop it from the init, since the native implementation
 * cannot accept a polyfill registry object. It also exposes the registry as
 * `customElementRegistry` on the root when the browser does not.
 */
export default function mapStandardRegistryOption(): void {
    const proto = Element.prototype as Element & {
        __fastAfRegistryOptionMapped?: boolean;
    };
    if (proto.__fastAfRegistryOptionMapped) {
        return;
    }
    const polyfilledAttachShadow = proto.attachShadow;
    proto.attachShadow = function (this: Element, init: ShadowRootInit) {
        const { customElementRegistry, ...rest } = init as ShadowRootInit & {
            customElementRegistry?: CustomElementRegistry | null;
        };
        const mapped = rest as ShadowRootInit & {
            registry?: CustomElementRegistry;
            customElements?: CustomElementRegistry;
        };
        // `null` asks for a root whose registry is set later; the polyfill has no such
        // state, so only a real registry is mapped and a `null` init passes through.
        if (customElementRegistry === null) {
            return polyfilledAttachShadow.call(this, init);
        }
        if (
            customElementRegistry !== undefined &&
            mapped.registry === undefined &&
            mapped.customElements === undefined
        ) {
            mapped.registry = customElementRegistry;
        }
        const shadowRoot = polyfilledAttachShadow.call(this, mapped) as ShadowRoot & {
            customElementRegistry?: CustomElementRegistry | null;
            registry?: CustomElementRegistry;
        };
        // Whichever key named it, expose the root's registry under the standard name.
        if (
            shadowRoot.registry !== undefined &&
            shadowRoot.customElementRegistry !== shadowRoot.registry
        ) {
            try {
                Object.defineProperty(shadowRoot, "customElementRegistry", {
                    configurable: true,
                    value: shadowRoot.registry,
                });
            } catch {
                // Defensive: only a frozen root or an own non-configurable property would
                // refuse this, and the polyfill makes neither. `registry` still works.
            }
        }
        return shadowRoot;
    };
    Object.defineProperty(proto, "__fastAfRegistryOptionMapped", { value: true });
}
