import { afterEach, describe, expect, it, vi } from "vitest";
import { cdp, server, userEvent } from "vitest/browser";

const isChromium = server.browser === "chromium";

import "../button/violet-button.define";
import "./violet-menu.define";
import "./violet-menu-item.define";
import type { VioletMenu } from "./violet-menu";

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

interface AxNode {
  backendDOMNodeId?: number;
  role?: { value?: string };
  name?: { value?: string };
  description?: { value?: string };
  properties?: { name: string; value: { relatedNodes?: { backendDOMNodeId: number }[] } }[];
}

interface FrameTree {
  frame: { id: string; url: string };
  childFrames?: FrameTree[];
}

function findFrame(tree: FrameTree, url: string): string | undefined {
  if (tree.frame.url === url) {
    return tree.frame.id;
  }
  for (const child of tree.childFrames ?? []) {
    const found = findFrame(child, url);
    if (found) {
      return found;
    }
  }
  return undefined;
}

/**
 * A node of Chromium's accessibility tree, found by role and name, with the nodes its
 * aria-controls resolves to. The tree resolves references, or drops them, as assistive
 * technology sees them, which the attributes alone do not show.
 */
async function accessibleNode(
  role: string,
  name: string,
): Promise<AxNode & { controls: AxNode[] }> {
  const session = cdp() as unknown as { send(method: string, params?: object): Promise<unknown> };
  // Each spec runs in a frame of the runner's page; read that frame's tree, found by its URL.
  const { frameTree } = (await session.send("Page.getFrameTree")) as { frameTree: FrameTree };
  const frameId = findFrame(frameTree, location.href);
  const { nodes } = (await session.send("Accessibility.getFullAXTree", { frameId })) as {
    nodes: AxNode[];
  };
  const node = nodes.find(
    (candidate) => candidate.role?.value === role && candidate.name?.value === name,
  );
  if (!node) {
    throw new Error(`No ${role} named "${name}" in the accessibility tree.`);
  }
  const byId = new Map(nodes.map((candidate) => [candidate.backendDOMNodeId, candidate]));
  const related =
    node.properties?.find((property) => property.name === "controls")?.value.relatedNodes ?? [];
  const controls = related
    .map((entry) => byId.get(entry.backendDOMNodeId))
    .filter((entry) => entry !== undefined);
  return { ...node, controls };
}

/**
 * `open` follows the native `toggle` event, which is queued apart from animation frames, so no
 * number of frames is sure to include it (#505).
 */
async function untilOpen(menu: VioletMenu): Promise<void> {
  await vi.waitFor(() => expect(menu.open).toBe(true));
}

async function renderMenu(template: string): Promise<VioletMenu> {
  document.body.innerHTML = template;
  await customElements.whenDefined("violet-menu");
  await nextFrame();
  return document.querySelector("violet-menu") as VioletMenu;
}

describe("violet-menu", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("syncs menu trigger aria relationships", async () => {
    const menu = await renderMenu(`
            <violet-menu label="Actions">
                <button slot="trigger" type="button">Open</button>
                <violet-menu-item>First</violet-menu-item>
            </violet-menu>
        `);

    const trigger = menu.querySelector('[slot="trigger"]');
    expect(trigger?.getAttribute("aria-haspopup")).toBe("menu");
    expect(trigger?.getAttribute("aria-expanded")).toBe("false");
    // The panel is in the menu's shadow root: the trigger names the host, whose shadow root
    // forwards the reference to the panel when referenceTarget is supported.
    if ("referenceTarget" in ShadowRoot.prototype) {
      expect(trigger?.getAttribute("aria-controls")).toBe(menu.id);
    }
    // A closed popover is not rendered, so the relationship shows in the tree once it opens.
    (trigger as HTMLElement).click();
    await untilOpen(menu);
    if (isChromium) {
      await vi.waitFor(async () => {
        const controls = (await accessibleNode("button", "Open")).controls;
        expect(controls.map((node) => `${node.role?.value}: ${node.name?.value}`)).toEqual([
          "menu: Actions",
        ]);
      });
    }
  });

  it("forwards menu trigger aria relationships to a violet-button control", async () => {
    const menu = await renderMenu(`
            <violet-menu label="Actions">
                <violet-button slot="trigger">Open</violet-button>
                <violet-menu-item>First</violet-menu-item>
            </violet-menu>
        `);

    const trigger = menu.querySelector("violet-button");
    const control = trigger?.shadowRoot?.querySelector("button");

    expect(control?.getAttribute("aria-haspopup")).toBe("menu");
    expect(control?.getAttribute("aria-expanded")).toBe("false");
    control?.click();
    await untilOpen(menu);
    if (isChromium) {
      await vi.waitFor(async () => {
        const controls = (await accessibleNode("button", "Open")).controls;
        expect(controls.map((node) => `${node.role?.value}: ${node.name?.value}`)).toEqual([
          "menu: Actions",
        ]);
      });
    }

    expect(trigger?.getAttribute("aria-expanded")).toBe("true");
    expect(trigger?.ariaExpanded).toBe("true");
    expect(control?.getAttribute("aria-expanded")).toBe("true");

    control?.click();
    await vi.waitFor(() => expect(menu.open).toBe(false));

    expect(control?.getAttribute("aria-expanded")).toBe("false");
  });

  it.each([false, true])(
    "returns invocation focus unless the action moved it (moved: %s)",
    async (moved) => {
      const menu = await renderMenu(`
            <violet-menu label="Actions">
                <violet-button slot="trigger">Open</violet-button>
                <violet-menu-item>First</violet-menu-item>
            </violet-menu>
        `);
      const wrapper = document.createElement("div");
      const shadow = wrapper.attachShadow({ mode: "open" });
      shadow.append(menu);
      const destination = document.createElement("button");
      destination.textContent = "Action destination";
      shadow.append(destination);
      document.body.append(wrapper);
      await nextFrame();
      const trigger = menu.querySelector("violet-button")!;
      const control = trigger.shadowRoot!.querySelector("button")!;
      const item = menu.querySelector("violet-menu-item")!;
      control.click();
      await vi.waitFor(() => expect(shadow.activeElement).toBe(item));
      if (moved) {
        menu.addEventListener("invoke", () => destination.focus(), { capture: true, once: true });
      }
      item.shadowRoot!.querySelector<HTMLElement>(".control")!.click();
      await vi.waitFor(() => expect(menu.open).toBe(false));
      await vi.waitFor(() => expect(shadow.activeElement).toBe(moved ? destination : trigger));
      if (!moved) expect(trigger.shadowRoot!.activeElement).toBe(control);
    },
  );

  it("opens from the trigger click", async () => {
    const menu = await renderMenu(`
            <violet-menu label="Actions">
                <button slot="trigger" type="button">Open</button>
                <violet-menu-item>First</violet-menu-item>
            </violet-menu>
        `);

    (menu.querySelector('[slot="trigger"]') as HTMLButtonElement | null)?.click();
    await untilOpen(menu);

    expect(menu.shadowRoot?.querySelector(".panel")?.matches(":popover-open")).toBe(true);
  });

  it("clears the pending type-ahead timer when removed", async () => {
    const menu = await renderMenu(`
            <violet-menu label="Actions">
                <button slot="trigger" type="button">Open</button>
                <violet-menu-item>Alpha</violet-menu-item>
                <violet-menu-item>Beta</violet-menu-item>
            </violet-menu>
        `);

    menu.show();
    await untilOpen(menu);

    const clearSpy = vi.spyOn(window, "clearTimeout");
    menu.handlePanelKeydown(new KeyboardEvent("keydown", { key: "b", cancelable: true }));
    clearSpy.mockClear();

    menu.remove();

    expect(clearSpy).toHaveBeenCalledTimes(1);
    clearSpy.mockRestore();
  });

  it("keeps keyboard-open focus on the requested item after the toggle settles", async () => {
    const menu = await renderMenu(`
            <violet-menu label="Actions">
                <button slot="trigger" type="button">Open</button>
                <violet-menu-item>First</violet-menu-item>
                <violet-menu-item>Second</violet-menu-item>
                <violet-menu-item>Third</violet-menu-item>
            </violet-menu>
        `);
    const trigger = menu.querySelector<HTMLButtonElement>('[slot="trigger"]')!;
    const items = menu.querySelectorAll("violet-menu-item");

    trigger.focus();
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    await vi.waitFor(() => expect(document.activeElement).toBe(items[2]));

    // It stays there once the toggle has settled.
    await nextFrame();
    await nextFrame();
    await nextFrame();
    expect(menu.open).toBe(true);
    expect(document.activeElement).toBe(items[2]);
  });

  describe("keyboard (real key presses)", () => {
    const threeItems = `
            <violet-menu label="Actions">
                <button slot="trigger" type="button">Open</button>
                <violet-menu-item>First</violet-menu-item>
                <violet-menu-item>Second</violet-menu-item>
                <violet-menu-item>Third</violet-menu-item>
            </violet-menu>
            <button id="after" type="button">After</button>
        `;

    /** Focus reaches `item` and stays there; a machine under load takes its own time (#505). */
    async function settle(item: Element): Promise<void> {
      await vi.waitFor(() => expect(document.activeElement).toBe(item));
      await nextFrame();
      await nextFrame();
      await nextFrame();
      expect(document.activeElement).toBe(item);
    }

    it.each([
      ["removing", "{Enter}"],
      ["inserting", " "],
      ["reordering", "{Enter}"],
    ])("invokes only the focused item after %s an earlier item", async (change, key) => {
      const menu = await renderMenu(threeItems);
      const [first, second] = menu.querySelectorAll("violet-menu-item");
      const invoked: EventTarget[] = [];
      menu.addEventListener("invoke", (event) => invoked.push(event.target!));
      const trigger = menu.querySelector("button")!;
      trigger.focus();
      await userEvent.keyboard("{ArrowDown}{ArrowDown}");
      if (change === "removing") first.remove();
      else if (change === "inserting") first.before(first.cloneNode(true));
      else menu.append(first);
      await settle(second);
      await userEvent.keyboard(key);
      expect(invoked).toEqual([second]);
      expect(document.activeElement).toBe(trigger);
    });

    it.each([1, 2])(
      "recovers focus without activating the replacement at index %i",
      async (index) => {
        const menu = await renderMenu(threeItems);
        const items = menu.querySelectorAll("violet-menu-item");
        const invoked = vi.fn();
        menu.addEventListener("invoke", invoked);
        menu.querySelector("button")!.focus();
        await userEvent.keyboard(index === 1 ? "{ArrowDown}{ArrowDown}" : "{ArrowUp}");
        items[index].remove();
        await settle(items[index === 1 ? 2 : 1]);
        await userEvent.keyboard("{Enter} ");
        expect(invoked).not.toHaveBeenCalled();
        await userEvent.keyboard("{ArrowDown}{Enter}");
        expect(invoked).toHaveBeenCalledTimes(1);
        expect(invoked.mock.calls[0][0].target).toBe(items[0]);
      },
    );

    it("recovers focus when a disabled item focused directly is removed", async () => {
      const menu = await renderMenu(threeItems);
      const [first, second, third] = menu.querySelectorAll<HTMLElement>("violet-menu-item");
      second.setAttribute("disabled", "");
      menu.show();
      await settle(first);
      second.focus();
      await settle(second);
      second.remove();
      await settle(third);
      await userEvent.keyboard("{Enter}");
      expect(menu.shadowRoot!.querySelector(".panel")!.matches(":popover-open")).toBe(true);
    });

    it.each(["stop", "remove"])(
      "closes when the item handles invoke locally (%s)",
      async (action) => {
        const menu = await renderMenu(threeItems);
        const item = menu.querySelector("violet-menu-item")!;
        item.addEventListener("invoke", (event) => {
          if (action === "remove") item.remove();
          else event.stopPropagation();
        });
        menu.show();
        await settle(item);
        await userEvent.click(item.shadowRoot!.querySelector<HTMLElement>(".control")!);
        expect(menu.shadowRoot!.querySelector(".panel")!.matches(":popover-open")).toBe(false);
        expect(document.activeElement).toBe(menu.querySelector("button"));
      },
    );

    it("leaves the original menu open when a transferred item is invoked", async () => {
      const menu = await renderMenu(threeItems + threeItems);
      const other = document.querySelectorAll("violet-menu")[1];
      const item = menu.querySelector("violet-menu-item")!;
      menu.show();
      await untilOpen(menu);
      other.append(item);
      await nextFrame();
      item.shadowRoot!.querySelector<HTMLElement>(".control")!.click();
      expect(menu.shadowRoot!.querySelector(".panel")!.matches(":popover-open")).toBe(true);
    });

    it("keeps a second ArrowDown pressed straight after the opening one", async () => {
      const menu = await renderMenu(threeItems);
      const items = menu.querySelectorAll("violet-menu-item");
      const invoked: EventTarget[] = [];
      menu.addEventListener("invoke", (event) => invoked.push(event.target!));
      menu.querySelector<HTMLButtonElement>('[slot="trigger"]')!.focus();

      await userEvent.keyboard("{ArrowDown}{ArrowDown}");
      await settle(items[1]);
      expect(menu.open).toBe(true);

      await userEvent.keyboard("{Enter}");
      expect(invoked).toEqual([items[1]]);
    });

    it("keeps a second ArrowDown pressed in the frame after the opening one", async () => {
      const menu = await renderMenu(threeItems);
      const items = menu.querySelectorAll("violet-menu-item");
      menu.querySelector<HTMLButtonElement>('[slot="trigger"]')!.focus();

      await userEvent.keyboard("{ArrowDown}");
      await nextFrame();
      await userEvent.keyboard("{ArrowDown}");
      await settle(items[1]);
    });

    it("keeps a second ArrowUp pressed straight after the opening one", async () => {
      const menu = await renderMenu(threeItems);
      const items = menu.querySelectorAll("violet-menu-item");
      menu.querySelector<HTMLButtonElement>('[slot="trigger"]')!.focus();

      await userEvent.keyboard("{ArrowUp}{ArrowUp}");
      await settle(items[1]);
    });

    it("moves through the items when an arrow key reaches the trigger of an open menu", async () => {
      const menu = await renderMenu(threeItems);
      const items = menu.querySelectorAll("violet-menu-item");
      const trigger = menu.querySelector<HTMLButtonElement>('[slot="trigger"]')!;

      // Let the open menu's deferred first-item focus land before the key: whether it lands
      // before or after a key pressed straight away is the frame's race, not the menu's (#505).
      menu.show();
      await settle(items[0]);
      trigger.focus();
      await userEvent.keyboard("{ArrowDown}");
      await settle(items[1]);
    });

    it("lets Tab leave the trigger", async () => {
      const menu = await renderMenu(threeItems);
      menu.querySelector<HTMLButtonElement>('[slot="trigger"]')!.focus();

      await userEvent.tab();

      expect(menu.open).toBe(false);
      expect(document.activeElement?.id).toBe("after");
    });

    it("closes on Tab and moves focus past the menu", async () => {
      const menu = await renderMenu(threeItems);
      menu.querySelector<HTMLButtonElement>('[slot="trigger"]')!.focus();
      await userEvent.keyboard("{ArrowDown}");
      await settle(menu.querySelector("violet-menu-item")!);

      await userEvent.tab();

      await vi.waitFor(() => expect(menu.open).toBe(false));
      await vi.waitFor(() => expect(document.activeElement?.id).toBe("after"));
    });
  });

  describe("native key handling", () => {
    const template = `
            <violet-menu label="Actions">
                <button slot="trigger" type="button">Open</button>
                <violet-menu-item>First</violet-menu-item>
                <violet-menu-item>Second</violet-menu-item>
            </violet-menu>
        `;

    it("does not cancel Tab or unrelated keys on the trigger", async () => {
      const menu = await renderMenu(template);
      const trigger = menu.querySelector<HTMLButtonElement>('[slot="trigger"]')!;
      const press = (key: string) => {
        const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
        trigger.dispatchEvent(event);
        return event;
      };

      expect(press("Tab").defaultPrevented).toBe(false);
      expect(press("Enter").defaultPrevented).toBe(false);
      expect(press("ArrowDown").defaultPrevented).toBe(true);
    });

    it("lets Tab through inside the panel while still cancelling navigation keys", async () => {
      const menu = await renderMenu(template);
      menu.show();
      await untilOpen(menu);
      const panel = menu.shadowRoot?.querySelector(".panel") as HTMLElement;
      const press = (key: string) => {
        const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
        panel.dispatchEvent(event);
        return event;
      };

      expect(press("Tab").defaultPrevented).toBe(false);
      menu.show();
      await untilOpen(menu);
      expect(press("ArrowDown").defaultPrevented).toBe(true);
    });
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

describe("violet-menu's open state (#4226)", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  const template = `
        <violet-menu label="Actions">
            <button slot="trigger" type="button">Open</button>
            <violet-menu-item>Rename</violet-menu-item>
            <violet-menu-item>Delete</violet-menu-item>
        </violet-menu>
    `;

  it.each(["connection", "definition"])("opens once when set before %s", async (before) => {
    const tag = before === "definition" ? "late-violet-menu" : "violet-menu";
    const menu = document.createElement(tag) as VioletMenu;
    menu.innerHTML =
      '<button slot="trigger">Open</button><violet-menu-item>Edit</violet-menu-item>';
    const heard = listen(menu, ["open-change"]);
    menu.open = true;
    document.body.append(menu);
    if (before === "definition") {
      const { VioletMenu, violetMenuDefinition } = await import("./violet-menu");
      const { defineVioletElement } = await import("../shared/define-element");
      await defineVioletElement(class extends VioletMenu {}, {
        ...violetMenuDefinition,
        name: tag,
      });
    }
    await settled();
    expect(menu.open).toBe(true);
    expect(menu.querySelector("button")!.getAttribute("aria-expanded")).toBe("true");
    expect(menu.shadowRoot!.querySelector(".panel")!.matches(":popover-open")).toBe(true);
    expect(heard).toEqual([["open-change", { open: true }]]);
  });

  it("closes silently when moved and opens again on the next click", async () => {
    const menu = await renderMenu(template);
    const trigger = menu.querySelector("button")!;
    trigger.click();
    await untilOpen(menu);
    const heard = listen(menu, ["open-change"]);
    document.body.appendChild(document.createElement("div")).append(menu);
    await settled();

    const panel = menu.shadowRoot!.querySelector(".panel")!;
    expect(panel.matches(":popover-open")).toBe(false);
    expect(menu.open).toBe(false);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(heard).toEqual([]);

    trigger.click();
    await untilOpen(menu);
    await nextFrame();
    expect(panel.matches(":popover-open")).toBe(true);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(menu.querySelector("violet-menu-item"));
    expect(heard).toEqual([["open-change", { open: true, reason: "trigger" }]]);
  });

  it("stays closed when moved before the opening toggle arrives", async () => {
    const menu = await renderMenu(template);
    const heard = listen(menu, ["open-change"]);
    menu.show();
    document.body.append(menu);
    await settled();
    expect(menu.shadowRoot!.querySelector(":popover-open")).toBeNull();
    expect(menu.open).toBe(false);
    expect(menu.querySelector("button")!.getAttribute("aria-expanded")).toBe("false");
    expect(heard).toEqual([]);
  });

  it("respects focus moved outside while the newly opened panel stays visible", async () => {
    const menu = await renderMenu(`${template}<button id="after">After</button>`);
    const after = document.querySelector<HTMLButtonElement>("#after")!;
    menu.show();
    after.focus();
    await untilOpen(menu);
    await nextFrame();
    expect(menu.shadowRoot!.querySelector(":popover-open")).not.toBeNull();
    expect(document.activeElement).toBe(after);
  });

  it("closes and keeps focus outside after Tab in the first frame of an ordinary opening", async () => {
    const menu = await renderMenu(`${template}<button id="after">After</button>`);
    const trigger = menu.querySelector("button")!;
    const after = document.querySelector("#after");
    trigger.focus();
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    try {
      const opened = new Promise((resolve) =>
        menu.addEventListener("open-change", resolve, { once: true }),
      );
      trigger.click();
      await opened;
      const heard = listen(menu, ["open-change"]);
      await userEvent.tab();
      expect(document.activeElement).toBe(after);
      vi.advanceTimersToNextFrame();
      expect(document.activeElement).toBe(after);
      await vi.waitFor(() => expect(menu.open).toBe(false));
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
      expect(heard).toEqual([["open-change", { open: false, reason: "keyboard" }]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("echoes a script's write and methods with no reason", async () => {
    const menu = await renderMenu(template);
    const heard = listen(menu, ["open-change"]);
    menu.open = true;
    await settled();
    menu.hide();
    await settled();
    menu.toggle();
    await settled();
    menu.open = false;
    await settled();
    expect(heard).toEqual([
      ["open-change", { open: true }],
      ["open-change", { open: false }],
      ["open-change", { open: true }],
      ["open-change", { open: false }],
    ]);
  });

  it("gives a person's opening and closing its reason", async () => {
    const menu = await renderMenu(template);
    const trigger = menu.querySelector("button") as HTMLButtonElement;
    const heard = listen(menu, ["open-change"]);
    trigger.click();
    await untilOpen(menu);
    await settled();
    await userEvent.keyboard("{Escape}");
    await settled();
    trigger.focus();
    await userEvent.keyboard("{ArrowDown}");
    await untilOpen(menu);
    await userEvent.keyboard("{Enter}");
    await settled();
    expect(heard).toEqual([
      ["open-change", { open: true, reason: "trigger" }],
      ["open-change", { open: false, reason: "keyboard" }],
      ["open-change", { open: true, reason: "trigger" }],
      ["open-change", { open: false, reason: "invoke" }],
    ]);
  });

  it("closes once on a pointer click of its trigger while open (#4623)", async () => {
    const menu = await renderMenu(template);
    const trigger = menu.querySelector("button") as HTMLButtonElement;
    const heard = listen(menu, ["open-change"]);
    await userEvent.click(trigger);
    await untilOpen(menu);
    await settled();
    await userEvent.click(trigger);
    await settled();
    expect(menu.open).toBe(false);
    expect(heard).toEqual([
      ["open-change", { open: true, reason: "trigger" }],
      ["open-change", { open: false, reason: "trigger" }],
    ]);
  });

  it("moves focus to its trigger when a pointer click closes it", async () => {
    const menu = await renderMenu(template);
    const trigger = menu.querySelector("button") as HTMLButtonElement;
    await userEvent.click(trigger);
    await untilOpen(menu);
    await settled();
    await userEvent.click(trigger);
    await settled();
    // The press keeps its default, so focus leaves the hidden panel for the trigger, not the body.
    expect(document.activeElement).toBe(trigger);
  });
});

/**
 * A close and a reopening in one task reach the menu as one merged `toggle`, from open to open
 * (#5676). A busy page does this to a person who chooses an item and opens the menu again.
 */
describe("violet-menu closed and opened again in one task (#5676)", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  const press = (target: Element, key: string) =>
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  // Each reopening, the item it focuses, and the item an Arrow Down straight after it reaches.
  // Enter leaves focus on the trigger until the next frame, so there that key makes the first
  // move. The browser turns Enter on a button into a click, which a dispatched key does not do.
  const reopenings: Array<[string, (trigger: HTMLButtonElement) => void, number, number]> = [
    ["Enter", (trigger) => trigger.click(), 0, 0],
    ["Arrow Down", (trigger) => press(trigger, "ArrowDown"), 0, 1],
    ["Arrow Up", (trigger) => press(trigger, "ArrowUp"), 2, 0],
  ];

  /** An open menu with focus on its second item, listening for `open-change` from here on. */
  async function openOnSecondItem() {
    const menu = await renderMenu(`
            <violet-menu label="Actions">
                <button slot="trigger" type="button">Open</button>
                <violet-menu-item>First</violet-menu-item>
                <violet-menu-item>Second</violet-menu-item>
                <violet-menu-item>Third</violet-menu-item>
            </violet-menu>
            <button id="after" type="button">After</button>
        `);
    const trigger = menu.querySelector("button") as HTMLButtonElement;
    const items = [...menu.querySelectorAll("violet-menu-item")];
    trigger.focus();
    await userEvent.keyboard("{ArrowDown}{ArrowDown}");
    await untilOpen(menu);
    await settled();
    expect(document.activeElement).toBe(items[1]);
    return { menu, trigger, items, heard: listen(menu, ["open-change"]) };
  }

  it.each(reopenings)("focuses the right item when %s reopens it", async (_key, reopen, item) => {
    const { menu, trigger, items, heard } = await openOnSecondItem();
    press(items[1], "Enter");
    expect(document.activeElement).toBe(trigger);
    reopen(trigger);
    await settled();

    expect(menu.open).toBe(true);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(items[item]);
    expect(heard).toEqual([]);

    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(items[(item + 1) % 3]);
  });

  it.each(reopenings)("keeps a key pressed straight after %s reopens it", async (...row) => {
    const [, reopen, , next] = row;
    const { trigger, items, heard } = await openOnSecondItem();
    press(items[1], "Escape");
    reopen(trigger);
    press(document.activeElement as Element, "ArrowDown");
    expect(document.activeElement).toBe(items[next]);
    await settled();

    expect(document.activeElement).toBe(items[next]);
    expect(heard).toEqual([]);
  });

  it("leaves focus where a Tab straight after the reopening takes it", async () => {
    const { trigger, items } = await openOnSecondItem();
    const after = document.querySelector<HTMLButtonElement>("#after")!;
    press(items[1], "Enter");
    trigger.click();
    after.focus();
    await settled();
    expect(document.activeElement).toBe(after);
  });

  it("starts type-ahead afresh", async () => {
    const { trigger, items } = await openOnSecondItem();
    press(items[1], "f");
    press(items[0], "Escape");
    press(trigger, "ArrowDown");
    press(items[0], "t");
    expect(document.activeElement).toBe(items[2]);
  });

  it("focuses the first item after an opening that closed in the same task", async () => {
    const { menu, trigger, items } = await openOnSecondItem();
    menu.hide();
    await settled();
    press(trigger, "ArrowUp");
    press(items[2], "Escape");
    await settled();
    expect(menu.open).toBe(false);

    trigger.click();
    await settled();
    expect(document.activeElement).toBe(items[0]);
  });

  it("focuses the first item after a key that reached the menu as it closed", async () => {
    const { menu, trigger, items } = await openOnSecondItem();
    menu.hide();
    press(items[1], "ArrowDown");
    await settled();
    trigger.focus();
    trigger.click();
    await settled();
    expect(document.activeElement).toBe(items[0]);
  });

  it("focuses the first item after the open menu moved in the document", async () => {
    const { menu, trigger, items } = await openOnSecondItem();
    document.body.append(menu);
    trigger.focus();
    trigger.click();
    await settled();
    expect(document.activeElement).toBe(items[0]);
  });
});

describe("violet-menu typeahead (#6744)", () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  const press = (target: Element, key: string) =>
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));

  it("keeps focus on the current matching item while adding letters and cycles after a pause", async () => {
    const menu = await renderMenu(`
            <violet-menu label="Actions">
                <button slot="trigger" type="button">Open</button>
                <violet-menu-item>Copy</violet-menu-item>
                <violet-menu-item>Copy Link</violet-menu-item>
                <violet-menu-item>Delete</violet-menu-item>
            </violet-menu>
        `);
    const trigger = menu.querySelector("button") as HTMLButtonElement;
    const items = [...menu.querySelectorAll("violet-menu-item")];

    trigger.focus();
    press(trigger, "ArrowUp");
    await untilOpen(menu);
    expect(document.activeElement).toBe(items[2]);

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    for (const key of ["-", ".", "/"]) {
      press(items[2], key);
      expect(document.activeElement).toBe(items[2]);
    }

    press(items[2], "c");
    expect(document.activeElement).toBe(items[0]);

    press(items[0], "o");
    expect(document.activeElement).toBe(items[0]);

    press(items[0], "p");
    expect(document.activeElement).toBe(items[0]);

    // After the typeahead pause, pressing "c" again advances to the next matching item.
    vi.advanceTimersByTime(500);
    press(items[0], "c");
    expect(document.activeElement).toBe(items[1]);
  });

  it("cycles after a pause when a single character lowercases to multiple code units", async () => {
    const menu = await renderMenu(`
            <violet-menu label="Cities">
                <button slot="trigger" type="button">Open</button>
                <violet-menu-item>İzmir</violet-menu-item>
                <violet-menu-item>İstanbul</violet-menu-item>
                <violet-menu-item>Ankara</violet-menu-item>
            </violet-menu>
        `);
    const trigger = menu.querySelector("button") as HTMLButtonElement;
    const items = [...menu.querySelectorAll("violet-menu-item")];

    trigger.focus();
    press(trigger, "ArrowUp");
    await untilOpen(menu);
    expect(document.activeElement).toBe(items[2]);

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    press(items[2], "İ");
    expect(document.activeElement).toBe(items[0]);

    vi.advanceTimersByTime(500);
    press(items[0], "İ");
    expect(document.activeElement).toBe(items[1]);
  });
});
