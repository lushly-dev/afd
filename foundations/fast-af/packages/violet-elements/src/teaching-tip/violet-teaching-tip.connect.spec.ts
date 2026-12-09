import { afterEach, describe, expect, it } from "vitest";
import { userEvent } from "vitest/browser";
import "./violet-teaching-tip.define";
import type { VioletTeachingTip } from "./violet-teaching-tip";

/** Two frames and a task, so a toggle or close the browser queues has arrived. */
async function settled(): Promise<void> {
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  await new Promise((resolve) => setTimeout(resolve, 50));
}

function listen(target: EventTarget, types: string[]): Array<[string, unknown]> {
  const heard: Array<[string, unknown]> = [];
  for (const type of types) {
    target.addEventListener(type, (event) => heard.push([type, (event as CustomEvent).detail]));
  }
  return heard;
}

describe("violet-teaching-tip connected already open (#4226)", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("echoes connecting already open with no reason, and gives Escape light-dismiss and dismiss", async () => {
    document.body.innerHTML = "";
    const tip = document.createElement("violet-teaching-tip") as VioletTeachingTip;
    tip.innerHTML = `<span slot="title">Tip</span>Body`;
    tip.open = true;
    const heard = listen(tip, ["open-change", "dismiss"]);
    document.body.append(tip);
    await settled();
    await userEvent.keyboard("{Escape}");
    await settled();
    expect(tip.open).toBe(false);
    expect(heard).toEqual([
      ["open-change", { open: true }],
      ["open-change", { open: false, reason: "light-dismiss" }],
      ["dismiss", null],
    ]);
  });
});
