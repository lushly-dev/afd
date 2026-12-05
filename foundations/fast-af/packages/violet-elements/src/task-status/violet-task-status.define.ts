import { defineVioletButton } from "../button/violet-button.define";
import { registerSystemCheckmarkIcon } from "../icon/generated/icons/system-checkmark";
import { registerSystemDismissIcon } from "../icon/generated/icons/system-dismiss";
import { registerSystemStopIcon } from "../icon/generated/icons/system-stop";
import { registerSystemWarningIcon } from "../icon/generated/icons/system-warning";
import { defineVioletIcon } from "../icon/violet-icon.define";
import { defineVioletElement } from "../shared/define-element";
import { defineVioletSpinner } from "../spinner/violet-spinner.define";
import { VioletTaskStatus, violetTaskStatusDefinition } from "./violet-task-status";

/**
 * Defines `<violet-task-status>` in `registry`, after the elements it uses.
 * Defining it again in the same registry does nothing.
 *
 * @param registry - The registry to define it in: the global one unless a scoped registry is given.
 */
export async function defineVioletTaskStatus(
  registry: CustomElementRegistry = customElements,
): Promise<void> {
  await defineVioletButton(registry);
  await defineVioletIcon(registry);
  await defineVioletSpinner(registry);
  registerSystemCheckmarkIcon();
  registerSystemDismissIcon();
  registerSystemStopIcon();
  registerSystemWarningIcon();
  await defineVioletElement(VioletTaskStatus, violetTaskStatusDefinition, registry);
}

await defineVioletTaskStatus();
