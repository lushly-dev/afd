import { defineVioletAlert } from "../alert/violet-alert.define";
import { defineVioletButton } from "../button/violet-button.define";
import { defineVioletElement } from "../shared/define-element";
import { defineVioletSpinner } from "../spinner/violet-spinner.define";
import { VioletUndoNotice, violetUndoNoticeDefinition } from "./violet-undo-notice";

/**
 * Defines `<violet-undo-notice>` in `registry`, after the elements it uses.
 * Defining it again in the same registry does nothing.
 *
 * @param registry - The registry to define it in: the global one unless a scoped registry is given.
 */
export async function defineVioletUndoNotice(
  registry: CustomElementRegistry = customElements,
): Promise<void> {
  await defineVioletAlert(registry);
  await defineVioletButton(registry);
  await defineVioletSpinner(registry);
  await defineVioletElement(VioletUndoNotice, violetUndoNoticeDefinition, registry);
}

await defineVioletUndoNotice();
