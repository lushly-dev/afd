import { registerSystemCheckmarkIcon } from "../icon/generated/icons/system-checkmark";
import { registerSystemDismissIcon } from "../icon/generated/icons/system-dismiss";
import { defineVioletIcon } from "../icon/violet-icon.define";
import { defineVioletElement } from "../shared/define-element";
import { defineVioletSpinner } from "../spinner/violet-spinner.define";
import { VioletPlanSteps, violetPlanStepsDefinition } from "./violet-plan-steps";

/**
 * Defines `<violet-plan-steps>` in `registry`, after the elements it uses.
 * Defining it again in the same registry does nothing.
 *
 * @param registry - The registry to define it in: the global one unless a scoped registry is given.
 */
export async function defineVioletPlanSteps(
  registry: CustomElementRegistry = customElements,
): Promise<void> {
  await defineVioletIcon(registry);
  await defineVioletSpinner(registry);
  registerSystemCheckmarkIcon();
  registerSystemDismissIcon();
  await defineVioletElement(VioletPlanSteps, violetPlanStepsDefinition, registry);
}

await defineVioletPlanSteps();
