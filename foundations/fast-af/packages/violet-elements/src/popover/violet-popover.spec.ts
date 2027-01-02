import { afterEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";

import "../button/violet-button.define";
import "./violet-popover.define";
import type { VioletPopover } from "./violet-popover";

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function renderPopover(template: string): Promise<VioletPopover> {
  document.body.innerHTML = template;
  await customElements.whenDefined("violet-popover");
  await nextFrame();
  return document.querySelector("violet-popover") as VioletPopover;
}

describe("violet-popover", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("switches from below to before while open in an RTL subtree", async () => {
    const popover = await renderPopover(`
      <violet-popover dir="rtl" positioning="below"
        style="position:fixed;top:40%;left:45%;--violet-popover-min-inline-size:120px;--violet-popover-gap:12px">
        <button slot="trigger">Open</button>
      </violet-popover>`);
    const root = popover.shadowRoot!;
    const opened = new Promise((resolve) =>
      popover.addEventListener("open-change", resolve, { once: true }),
    );
    popover.setAttribute("open", "");
    await opened;
    popover.setAttribute("positioning", "before");
    await vi.waitFor(() => {
      const surface = root.querySelector(":popover-open")!.getBoundingClientRect();
      const anchor = root.querySelector(".anchor")!.getBoundingClientRect();
      expect(surface.left - anchor.right).toBeCloseTo(12, 0);
    });
  });

  it("returns focus from slotted content on Escape and respects focus moved outside", async () => {
    const popover = await renderPopover(`
      <button id="outside">Next</button>
      <violet-popover>
        <button slot="trigger">Open</button>
        <button>Action</button>
      </violet-popover>
    `);
    const [trigger, action] = popover.querySelectorAll("button");
    trigger.click();
    await vi.waitFor(() => expect(popover.open).toBe(true));
    action.focus();
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(popover.open).toBe(false));
    expect(document.activeElement).toBe(trigger);

    trigger.click();
    await vi.waitFor(() => expect(popover.open).toBe(true));
    action.focus();
    const outside = document.getElementById("outside")!;
    outside.focus();
    popover.hide();
    await vi.waitFor(() => expect(popover.open).toBe(false));
    expect(document.activeElement).toBe(outside);
  });

  it("toggles open from the slotted trigger", async () => {
    const popover = await renderPopover(`
            <violet-popover>
                <button slot="trigger" type="button">Open</button>
                <div>Details</div>
            </violet-popover>
        `);

    (popover.querySelector('[slot="trigger"]') as HTMLButtonElement | null)?.click();
    await vi.waitFor(() => expect(popover.open).toBe(true));

    expect(popover.shadowRoot?.querySelector(".surface")?.matches(":popover-open")).toBe(true);
  });

  it("can be controlled through the open attribute", async () => {
    const popover = await renderPopover(`
            <violet-popover open>
                <button slot="trigger" type="button">Open</button>
                <div>Details</div>
            </violet-popover>
        `);

    await vi.waitFor(() => expect(popover.open).toBe(true));
    expect(popover.shadowRoot?.querySelector(".surface")?.matches(":popover-open")).toBe(true);
  });

  it("supports an external anchor trigger by id", async () => {
    const popover = await renderPopover(`
            <button id="outside-anchor" type="button" style="anchor-name:--author-anchor;">Anchor</button>
            <violet-popover anchor="outside-anchor">
                <div>Details</div>
            </violet-popover>
        `);

    const anchor = document.getElementById("outside-anchor") as HTMLButtonElement | null;
    expect(popover.anchorName).toMatch(/^--violet-popover-anchor-\d+$/);
    // External anchors use JS geometry positioning and must not overwrite an author anchor-name.
    expect(anchor?.style.getPropertyValue("anchor-name")).toBe("--author-anchor");

    anchor?.click();
    await vi.waitFor(() => expect(popover.open).toBe(true));
  });

  it("positions two externally anchored popovers at exact gaps without clobbering author anchor names", async () => {
    document.body.innerHTML = `
            <button id="anchor-left" type="button" style="position:fixed;top:40px;left:24px;width:60px;height:30px;anchor-name:--custom-left;">Left</button>
            <button id="anchor-right" type="button" style="position:fixed;top:40px;left:260px;width:60px;height:30px;">Right</button>
            <violet-popover id="pop-left" anchor="anchor-left" positioning="below" style="--violet-popover-min-inline-size:80px;--violet-popover-gap:8px;"><div>Left panel</div></violet-popover>
            <violet-popover id="pop-right" anchor="anchor-right" positioning="below" style="--violet-popover-min-inline-size:80px;--violet-popover-gap:8px;"><div>Right panel</div></violet-popover>
        `;
    await customElements.whenDefined("violet-popover");
    await nextFrame();

    const btnLeft = document.getElementById("anchor-left") as HTMLButtonElement;
    const btnRight = document.getElementById("anchor-right") as HTMLButtonElement;
    const popLeft = document.getElementById("pop-left") as VioletPopover;
    const popRight = document.getElementById("pop-right") as VioletPopover;
    const surfaceLeft = popLeft.shadowRoot?.querySelector(".surface") as HTMLElement;
    const surfaceRight = popRight.shadowRoot?.querySelector(".surface") as HTMLElement;

    expect(popLeft.anchorName).not.toBe(popRight.anchorName);
    expect(btnLeft.style.getPropertyValue("anchor-name")).toBe("--custom-left");
    expect(btnRight.style.getPropertyValue("anchor-name")).toBe("");

    popLeft.show();
    await vi.waitFor(() => expect(popLeft.open).toBe(true));
    // The surface is placed after it opens, a frame or more later under load; wait for it.
    const leftAnchorRect = btnLeft.getBoundingClientRect();
    let leftRect = surfaceLeft.getBoundingClientRect();
    await vi.waitFor(() => {
      leftRect = surfaceLeft.getBoundingClientRect();
      expect(Math.abs(leftRect.top - (leftAnchorRect.bottom + 8))).toBeLessThanOrEqual(2);
    });

    popRight.show();
    await vi.waitFor(() => expect(popRight.open).toBe(true));
    await nextFrame();
    const rightRect = surfaceRight.getBoundingClientRect();

    // Each popover resolves to its own trigger with an exact 8px gap (no 16px double margin).
    expect(rightRect.left).toBeGreaterThan(leftRect.left + 150);
    expect(Math.abs(leftRect.top - (leftAnchorRect.bottom + 8))).toBeLessThanOrEqual(2);
  });

  it("repositions an open popover when switching between internal and external anchors", async () => {
    document.body.innerHTML = `
            <button id="far-anchor" type="button" style="position:fixed;top:40px;left:280px;width:60px;height:30px;">Far</button>
            <violet-popover id="switch-pop" positioning="below" style="position:fixed;top:40px;left:20px;--violet-popover-min-inline-size:80px;">
                <button slot="trigger" type="button" style="width:60px;height:30px;">Internal</button>
                <div>Body</div>
            </violet-popover>
        `;
    await customElements.whenDefined("violet-popover");
    await nextFrame();

    const pop = document.getElementById("switch-pop") as VioletPopover;
    const surface = pop.shadowRoot?.querySelector(".surface") as HTMLElement;
    pop.show();
    await vi.waitFor(() => expect(pop.open).toBe(true));
    await nextFrame();
    const internalRect = surface.getBoundingClientRect();

    pop.anchor = "far-anchor";
    await nextFrame();
    await nextFrame();
    const externalRect = surface.getBoundingClientRect();
    expect(externalRect.left).toBeGreaterThan(internalRect.left + 150);

    pop.anchor = "";
    await nextFrame();
    await nextFrame();
    const restoredRect = surface.getBoundingClientRect();
    expect(restoredRect.left).toBeLessThan(externalRect.left - 150);
  });
});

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

describe("violet-popover's open state (#4226)", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("echoes a script's write and methods with no reason, and nothing for a write that changes nothing", async () => {
    const popover = await renderPopover(`
            <violet-popover><button slot="trigger" type="button">Open</button>Body</violet-popover>
        `);
    const heard = listen(popover, ["open-change"]);
    popover.open = true;
    await settled();
    popover.show();
    await settled();
    popover.hide();
    await settled();
    popover.toggle();
    await settled();
    expect(heard).toEqual([
      ["open-change", { open: true }],
      ["open-change", { open: false }],
      ["open-change", { open: true }],
    ]);
  });

  it("gives its trigger's opening and closing the reason trigger, and Escape light-dismiss", async () => {
    const popover = await renderPopover(`
            <violet-popover><button slot="trigger" type="button">Open</button>Body</violet-popover>
        `);
    const trigger = popover.querySelector("button") as HTMLButtonElement;
    const heard = listen(popover, ["open-change"]);
    trigger.click();
    await settled();
    trigger.click();
    await settled();
    trigger.click();
    await settled();
    await userEvent.keyboard("{Escape}");
    await settled();
    expect(heard).toEqual([
      ["open-change", { open: true, reason: "trigger" }],
      ["open-change", { open: false, reason: "trigger" }],
      ["open-change", { open: true, reason: "trigger" }],
      ["open-change", { open: false, reason: "light-dismiss" }],
    ]);
  });

  it("closes once on a pointer click of its trigger while open (#4623)", async () => {
    const popover = await renderPopover(`
            <violet-popover><button slot="trigger" type="button">Open</button>Body</violet-popover>
        `);
    const trigger = popover.querySelector("button") as HTMLButtonElement;
    const surface = popover.shadowRoot?.querySelector(".surface") as HTMLElement;
    const heard = listen(popover, ["open-change"]);
    await userEvent.click(trigger);
    await settled();
    await userEvent.click(trigger);
    await settled();
    expect(surface.matches(":popover-open")).toBe(false);
    expect(popover.open).toBe(false);
    expect(heard).toEqual([
      ["open-change", { open: true, reason: "trigger" }],
      ["open-change", { open: false, reason: "trigger" }],
    ]);
  });

  it("closes once on a pointer click of its external anchor while open (#4623)", async () => {
    const popover = await renderPopover(`
            <button id="pointer-anchor" type="button">Anchor</button>
            <violet-popover anchor="pointer-anchor">Body</violet-popover>
        `);
    const anchor = document.getElementById("pointer-anchor") as HTMLButtonElement;
    const heard = listen(popover, ["open-change"]);
    await userEvent.click(anchor);
    await settled();
    await userEvent.click(anchor);
    await settled();
    await userEvent.click(anchor);
    await settled();
    expect(popover.open).toBe(true);
    expect(heard).toEqual([
      ["open-change", { open: true, reason: "trigger" }],
      ["open-change", { open: false, reason: "trigger" }],
      ["open-change", { open: true, reason: "trigger" }],
    ]);
  });

  it("keeps a pointer press's default, so its trigger takes focus", async () => {
    const popover = await renderPopover(`
            <violet-popover><button slot="trigger" type="button">Open</button>Body</violet-popover>
        `);
    const trigger = popover.querySelector("button") as HTMLButtonElement;
    await userEvent.click(trigger);
    await settled();
    expect(document.activeElement).toBe(trigger);
  });

  it("opens on a keyboard click after a press on its open trigger was released elsewhere", async () => {
    const popover = await renderPopover(`
            <violet-popover><button slot="trigger" type="button">Open</button>Body</violet-popover>
        `);
    const trigger = popover.querySelector("button") as HTMLButtonElement;
    popover.show();
    await settled();
    // A press that began on the open trigger, then a close it did not finish.
    trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, composed: true }));
    popover.hide();
    await settled();
    const heard = listen(popover, ["open-change"]);
    trigger.click();
    await settled();
    expect(popover.open).toBe(true);
    expect(heard).toEqual([["open-change", { open: true, reason: "trigger" }]]);
  });
});
