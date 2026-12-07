/**
 * Loads `@webcomponents/scoped-custom-element-registry` and makes it honour the standard
 * `customElementRegistry` option (#4329). Imported only by `ensureScopedRegistrySupport()`,
 * where the browser lacks scoped registries.
 */
import "@webcomponents/scoped-custom-element-registry";
import mapStandardRegistryOption from "./map.js";

mapStandardRegistryOption();
