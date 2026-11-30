import { defineVioletAlert } from "../alert/violet-alert.define";
import { defineVioletButton } from "../button/violet-button.define";
import { defineVioletDialog } from "../dialog/violet-dialog.define";
import { defineVioletElement } from "../shared/define-element";
import { defineVioletSpinner } from "../spinner/violet-spinner.define";
import { VioletConfirmDialog, violetConfirmDialogDefinition } from "./violet-confirm-dialog";

/**
 * Defines `<violet-confirm-dialog>` in `registry`, after the elements it uses.
 * Defining it again in the same registry does nothing.
 *
 * @param registry - The registry to define it in: the global one unless a scoped registry is given.
 */
export async function defineVioletConfirmDialog(
  registry: CustomElementRegistry = customElements,
): Promise<void> {
  await defineVioletAlert(registry);
  await defineVioletButton(registry);
  await defineVioletDialog(registry);
  await defineVioletSpinner(registry);
  await defineVioletElement(VioletConfirmDialog, violetConfirmDialogDefinition, registry);
}

await defineVioletConfirmDialog();
