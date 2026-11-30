import { defineVioletEmptyState } from "../empty-state/violet-empty-state.define";
import { defineVioletErrorNotice } from "../error-notice/violet-error-notice.define";
import { defineVioletElement } from "../shared/define-element";
import { defineVioletSkeleton } from "../skeleton/violet-skeleton.define";
import { VioletCollectionState, violetCollectionStateDefinition } from "./violet-collection-state";

/**
 * Defines `<violet-collection-state>` in `registry`, after the elements it uses.
 * Defining it again in the same registry does nothing.
 *
 * @param registry - The registry to define it in: the global one unless a scoped registry is given.
 */
export async function defineVioletCollectionState(
  registry: CustomElementRegistry = customElements,
): Promise<void> {
  await defineVioletEmptyState(registry);
  await defineVioletErrorNotice(registry);
  await defineVioletSkeleton(registry);
  await defineVioletElement(VioletCollectionState, violetCollectionStateDefinition, registry);
}

await defineVioletCollectionState();
