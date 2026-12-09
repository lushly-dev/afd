import { afterEach, describe, expect, it } from "vitest";
import "../menu/violet-menu.define";
import "../menu/violet-menu-item.define";
import type { VioletMenu } from "../menu/violet-menu";
import "../teaching-tip/violet-teaching-tip.define";
import type { VioletTeachingTip } from "../teaching-tip/violet-teaching-tip";
import "./violet-popover.define";
import type { VioletPopover } from "./violet-popover";

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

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

async function render<T extends Element>(template: string, tag: string): Promise<T> {
  document.body.innerHTML = template;
  await customElements.whenDefined(tag);
  await nextFrame();
  return document.querySelector(tag) as T;
}
const renderPopover = (template: string) => render<VioletPopover>(template, "violet-popover");
const renderTeachingTip = (template: string) =>
  render<VioletTeachingTip>(template, "violet-teaching-tip");

/** A script's open and close in one task merge into one `toggle` that ends where it began (#4226). */
describe("a popup opened and closed by script in one task", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("keeps open in step with the surface when a script opens and closes it in one task", async () => {
    const popover = await renderPopover(`
            <violet-popover><button slot="trigger" type="button">Open</button>Body</violet-popover>
        `);
    const surface = popover.shadowRoot?.querySelector(".surface") as HTMLElement;
    const heard = listen(popover, ["open-change"]);
    popover.open = true;
    popover.hide();
    await settled();
    expect(surface.matches(":popover-open")).toBe(false);
    expect(popover.open).toBe(false);
    expect(heard).toEqual([]);

    popover.open = true;
    await settled();
    expect(surface.matches(":popover-open")).toBe(true);
    expect(heard).toEqual([["open-change", { open: true }]]);
  });

  it("keeps open in step with the tip when a script opens and closes it in one task", async () => {
    const tip = await renderTeachingTip(`
            <violet-teaching-tip><span slot="title">Tip</span>Body</violet-teaching-tip>
        `);
    const heard = listen(tip, ["open-change", "dismiss"]);
    tip.open = true;
    tip.hide();
    await settled();
    expect(tip.open).toBe(false);
    expect(heard).toEqual([]);
  });

  it("keeps a menu's open in step with its panel", async () => {
    const menu = await render<VioletMenu>(
      `<violet-menu label="Actions"><button slot="trigger" type="button">Open</button><violet-menu-item>Rename</violet-menu-item></violet-menu>`,
      "violet-menu",
    );
    const heard = listen(menu, ["open-change"]);
    menu.open = true;
    menu.hide();
    await settled();
    expect(menu.open).toBe(false);
    expect(heard).toEqual([]);
  });
});
