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

function part(task: VioletTaskStatus, name: string): HTMLElement | null {
  return task.shadowRoot?.querySelector<HTMLElement>(`[part="${name}"]`) ?? null;
}

describe("violet-task-status focus the application moves", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("leaves focus where a respond listener moved it while the respond button goes away", async () => {
    document.body.innerHTML = `<violet-task-status state="input_required"></violet-task-status><input aria-label="Answer">`;
    await customElements.whenDefined("violet-task-status");
    await settle();
    const task = document.querySelector("violet-task-status") as VioletTaskStatus;
    const input = document.querySelector("input") as HTMLInputElement;
    task.addEventListener("respond", () => {
      task.state = "working";
      input.focus();
    });

    part(task, "respond-button")?.focus();
    part(task, "respond-button")?.click();
    await settle();

    expect(part(task, "respond-button")).toBeNull();
    expect(document.activeElement).toBe(input);
  });
});
