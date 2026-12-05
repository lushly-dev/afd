import { afterEach, describe, expect, it, vi } from "vitest";

import "../dialog/violet-dialog.define";
import "./violet-task-status.define";
import type { VioletTaskStatus } from "./violet-task-status";

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function settle(): Promise<void> {
  await nextFrame();
  await nextFrame();
}

function part(task: VioletTaskStatus, name: string): HTMLElement | null {
  return task.shadowRoot?.querySelector<HTMLElement>(`[part="${name}"]`) ?? null;
}

describe("violet-task-status in a violet-dialog", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("does not close an enclosing violet-dialog when its cancel button is pressed", async () => {
    document.body.innerHTML = `<violet-dialog open heading="Import"><violet-task-status cancellable></violet-task-status></violet-dialog>`;
    await customElements.whenDefined("violet-dialog");
    await settle();
    const dialog = document.querySelector("violet-dialog") as HTMLElement & { open: boolean };
    const task = document.querySelector("violet-task-status") as VioletTaskStatus;
    const onCancel = vi.fn();
    task.addEventListener("task-cancel", onCancel);
    part(task, "cancel-button")?.click();
    await settle();
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(dialog.open).toBe(true);
  });
});
