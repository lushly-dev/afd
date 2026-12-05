import { afterEach, describe, expect, it } from "vitest";

import "./violet-task-status.define";
import type { VioletTaskStatus } from "./violet-task-status";

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function settle(): Promise<void> {
  await nextFrame();
  await nextFrame();
}

async function renderTask(attrs = ""): Promise<VioletTaskStatus> {
  document.body.innerHTML = `<violet-task-status ${attrs}></violet-task-status>`;
  await customElements.whenDefined("violet-task-status");
  await settle();
  return document.querySelector("violet-task-status") as VioletTaskStatus;
}

function part(task: VioletTaskStatus, name: string): HTMLElement | null {
  return task.shadowRoot?.querySelector<HTMLElement>(`[part="${name}"]`) ?? null;
}

describe("violet-task-status focus", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("moves focus to the status region when the focused cancel button goes away", async () => {
    const task = await renderTask("cancellable");
    part(task, "cancel-button")?.focus();
    expect(task.shadowRoot?.activeElement).toBe(part(task, "cancel-button"));

    task.state = "cancelled";
    await settle();
    expect(part(task, "cancel-button")).toBeNull();
    expect(task.shadowRoot?.activeElement).toBe(part(task, "status"));
    expect(part(task, "status")?.getAttribute("tabindex")).toBe("-1");
  });

  it("moves focus from the respond button to the cancel button when input is no longer required", async () => {
    const task = await renderTask('state="input_required" cancellable');
    part(task, "respond-button")?.focus();

    task.state = "working";
    await settle();
    expect(part(task, "respond-button")).toBeNull();
    expect(task.shadowRoot?.activeElement).toBe(part(task, "cancel-button"));
  });

  it("moves focus to the status region when cancellable is cleared on the focused cancel button", async () => {
    const task = await renderTask("cancellable");
    part(task, "cancel-button")?.focus();

    task.cancellable = false;
    await settle();
    expect(task.shadowRoot?.activeElement).toBe(part(task, "status"));
  });
});
