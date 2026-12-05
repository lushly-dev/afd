import { afterEach, describe, expect, it, vi } from "vitest";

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

describe("violet-task-status", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("defaults to working, with no heading, message or actions", async () => {
    const task = await renderTask();
    expect(task.state).toBe("working");
    expect(task.cancellable).toBe(false);
    expect(task.cancelLabel).toBe("Cancel");
    expect(task.respondLabel).toBe("Provide input");
    expect(part(task, "state")?.textContent).toBe("Working");
    expect(part(task, "heading")).toBeNull();
    expect(part(task, "message")?.hidden).toBe(true);
    expect(part(task, "actions")).toBeNull();
    expect(part(task, "marker")?.querySelector("violet-spinner")).not.toBeNull();
  });

  it("puts the heading, state and message in a polite status region, the actions outside it", async () => {
    const task = await renderTask(
      'state="input_required" heading="Import contacts" message="Choose which list to merge into." cancellable',
    );
    const status = part(task, "status");
    expect(status?.getAttribute("role")).toBe("status");
    expect(status?.textContent?.replace(/\s+/g, " ").trim()).toBe(
      "Import contacts Needs input Choose which list to merge into.",
    );
    expect(status?.contains(part(task, "respond-button"))).toBe(false);
    expect(status?.contains(part(task, "cancel-button"))).toBe(false);
    expect(part(task, "marker")?.getAttribute("aria-hidden")).toBe("true");
  });

  it.each([
    ["completed", "Completed", "system/checkmark"],
    ["failed", "Failed", "system/dismiss"],
    ["cancelled", "Cancelled", "system/stop"],
    ["input_required", "Needs input", "system/warning"],
  ])("names the %s state and shows its icon", async (state, text, icon) => {
    const task = await renderTask(`state="${state}"`);
    expect(part(task, "frame")?.dataset.state).toBe(state);
    expect(part(task, "state")?.textContent).toBe(text);
    expect(part(task, "marker")?.querySelector("violet-icon")?.getAttribute("icon")).toBe(icon);
  });

  it("shows an unknown state as working", async () => {
    const task = await renderTask('state="paused"');
    expect(part(task, "frame")?.dataset.state).toBe("working");
    expect(part(task, "state")?.textContent).toBe("Working");
  });

  it("fires respond from the respond button only while input is required", async () => {
    const task = await renderTask('state="input_required" respond-label="Choose list"');
    const onRespond = vi.fn();
    task.addEventListener("respond", onRespond);
    const respond = part(task, "respond-button");
    expect(respond?.textContent?.trim()).toBe("Choose list");
    respond?.click();
    expect(onRespond).toHaveBeenCalledTimes(1);

    task.state = "working";
    await settle();
    expect(part(task, "respond-button")).toBeNull();
    task.handleRespond();
    expect(onRespond).toHaveBeenCalledTimes(1);
  });

  it("fires task-cancel while cancellable and active, and hides it once the task ends", async () => {
    const task = await renderTask('cancellable cancel-label="Stop import"');
    const onCancel = vi.fn();
    task.addEventListener("task-cancel", onCancel);
    const cancel = part(task, "cancel-button");
    expect(cancel?.textContent?.trim()).toBe("Stop import");
    cancel?.click();
    expect(onCancel).toHaveBeenCalledTimes(1);

    for (const state of ["completed", "failed", "cancelled"] as const) {
      task.state = state;
      await settle();
      expect(part(task, "cancel-button")).toBeNull();
      task.handleCancel();
    }
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("shows no cancel button when not cancellable", async () => {
    const task = await renderTask('state="input_required"');
    expect(part(task, "cancel-button")).toBeNull();
    expect(part(task, "respond-button")).not.toBeNull();
  });
});
