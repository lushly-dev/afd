/** Phase 7 spike 0a (throwaway): the kit's `define` entries, which `bundle.ts` resolves to their built files. */
declare module '@lushly-dev/violet-elements/*/define' {
	export function defineVioletBadge(registry?: CustomElementRegistry): Promise<void>;
	export function defineVioletButton(registry?: CustomElementRegistry): Promise<void>;
	export function defineVioletCheckbox(registry?: CustomElementRegistry): Promise<void>;
	export function defineVioletDivider(registry?: CustomElementRegistry): Promise<void>;
	export function defineVioletEmptyState(registry?: CustomElementRegistry): Promise<void>;
	export function defineVioletIcon(registry?: CustomElementRegistry): Promise<void>;
	export function defineVioletOption(registry?: CustomElementRegistry): Promise<void>;
	export function defineVioletSelect(registry?: CustomElementRegistry): Promise<void>;
	export function defineVioletSwitch(registry?: CustomElementRegistry): Promise<void>;
	export function defineVioletTextArea(registry?: CustomElementRegistry): Promise<void>;
	export function defineVioletTextField(registry?: CustomElementRegistry): Promise<void>;
}
