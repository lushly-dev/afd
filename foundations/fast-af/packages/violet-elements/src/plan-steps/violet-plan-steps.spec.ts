import { afterEach, describe, expect, it } from "vitest";

import "./violet-plan-steps.define";
import type { VioletPlanStep, VioletPlanSteps } from "./violet-plan-steps";

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function settle(): Promise<void> {
  await nextFrame();
  await nextFrame();
}

async function renderPlan(steps: VioletPlanStep[], attrs = ""): Promise<VioletPlanSteps> {
  document.body.innerHTML = `<violet-plan-steps ${attrs}></violet-plan-steps>`;
  await customElements.whenDefined("violet-plan-steps");
  const plan = document.querySelector("violet-plan-steps") as VioletPlanSteps;
  plan.steps = steps;
  await settle();
  return plan;
}

function parts(plan: VioletPlanSteps, name: string): HTMLElement[] {
  return [...(plan.shadowRoot?.querySelectorAll<HTMLElement>(`[part="${name}"]`) ?? [])];
}

const steps: VioletPlanStep[] = [
  { id: "fetch", label: "Fetch sources", status: "complete" },
  { id: "validate", label: "Validate records", status: "in_progress" },
  { id: "save", label: "Save results", status: "pending" },
];

describe("violet-plan-steps", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("defaults to an empty plan named Plan with an empty status region", async () => {
    const plan = await renderPlan([]);
    expect(plan.label).toBe("Plan");
    const [summary] = parts(plan, "summary");
    expect(summary?.getAttribute("role")).toBe("status");
    expect(summary?.textContent).toBe("");
    expect(parts(plan, "steps")[0]?.getAttribute("aria-label")).toBe("Plan");
    expect(parts(plan, "step")).toHaveLength(0);
  });

  it("names each step and its state in an ordered list, marking the step under way", async () => {
    const plan = await renderPlan(steps, 'label="Import plan"');
    const list = parts(plan, "steps")[0];
    expect(list?.tagName).toBe("OL");
    expect(list?.getAttribute("aria-label")).toBe("Import plan");
    const items = parts(plan, "step");
    expect(items.map((item) => item.dataset.status)).toEqual([
      "complete",
      "in_progress",
      "pending",
    ]);
    expect(parts(plan, "step-label").map((label) => label.textContent)).toEqual([
      "Fetch sources",
      "Validate records",
      "Save results",
    ]);
    expect(parts(plan, "step-state").map((state) => state.textContent)).toEqual([
      "Done",
      "In progress",
      "Pending",
    ]);
    expect(items.map((item) => item.getAttribute("aria-current"))).toEqual([null, "step", null]);
    expect(
      parts(plan, "marker").every((marker) => marker.getAttribute("aria-hidden") === "true"),
    ).toBe(true);
    expect(items[1]?.querySelector("violet-spinner")).not.toBeNull();
    expect(items[2]?.querySelector('[part="marker"]')?.textContent?.trim()).toBe("3");
  });

  it("summarises progress in the status region and names the step under way", async () => {
    const plan = await renderPlan(steps);
    expect(parts(plan, "summary")[0]?.textContent).toBe("1 of 3 steps done. Now: Validate records");
  });

  it("names a failed step in the summary and shows its detail", async () => {
    const plan = await renderPlan([
      { id: "fetch", label: "Fetch sources", status: "complete" },
      { id: "validate", label: "Validate records", status: "failed", detail: "Row 4 has no id." },
      { id: "save", label: "Save results", status: "skipped" },
    ]);
    expect(parts(plan, "summary")[0]?.textContent).toBe(
      "1 of 3 steps done. Failed: Validate records",
    );
    expect(parts(plan, "step-detail").map((detail) => detail.textContent)).toEqual([
      "Row 4 has no id.",
    ]);
    expect(parts(plan, "step-state").map((state) => state.textContent)).toEqual([
      "Done",
      "Failed",
      "Skipped",
    ]);
  });

  it("updates when a new array of steps is assigned, and shows an unknown status as pending", async () => {
    const plan = await renderPlan(steps);
    plan.steps = [
      { id: "fetch", label: "Fetch sources", status: "complete" },
      { id: "validate", label: "Validate records", status: "complete" },
      { id: "save", label: "Save results", status: "unknown" as VioletPlanStep["status"] },
    ];
    await settle();
    expect(parts(plan, "summary")[0]?.textContent).toBe("2 of 3 steps done");
    expect(parts(plan, "step")[2]?.dataset.status).toBe("pending");
  });

  it("counts a single step in the singular", async () => {
    const plan = await renderPlan([{ id: "only", label: "Only step", status: "complete" }]);
    expect(parts(plan, "summary")[0]?.textContent).toBe("1 of 1 step done");
  });
});
