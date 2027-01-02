import { Updates } from "@lushly-dev/fast-element";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { cdp, server, userEvent } from "vitest/browser";

const isChromium = server.browser === "chromium";

import "../option/violet-option.define";
import "../option-group/violet-option-group.define";
import "./violet-select.define";
import type { VioletOption } from "../option/violet-option";
import type { VioletSelect } from "./violet-select";

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function waitForShadow<T>(get: () => T | null, description: string): Promise<T> {
  return vi.waitFor(() => {
    const value = get();
    expect(value, description).not.toBeNull();
    return value as T;
  });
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
 * The names of the triggers in Chromium's accessibility tree, which resolves
 * aria-labelledby as assistive technology does.
 */
async function triggerNames(): Promise<string[]> {
  const session = cdp() as unknown as { send(method: string, params?: object): Promise<unknown> };
  // Each spec runs in a frame of the runner's page; read that frame's tree, found by its URL.
  const { frameTree } = (await session.send("Page.getFrameTree")) as { frameTree: FrameTree };
  const frameId = findFrame(frameTree, location.href);
  const { nodes } = (await session.send("Accessibility.getFullAXTree", { frameId })) as {
    nodes: {
      role?: { value: string };
      name?: { value: string };
      properties?: { name: string }[];
    }[];
  };
  return nodes
    .filter((node) => node.properties?.some((property) => property.name === "hasPopup"))
    .map((node) => node.name?.value ?? "");
}

function createOption(label: string, value: string): HTMLElement {
  const option = document.createElement("violet-option");
  option.setAttribute("value", value);
  option.textContent = label;
  return option;
}

interface RenderSelectOptions {
  label?: string;
  supportingText?: string;
  value?: string;
  children?: HTMLElement[];
}

async function renderSelect(config?: RenderSelectOptions): Promise<VioletSelect> {
  document.body.innerHTML = "";
  const select = document.createElement("violet-select") as VioletSelect;
  select.label = config?.label ?? "Propagation";
  select.supportingText = config?.supportingText ?? "Choose a default path.";
  if (config) {
    if (config.value !== undefined) {
      select.value = config.value;
    }
    select.append(...(config.children ?? []));
  } else {
    select.value = "direct";
    select.append(
      createOption("Broadcast", "broadcast"),
      createOption("Direct", "direct"),
      createOption("Transplant", "transplant"),
    );
  }
  document.body.append(select);
  await customElements.whenDefined("violet-select");
  await nextFrame();
  return select;
}

describe("violet-select", () => {
  it("links a caption shown while a description update is pending without refocusing", async () => {
    const select = await renderSelect();
    const control = select.shadowRoot?.querySelector(".trigger") as HTMLButtonElement;
    control.focus();
    const writes = vi.spyOn(control, "ariaDescribedByElements", "set");
    select.supportingText = "";
    // Render the caption behind the already queued description sync.
    Updates.enqueue(() => {
      for (let i = 0; i < 10; i++) {
        select.supportingText = `Hint ${i}`;
      }
      select.errorText = "Choose a path.";
      select.invalid = true;
    });
    await nextFrame();

    const caption = select.shadowRoot?.querySelector('[part~="error-message"]');
    expect(caption).toBeTruthy();
    expect(select.shadowRoot?.activeElement).toBe(control);
    expect(Array.from(control.ariaDescribedByElements ?? [])).toEqual([caption]);
    expect(writes.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it("drops a pending description on disconnect and links the caption on reconnect", async () => {
    const select = await renderSelect();
    const control = select.shadowRoot?.querySelector(".trigger") as HTMLButtonElement;
    const writes = vi.spyOn(control, "ariaDescribedByElements", "set");
    select.supportingText = "New hint";
    select.remove();
    await nextFrame();
    expect(writes).not.toHaveBeenCalled();

    document.body.append(select);
    await nextFrame();
    const caption = select.shadowRoot?.querySelector('[part~="supporting-text"]');
    expect(caption?.textContent?.trim()).toBe("New hint");
    expect(Array.from(control.ariaDescribedByElements ?? [])).toEqual([caption]);
  });

  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("reflects the selected option label in the trigger text", async () => {
    const select = await renderSelect();
    expect(select.selectedLabel).toBe("Direct");
  });

  // #5084: a host aria-describedby was dropped; only the select's own caption reached the trigger.
  it("describes its trigger by the host's aria-describedby targets and its own caption", async () => {
    const select = await renderSelect();
    const hostHint = document.createElement("p");
    hostHint.id = "propagation-host-hint";
    hostHint.textContent = "Filled by an agent.";
    document.body.prepend(hostHint);
    select.setAttribute("aria-describedby", "propagation-host-hint");
    await nextFrame();
    await nextFrame();

    const trigger = select.shadowRoot?.querySelector(".trigger") as HTMLButtonElement;
    const supporting = select.shadowRoot?.querySelector(
      '[part~="supporting-text"]',
    ) as HTMLElement | null;
    expect(supporting?.textContent?.trim()).toBe("Choose a default path.");
    expect(Array.from(trigger.ariaDescribedByElements ?? [])).toEqual([hostHint, supporting]);

    select.errorText = "Pick a propagation path.";
    select.invalid = true;
    await nextFrame();
    await nextFrame();

    const error = select.shadowRoot?.querySelector('[part~="error-message"]') as HTMLElement | null;
    expect(error?.textContent?.trim()).toBe("Pick a propagation path.");
    expect(Array.from(trigger.ariaDescribedByElements ?? [])).toEqual([hostHint, error]);

    select.invalid = false;
    await nextFrame();
    await nextFrame();

    const restored = select.shadowRoot?.querySelector('[part~="supporting-text"]');
    expect(Array.from(trigger.ariaDescribedByElements ?? [])).toEqual([hostHint, restored]);

    // Clearing the supporting text leaves only the host hint.
    select.supportingText = "";
    await nextFrame();
    await nextFrame();

    expect(select.shadowRoot?.querySelector('[part~="supporting-text"]')).toBeNull();
    expect(Array.from(trigger.ariaDescribedByElements ?? [])).toEqual([hostHint]);

    select.removeAttribute("aria-describedby");
    await nextFrame();
    await nextFrame();

    expect(trigger.ariaDescribedByElements ?? []).toEqual([]);
  });

  it("links supporting text added after connection to its trigger", async () => {
    const hostHint = document.createElement("p");
    hostHint.id = "late-host-hint";
    document.body.append(hostHint);
    const select = document.createElement("violet-select") as VioletSelect;
    select.label = "Propagation";
    select.setAttribute("aria-describedby", "late-host-hint");
    select.append(createOption("Direct", "direct"));
    document.body.append(select);
    await nextFrame();
    await nextFrame();

    const trigger = select.shadowRoot?.querySelector(".trigger") as HTMLButtonElement;
    expect(Array.from(trigger.ariaDescribedByElements ?? [])).toEqual([hostHint]);

    select.supportingText = "Choose a default path.";
    await nextFrame();
    await nextFrame();

    const supporting = select.shadowRoot?.querySelector('[part~="supporting-text"]');
    expect(supporting).not.toBeNull();
    expect(Array.from(trigger.ariaDescribedByElements ?? [])).toEqual([hostHint, supporting]);
  });

  // #712: a position: fixed panel is placed against a containing ancestor (contain, transform),
  // not the viewport, so the list opened away from its trigger inside one.
  it("opens its list beside the trigger inside a contained, transformed ancestor", async () => {
    document.body.innerHTML = "";
    const mount = document.createElement("div");
    mount.style.cssText =
      "contain: content; transform: translateX(0); margin: 120px 0 0 80px; padding: 40px; overflow: hidden; block-size: 60px;";
    document.body.append(mount);
    const select = document.createElement("violet-select") as VioletSelect;
    select.label = "Propagation";
    select.append(createOption("Broadcast", "broadcast"), createOption("Direct", "direct"));
    mount.append(select);
    await customElements.whenDefined("violet-select");
    await nextFrame();

    select.show();
    const trigger = select.shadowRoot?.querySelector(".trigger") as HTMLElement;
    const panel = select.shadowRoot?.querySelector(".panel") as HTMLElement;
    // Placed as it opens, before any frame.
    expect(
      Math.abs(panel.getBoundingClientRect().left - trigger.getBoundingClientRect().left),
    ).toBeLessThanOrEqual(1);
    await nextFrame();
    await nextFrame();
    await nextFrame();

    const triggerRect = trigger.getBoundingClientRect();
    const panelRect = panel.getBoundingClientRect();
    expect(Math.abs(panelRect.top - triggerRect.bottom)).toBeLessThanOrEqual(2);
    expect(Math.abs(panelRect.left - triggerRect.left)).toBeLessThanOrEqual(1);
    // Above the mount's clip: a pointer on the list reaches the select's options.
    const hit = document.elementFromPoint(panelRect.left + 12, panelRect.top + 16);
    expect(hit?.closest("violet-select")).toBe(select);
    expect(panel.matches(":popover-open")).toBe(true);

    select.hide();
    await nextFrame();
    expect(panel.matches(":popover-open")).toBe(false);
    expect(panel.hidden).toBe(true);
  });

  // #3768: the open frame focused the listbox even when the select closed before it ran.
  it("leaves focus on the trigger when it closes before the open frame", async () => {
    const select = await renderSelect();
    const trigger = select.shadowRoot?.querySelector(".trigger") as HTMLElement;
    const listbox = select.shadowRoot?.querySelector('[role="listbox"]') as HTMLElement;
    trigger.focus();
    // The closed panel is hidden, so this browser ignores the stray focus(); watch the call itself.
    const focusListbox = vi.spyOn(listbox, "focus");

    const panel = select.shadowRoot?.querySelector(".panel") as HTMLElement;

    select.show();
    select.hide();
    // show() placed the panel and queued #positionPanel's frame; neither that frame nor the open
    // frame may place the closed panel.
    panel.style.left = "123px";
    await nextFrame();
    await nextFrame();
    await nextFrame();

    expect(select.open).toBe(false);
    expect(focusListbox).not.toHaveBeenCalled();
    expect(panel.style.left).toBe("123px");
    expect(select.shadowRoot?.activeElement).toBe(trigger);
  });

  // #712: show() did not resync the options, so a reopened list kept the row last made active.
  it("makes the chosen option active again when the list reopens", async () => {
    const select = await renderSelect();
    select.show();
    select.handleListboxKeydown(new KeyboardEvent("keydown", { key: "ArrowDown" }));
    await nextFrame();
    expect(select.activeValue).toBe("transplant");
    select.handleListboxKeydown(new KeyboardEvent("keydown", { key: "Escape" }));
    await nextFrame();
    expect(select.open).toBe(false);

    select.show();
    await nextFrame();
    const options = Array.from(select.querySelectorAll("violet-option"));
    expect(select.activeValue).toBe("direct");
    expect(options.map((option) => option.hasAttribute("active"))).toEqual([false, true, false]);
  });

  it("commits the active option and closes", async () => {
    const select = await renderSelect();
    select.show();
    select.handleListboxKeydown(new KeyboardEvent("keydown", { key: "ArrowDown" }));
    select.handleListboxKeydown(new KeyboardEvent("keydown", { key: "Enter" }));
    await nextFrame();

    expect(select.value).toBe("transplant");
    expect(select.open).toBe(false);
  });

  it("keeps native keyboard defaults while opening and selecting through rendered bindings", async () => {
    const select = await renderSelect();
    const before = document.createElement("button");
    before.textContent = "Before";
    const after = document.createElement("button");
    after.textContent = "After";
    document.body.prepend(before);
    document.body.append(after);

    const trigger = select.shadowRoot?.querySelector<HTMLButtonElement>(".trigger");

    if (!trigger) {
      throw new Error("Expected select trigger to render.");
    }
    expect(trigger?.getAttribute("aria-labelledby")).toContain(select.valueId);
    expect(trigger?.textContent).toContain("Direct");

    trigger.focus();
    const character = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      composed: true,
      key: "x",
    });
    trigger.dispatchEvent(character);
    expect(character.defaultPrevented).toBe(false);

    const openWithSpace = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      composed: true,
      key: " ",
    });
    trigger.dispatchEvent(openWithSpace);
    expect(openWithSpace.defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(select.open).toBe(true));
    expect(select.open).toBe(true);

    const listbox = await waitForShadow(
      () => select.shadowRoot?.querySelector<HTMLElement>('[role="listbox"]') ?? null,
      "Expected select listbox to render.",
    );
    listbox.focus();
    const moveDown = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      composed: true,
      key: "ArrowDown",
    });
    listbox.dispatchEvent(moveDown);
    expect(moveDown.defaultPrevented).toBe(true);
    const commit = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      composed: true,
      key: "Enter",
    });
    listbox.dispatchEvent(commit);
    expect(commit.defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(select.open).toBe(false));

    expect(select.value).toBe("transplant");
    expect(select.open).toBe(false);
    expect(select.shadowRoot?.activeElement).toBe(trigger);

    trigger.dispatchEvent(new MouseEvent("click", { bubbles: true, composed: true }));
    await vi.waitFor(() => expect(select.open).toBe(true));
    expect(select.open).toBe(true);
    const forwardTab = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      composed: true,
      key: "Tab",
    });
    const openListbox = await waitForShadow(
      () => select.shadowRoot?.querySelector<HTMLElement>('[role="listbox"]') ?? null,
      "Expected select listbox to render.",
    );
    openListbox.dispatchEvent(forwardTab);
    expect(forwardTab.defaultPrevented).toBe(false);
    openListbox.dispatchEvent(
      new FocusEvent("focusout", {
        bubbles: true,
        composed: true,
        relatedTarget: after,
      }),
    );
    after.focus();
    await nextFrame();
    expect(select.open).toBe(false);
    expect(document.activeElement).toBe(after);

    trigger.dispatchEvent(new MouseEvent("click", { bubbles: true, composed: true }));
    await vi.waitFor(() => expect(select.open).toBe(true));
    const reverseTab = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      composed: true,
      key: "Tab",
      shiftKey: true,
    });
    const reopenedListbox = await waitForShadow(
      () => select.shadowRoot?.querySelector<HTMLElement>('[role="listbox"]') ?? null,
      "Expected select listbox to render after reopening.",
    );
    reopenedListbox.dispatchEvent(reverseTab);
    expect(reverseTab.defaultPrevented).toBe(false);
    reopenedListbox.dispatchEvent(
      new FocusEvent("focusout", {
        bubbles: true,
        composed: true,
        relatedTarget: before,
      }),
    );
    before.focus();
    await nextFrame();
    expect(select.open).toBe(false);
    expect(document.activeElement).toBe(before);
  });

  it("passes composing shortcut keys through the rendered trigger and listbox", async () => {
    const select = await renderSelect();
    const trigger = select.shadowRoot?.querySelector<HTMLButtonElement>(".trigger");

    if (!trigger) {
      throw new Error("Expected select trigger to render.");
    }
    trigger.focus();

    const triggerEvent = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      composed: true,
      isComposing: true,
      key: "ArrowDown",
    });
    trigger.dispatchEvent(triggerEvent);
    expect(triggerEvent.defaultPrevented).toBe(false);
    expect(select.open).toBe(false);

    const composingEnter = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      composed: true,
      isComposing: true,
      key: "Enter",
    });
    trigger.dispatchEvent(composingEnter);
    expect(composingEnter.defaultPrevented).toBe(false);
    expect(select.open).toBe(false);

    const openWithEnter = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      composed: true,
      key: "Enter",
    });
    trigger.dispatchEvent(openWithEnter);
    expect(openWithEnter.defaultPrevented).toBe(true);
    expect(select.open).toBe(true);

    // Composing keys on the open trigger before the first frame pass through untouched (#5224).
    const openTriggerComposingEnd = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      composed: true,
      isComposing: true,
      key: "End",
    });
    const openTriggerComposingEscape = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      composed: true,
      isComposing: true,
      key: "Escape",
    });
    const openTriggerComposingEnter = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      composed: true,
      key: "Enter",
    });
    Object.defineProperty(openTriggerComposingEnter, "keyCode", { value: 229 });
    trigger.dispatchEvent(openTriggerComposingEnd);
    trigger.dispatchEvent(openTriggerComposingEscape);
    trigger.dispatchEvent(openTriggerComposingEnter);
    expect(openTriggerComposingEnd.defaultPrevented).toBe(false);
    expect(openTriggerComposingEscape.defaultPrevented).toBe(false);
    expect(openTriggerComposingEnter.defaultPrevented).toBe(false);
    expect(select.open).toBe(true);
    expect(select.activeValue).toBe("direct");

    await vi.waitFor(() => expect(select.open).toBe(true));
    const listbox = await waitForShadow(
      () => select.shadowRoot?.querySelector<HTMLElement>('[role="listbox"]') ?? null,
      "Expected select listbox to render after opening.",
    );
    listbox.focus();

    const listboxEvent = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      composed: true,
      key: "ArrowDown",
    });
    Object.defineProperty(listboxEvent, "keyCode", { value: 229 });
    listbox.dispatchEvent(listboxEvent);
    expect(listboxEvent.defaultPrevented).toBe(false);
    expect(select.activeValue).toBe("direct");
  });

  it("closes on outside focus while keeping internal focus transfers open", async () => {
    const select = await renderSelect();
    const outside = document.createElement("button");
    outside.textContent = "Outside";
    document.body.append(outside);

    const trigger = select.shadowRoot?.querySelector<HTMLButtonElement>(".trigger");
    if (!trigger) {
      throw new Error("Expected select trigger to render.");
    }

    await userEvent.click(trigger);
    await vi.waitFor(() => expect(select.open).toBe(true));
    const listbox = await waitForShadow(
      () => select.shadowRoot?.querySelector<HTMLElement>('[role="listbox"]') ?? null,
      "Expected select listbox to render for focus transfer.",
    );
    listbox.focus();
    trigger.focus();
    expect(select.open).toBe(true);

    const outsideFocusOut = new FocusEvent("focusout", {
      bubbles: true,
      composed: true,
      relatedTarget: outside,
    });
    trigger.dispatchEvent(outsideFocusOut);
    await nextFrame();
    expect(select.open).toBe(false);
  });

  describe("options that arrive after the value (#499)", () => {
    // The trigger is labelled by the value element, so its text is the
    // trigger's accessible name alongside the field label.
    function displayed(select: VioletSelect): { text: string; name: string } {
      const trigger = select.shadowRoot?.querySelector<HTMLButtonElement>(".trigger");
      const ids = trigger?.getAttribute("aria-labelledby")?.split(" ") ?? [];
      const name = ids
        .map((id) => select.shadowRoot?.getElementById(id)?.textContent?.trim() ?? "")
        .join(" ");
      const text = select.shadowRoot?.getElementById(select.valueId)?.textContent?.trim() ?? "";
      return { text, name };
    }

    async function mount(value: string, options: HTMLElement[]): Promise<VioletSelect> {
      const select = document.createElement("violet-select") as VioletSelect;
      select.label = "Propagation";
      select.value = value;
      select.append(...options);
      document.body.append(select);
      await nextFrame();
      return select;
    }

    it("shows the same label whether the value was set before or after the options", async () => {
      const optionsFirst = await mount("", [
        createOption("Label A", "a"),
        createOption("Label B", "b"),
      ]);
      optionsFirst.value = "b";
      const valueFirst = await mount("b", []);
      expect(displayed(valueFirst).text).toBe("b");

      valueFirst.append(createOption("Label A", "a"), createOption("Label B", "b"));

      await vi.waitFor(() => expect(displayed(valueFirst)).toEqual(displayed(optionsFirst)));
      expect(displayed(valueFirst)).toEqual({ text: "Label B", name: "Propagation Label B" });
      if (isChromium) {
        await vi.waitFor(
          async () =>
            expect(await triggerNames()).toEqual(["Propagation Label B", "Propagation Label B"]),
          { timeout: 5000 },
        );
      }
    });

    it("follows options added inside a group", async () => {
      const select = await mount("b", []);
      const group = document.createElement("violet-option-group");
      select.append(group);
      group.append(createOption("Label B", "b"));

      await vi.waitFor(() => expect(displayed(select).text).toBe("Label B"));
    });

    it("follows a change to the selected option's label text", async () => {
      const option = createOption("Label B", "b");
      const select = await mount("b", [option]);
      expect(displayed(select).text).toBe("Label B");

      option.textContent = "Renamed B";
      await vi.waitFor(() =>
        expect(displayed(select)).toEqual({ text: "Renamed B", name: "Propagation Renamed B" }),
      );
      if (isChromium) {
        await vi.waitFor(
          async () => expect(await triggerNames()).toEqual(["Propagation Renamed B"]),
          {
            timeout: 5000,
          },
        );
      }

      (option.firstChild as Text).data = "Edited B";
      await vi.waitFor(() => expect(displayed(select).text).toBe("Edited B"));

      option.setAttribute("label", "Attribute B");
      await vi.waitFor(() => expect(displayed(select).text).toBe("Attribute B"));
    });

    it("follows an option whose value changes to the chosen one", async () => {
      const option = createOption("Label B", "other");
      const select = await mount("b", [option]);
      expect(displayed(select).text).toBe("b");

      option.setAttribute("value", "b");
      await vi.waitFor(() => expect(displayed(select).text).toBe("Label B"));
    });
  });

  it("shrinks inside 1fr grid tracks and a 120px column without overflowing (#1587)", async () => {
    document.body.innerHTML = `
            <div id="grid" style="display:grid;grid-template-columns:1fr 1fr;gap:8px;width:296px">
                <violet-select id="first" label="First"><violet-option>A very long option label</violet-option></violet-select>
                <violet-select id="last" label="Last"><violet-option>Another very long option label</violet-option></violet-select>
            </div>
            <div style="width:120px;display:grid;grid-template-columns:1fr">
                <violet-select id="single" label="Size"><violet-option selected>Extra extra large size</violet-option></violet-select>
            </div>
        `;
    await customElements.whenDefined("violet-select");
    await nextFrame();

    const grid = document.getElementById("grid") as HTMLElement;
    const first = document.getElementById("first") as VioletSelect;
    const last = document.getElementById("last") as VioletSelect;
    const single = document.getElementById("single") as VioletSelect;

    expect(first.getBoundingClientRect().width).toBeLessThanOrEqual(144.5);
    expect(last.getBoundingClientRect().right).toBeLessThanOrEqual(
      grid.getBoundingClientRect().right + 0.5,
    );
    expect(single.getBoundingClientRect().width).toBeLessThanOrEqual(120.5);
    const singleTrigger = single.shadowRoot?.querySelector(".trigger") as HTMLElement;
    expect(singleTrigger.getBoundingClientRect().width).toBeLessThanOrEqual(120.5);
  });

  describe("empty-value options (#2235)", () => {
    function renderEmptyValueForm(
      configure?: (select: VioletSelect, options: VioletOption[]) => void,
    ) {
      document.body.innerHTML = "";
      const form = document.createElement("form");
      const select = document.createElement("violet-select") as VioletSelect;
      select.name = "tone";
      select.label = "Tone";
      select.placeholder = "Pick a tone";
      const warm = createOption("Warm", "warm") as VioletOption;
      const none = createOption("None", "") as VioletOption;
      const cold = createOption("Cold", "cold") as VioletOption;
      select.append(warm, none, cold);
      configure?.(select, [warm, none, cold]);
      form.append(select);
      document.body.append(form);
      return { form, select, options: [warm, none, cold] as const };
    }

    it.each([null, "warm"])("resets a moved select to %s", async (initial) => {
      const { form, select } = renderEmptyValueForm((el) => {
        el.required = true;
        if (initial !== null) el.value = initial;
      });
      await nextFrame();
      select.selectValue("cold");
      await nextFrame();
      form.appendChild(select);
      form.reset();
      await nextFrame();

      expect(select.value).toBe(initial ?? "");
      expect(select.selectedLabel).toBe(initial ? "Warm" : "");
      expect(form.checkValidity()).toBe(initial !== null);
      expect(new FormData(form).get("tone")).toBe(initial);
    });

    it("activates, chooses, displays in the trigger and submits an empty-value option", async () => {
      const { form, select, options } = renderEmptyValueForm();
      const [, none] = options;
      await customElements.whenDefined("violet-select");
      await nextFrame();

      // Nothing chosen yet: placeholder shows and the form gets no entry.
      const valueEl = select.shadowRoot?.getElementById(select.valueId) as HTMLElement;
      expect(valueEl.dataset.placeholder).toBe("true");
      expect(valueEl.textContent?.trim()).toBe("Pick a tone");
      expect(new FormData(form).has("tone")).toBe(false);

      // Navigate to the empty-value option from the keyboard and commit with Enter.
      const changes: string[] = [];
      select.addEventListener("change", (event) =>
        changes.push((event as CustomEvent<{ value: string }>).detail.value),
      );
      select.show();
      await nextFrame();
      select.handleListboxKeydown(new KeyboardEvent("keydown", { key: "ArrowDown" }));
      await nextFrame();

      expect(none.active).toBe(true);
      expect(select.activeOptionId).toBe(none.optionId);
      const listbox = select.shadowRoot?.querySelector('[role="listbox"]') as HTMLElement;
      expect(listbox.ariaActiveDescendantElement).toBe(none);

      select.handleListboxKeydown(new KeyboardEvent("keydown", { key: "Enter" }));
      await nextFrame();

      expect(select.open).toBe(false);
      expect(select.value).toBe("");
      expect(select.selectedLabel).toBe("None");
      expect(none.selected).toBe(true);
      expect(valueEl.dataset.placeholder).toBe("false");
      expect(valueEl.textContent?.trim()).toBe("None");
      expect(changes).toEqual([""]);
      expect(new FormData(form).has("tone")).toBe(true);
      expect(new FormData(form).get("tone")).toBe("");

      // Reopening highlights the chosen empty-value option, not the first option.
      select.show();
      await nextFrame();
      expect(none.active).toBe(true);
      expect(options[0].active).toBe(false);
    });

    it("selects an empty-value option when value is set to empty string before connect or via selected", async () => {
      const { form, select, options } = renderEmptyValueForm((el) => {
        el.value = "";
      });
      const [, none] = options;
      await customElements.whenDefined("violet-select");
      await nextFrame();

      expect(select.value).toBe("");
      expect(select.selectedLabel).toBe("None");
      expect(none.selected).toBe(true);
      expect(new FormData(form).get("tone")).toBe("");

      select.selectValue("cold");
      await nextFrame();
      expect(new FormData(form).get("tone")).toBe("cold");

      form.appendChild(select);
      form.reset();
      await nextFrame();
      expect(form.checkValidity()).toBe(true);
      expect(select.value).toBe("");
      expect(select.selectedLabel).toBe("None");
      expect(none.selected).toBe(true);
      expect(new FormData(form).get("tone")).toBe("");

      // Parsed markup with `<violet-option value="" selected>` selects the empty option on connect.
      document.body.innerHTML = `
                <form>
                    <violet-select name="tone" label="Tone" required>
                        <violet-option value="warm">Warm</violet-option>
                        <violet-option value="" selected>None</violet-option>
                    </violet-select>
                </form>
            `;
      await nextFrame();
      const parsedForm = document.body.querySelector("form") as HTMLFormElement;
      const parsedSelect = parsedForm.querySelector("violet-select") as VioletSelect;
      const parsedNone = parsedSelect.querySelectorAll("violet-option")[1] as VioletOption;
      expect(parsedNone.selected).toBe(true);
      expect(parsedSelect.selectedLabel).toBe("None");
      expect(parsedSelect.checkValidity()).toBe(true);
      expect(new FormData(parsedForm).get("tone")).toBe("");

      // Clicking a second option with the same empty value selects the clicked option, not the first.
      const secondNone = createOption("Unset", "") as VioletOption;
      parsedSelect.append(secondNone);
      await nextFrame();
      parsedSelect.show();
      secondNone.shadowRoot?.querySelector<HTMLElement>('[part="control"]')?.click();
      await nextFrame();
      expect(secondNone.selected).toBe(true);
      expect(parsedNone.selected).toBe(false);
      expect(parsedSelect.selectedLabel).toBe("Unset");

      // Renaming a derived-value option updates both the displayed label and submitted value.
      const derived = document.createElement("violet-option") as VioletOption;
      derived.textContent = "Apple";
      parsedSelect.append(derived);
      await nextFrame();
      parsedSelect.selectValue("Apple");
      await nextFrame();
      expect(new FormData(parsedForm).get("tone")).toBe("Apple");
      derived.textContent = "Pear";
      await vi.waitFor(() => expect(parsedSelect.selectedLabel).toBe("Pear"));
      expect(new FormData(parsedForm).get("tone")).toBe("Pear");

      // Selecting an empty-value option via `value = ""` on a required invalid select clears the rendered error.
      document.body.innerHTML = `
                <violet-select name="tone" label="Tone" required invalid>
                    <violet-option value="">None</violet-option>
                    <violet-option value="warm">Warm</violet-option>
                </violet-select>
            `;
      await nextFrame();
      const requiredSelect = document.body.querySelector("violet-select") as VioletSelect;
      expect(requiredSelect.shadowRoot?.querySelector(".error")?.textContent?.trim()).toBe(
        "Please select an option.",
      );
      requiredSelect.value = "";
      await nextFrame();
      expect(requiredSelect.shadowRoot?.querySelector(".error")).toBeNull();
    });
  });

  describe("in right-to-left", () => {
    it("keeps a downward caret, aligns the list with the trigger and steps options with the arrow keys", async () => {
      const select = await renderSelect();
      select.setAttribute("dir", "rtl");
      // Narrower than the viewport, so the list is not clamped to the viewport's padding.
      select.style.inlineSize = "240px";
      await nextFrame();

      // The chevron is drawn from two physical edges and rotated; logical edges would point it sideways.
      const caret = getComputedStyle(select.shadowRoot?.querySelector(".caret") as HTMLElement);
      expect(caret.borderRightStyle).toBe("solid");
      expect(caret.borderBottomStyle).toBe("solid");
      expect(caret.borderLeftStyle).toBe("none");

      const trigger = select.shadowRoot?.querySelector(".trigger") as HTMLElement;
      const valueText = select.shadowRoot?.querySelector(".value") as HTMLElement;
      const caretBox =
        (
          select.shadowRoot?.querySelector(".caret") as HTMLElement | null
        )?.getBoundingClientRect() ?? new DOMRect();
      expect(caretBox.right).toBeLessThan(valueText.getBoundingClientRect().left + 1);

      select.show();
      await nextFrame();
      await nextFrame();
      const panel = select.shadowRoot?.querySelector(".panel") as HTMLElement;
      expect(getComputedStyle(panel).direction).toBe("rtl");
      expect(panel.getBoundingClientRect().right).toBeCloseTo(
        trigger.getBoundingClientRect().right,
        0,
      );

      select.handleListboxKeydown(new KeyboardEvent("keydown", { key: "ArrowDown" }));
      select.handleListboxKeydown(new KeyboardEvent("keydown", { key: "Enter" }));
      await nextFrame();
      expect(select.value).toBe("transplant");
    });
  });

  describe("the state contract (#4224)", () => {
    it("announces nothing when the chosen option is chosen again, and lets no option's event out", async () => {
      const select = await renderSelect();
      const events: string[] = [];
      const listening = new AbortController();
      onTestFinished(() => listening.abort());
      for (const type of ["input", "change", "request-select"]) {
        // On the host itself, as a listener there hears even an event the host stops.
        select.addEventListener(type, () => events.push(type), { signal: listening.signal });
      }
      const press = (value: string) =>
        select
          .querySelector(`violet-option[value="${value}"]`)
          ?.shadowRoot?.querySelector<HTMLElement>('[part="control"]')
          ?.click();

      select.show();
      press("direct");
      await nextFrame();
      expect(events).toEqual([]);

      select.show();
      press("transplant");
      await nextFrame();
      expect(select.value).toBe("transplant");
      expect(events).toEqual(["input", "change"]);
    });

    it("announces open-change with a reason for person actions and echoes without one for script writes (#4978)", async () => {
      const select = await renderSelect();
      const trigger = select.shadowRoot?.querySelector(".trigger") as HTMLButtonElement;
      const heard: Array<{ open: boolean; reason?: string; hasReason: boolean }> = [];
      select.addEventListener("open-change", (event) => {
        const detail = (event as CustomEvent<{ open: boolean; reason?: string }>).detail;
        heard.push({ ...detail, hasReason: Object.hasOwn(detail, "reason") });
      });

      await userEvent.click(trigger);
      await nextFrame();
      select.handleListboxKeydown(new KeyboardEvent("keydown", { key: "Escape" }));
      await nextFrame();

      await userEvent.click(trigger);
      await nextFrame();
      select
        .querySelector('violet-option[value="transplant"]')
        ?.shadowRoot?.querySelector<HTMLElement>('[part="control"]')
        ?.click();
      await nextFrame();

      await userEvent.click(trigger);
      await nextFrame();
      document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      await nextFrame();

      select.open = true;
      select.open = true;
      select.open = false;
      select.show();
      select.hide();
      await nextFrame();

      expect(heard).toEqual([
        { open: true, reason: "trigger", hasReason: true },
        { open: false, reason: "keyboard", hasReason: true },
        { open: true, reason: "trigger", hasReason: true },
        { open: false, reason: "selection", hasReason: true },
        { open: true, reason: "trigger", hasReason: true },
        { open: false, reason: "light-dismiss", hasReason: true },
        { open: true, hasReason: false },
        { open: false, hasReason: false },
        { open: true, hasReason: false },
        { open: false, hasReason: false },
      ]);
    });

    it("closes on Tab from the listbox using reason keyboard (#4978)", async () => {
      const select = await renderSelect();
      const heard: Array<{ open: boolean; reason?: string }> = [];
      select.addEventListener("open-change", (event) => {
        heard.push((event as CustomEvent<{ open: boolean; reason?: string }>).detail);
      });

      select.show();
      await nextFrame();
      select.handleListboxKeydown(new KeyboardEvent("keydown", { key: "Tab" }));
      await nextFrame();

      expect(heard).toEqual([{ open: true }, { open: false, reason: "keyboard" }]);
    });
  });

  describe("open trigger keys before the first frame (#5224)", () => {
    function dispatchKey(
      target: HTMLElement,
      key: string,
      init: KeyboardEventInit = {},
    ): KeyboardEvent {
      const event = new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        composed: true,
        key,
        ...init,
      });
      target.dispatchEvent(event);
      return event;
    }

    async function renderAbcSelect(mode: "enabled" | "empty" | "all-disabled" = "enabled") {
      let children: HTMLElement[] = [];
      let value: string | undefined;

      if (mode === "enabled") {
        value = "a";
        children = [createOption("A", "a"), createOption("B", "b"), createOption("C", "c")];
      } else if (mode === "all-disabled") {
        const optionA = createOption("A", "a");
        optionA.setAttribute("disabled", "");
        const optionB = createOption("B", "b");
        optionB.setAttribute("disabled", "");
        const group = document.createElement("violet-option-group");
        group.setAttribute("label", "Unavailable");
        group.setAttribute("disabled", "");
        group.append(createOption("C", "c"));
        children = [optionA, optionB, group];
      }

      const select = await renderSelect({ label: "Choice", supportingText: "", value, children });
      const trigger = select.shadowRoot?.querySelector<HTMLButtonElement>(".trigger");
      const listbox = select.shadowRoot?.querySelector<HTMLElement>('[role="listbox"]');
      if (!trigger || !listbox) {
        throw new Error("Expected select trigger and listbox to render.");
      }

      const inputs: string[] = [];
      const changes: string[] = [];
      const openChanges: Array<{ open: boolean; reason?: string }> = [];
      let triggerClicks = 0;

      select.addEventListener("input", (event) => {
        inputs.push((event as unknown as CustomEvent<{ value: string }>).detail.value);
      });
      select.addEventListener("change", (event) => {
        changes.push((event as CustomEvent<{ value: string }>).detail.value);
      });
      select.addEventListener("open-change", (event) => {
        openChanges.push((event as CustomEvent<{ open: boolean; reason?: string }>).detail);
      });
      trigger.addEventListener("click", () => {
        triggerClicks += 1;
      });

      return {
        select,
        trigger,
        listbox,
        options: Array.from(select.querySelectorAll<VioletOption>("violet-option")),
        inputs,
        changes,
        openChanges,
        getTriggerClicks: () => triggerClicks,
        resetEvents: () => {
          inputs.length = 0;
          changes.length = 0;
          openChanges.length = 0;
          triggerClicks = 0;
        },
      };
    }

    it("navigates with End and Home and commits C once with Enter before the first frame", async () => {
      const { select, trigger, listbox, options, inputs, changes, openChanges } =
        await renderAbcSelect();
      const [optionA, , optionC] = options;
      const focusListbox = vi.spyOn(listbox, "focus");
      trigger.focus();

      const openSpace = dispatchKey(trigger, " ");
      expect(openSpace.defaultPrevented).toBe(true);
      expect(select.open).toBe(true);
      expect(select.activeValue).toBe("a");
      expect(optionA.active).toBe(true);

      const firstEnd = dispatchKey(trigger, "End");
      expect(firstEnd.defaultPrevented).toBe(true);
      expect(select.activeValue).toBe("c");
      expect(optionC.active).toBe(true);

      const home = dispatchKey(trigger, "Home");
      expect(home.defaultPrevented).toBe(true);
      expect(select.activeValue).toBe("a");
      expect(optionA.active).toBe(true);

      const secondEnd = dispatchKey(trigger, "End");
      expect(secondEnd.defaultPrevented).toBe(true);
      expect(select.activeValue).toBe("c");
      expect(optionC.active).toBe(true);

      const commitEnter = dispatchKey(trigger, "Enter");
      expect(commitEnter.defaultPrevented).toBe(true);
      expect(select.open).toBe(false);
      expect(select.value).toBe("c");

      await nextFrame();
      await nextFrame();

      expect(select.value).toBe("c");
      expect(select.selectedLabel).toBe("C");
      expect(select.open).toBe(false);
      expect(inputs).toEqual(["c"]);
      expect(changes).toEqual(["c"]);
      expect(openChanges).toEqual([
        { open: true, reason: "trigger" },
        { open: false, reason: "selection" },
      ]);
      expect(focusListbox).not.toHaveBeenCalled();
      expect(select.shadowRoot?.activeElement).toBe(trigger);
    });

    it("cancels with Escape and commits once with Space without a second trigger activation", async () => {
      const { select, trigger, listbox, changes, openChanges, getTriggerClicks, resetEvents } =
        await renderAbcSelect();
      const focusListbox = vi.spyOn(listbox, "focus");
      trigger.focus();

      dispatchKey(trigger, " ");
      dispatchKey(trigger, "End");
      expect(select.activeValue).toBe("c");
      const escapeKey = dispatchKey(trigger, "Escape");
      expect(escapeKey.defaultPrevented).toBe(true);

      await nextFrame();
      await nextFrame();

      expect(select.open).toBe(false);
      expect(select.value).toBe("a");
      expect(changes).toEqual([]);
      expect(openChanges).toEqual([
        { open: true, reason: "trigger" },
        { open: false, reason: "keyboard" },
      ]);
      expect(focusListbox).not.toHaveBeenCalled();
      expect(select.shadowRoot?.activeElement).toBe(trigger);

      resetEvents();
      dispatchKey(trigger, " ");
      dispatchKey(trigger, "End");
      expect(select.activeValue).toBe("c");
      const commitSpace = dispatchKey(trigger, " ");
      expect(commitSpace.defaultPrevented).toBe(true);

      await nextFrame();
      await nextFrame();

      expect(select.open).toBe(false);
      expect(select.value).toBe("c");
      expect(changes).toEqual(["c"]);
      expect(openChanges).toEqual([
        { open: true, reason: "trigger" },
        { open: false, reason: "selection" },
      ]);
      expect(focusListbox).not.toHaveBeenCalled();
      expect(select.shadowRoot?.activeElement).toBe(trigger);

      // Trusted Space press on the focused button proves no second click activation reopens the popup.
      resetEvents();
      select.show();
      await nextFrame();
      trigger.focus();
      dispatchKey(trigger, "Home");
      expect(select.activeValue).toBe("a");
      await userEvent.keyboard(" ");
      await nextFrame();

      expect(select.open).toBe(false);
      expect(select.value).toBe("a");
      expect(changes).toEqual(["a"]);
      expect(getTriggerClicks()).toBe(0);
      expect(openChanges).toEqual([{ open: true }, { open: false, reason: "selection" }]);
      expect(select.shadowRoot?.activeElement).toBe(trigger);
    });

    it("neither commits nor toggles on Enter or Space when no option is enabled", async () => {
      for (const mode of ["empty", "all-disabled"] as const) {
        const { select, trigger, listbox, changes, openChanges, getTriggerClicks } =
          await renderAbcSelect(mode);

        trigger.focus();
        dispatchKey(trigger, " ");
        expect(select.open).toBe(true);

        const enterBeforeFrame = dispatchKey(trigger, "Enter");
        const spaceBeforeFrame = dispatchKey(trigger, " ");
        expect(enterBeforeFrame.defaultPrevented).toBe(true);
        expect(spaceBeforeFrame.defaultPrevented).toBe(true);
        expect(select.open).toBe(true);
        expect(select.value).toBe("");
        expect(changes).toEqual([]);
        expect(openChanges).toEqual([{ open: true, reason: "trigger" }]);

        // Trusted Enter and Space on the focused trigger button must not synthesize a click toggle.
        await nextFrame();
        trigger.focus();
        await userEvent.keyboard("{Enter} ");
        await nextFrame();

        expect(select.open).toBe(true);
        expect(select.value).toBe("");
        expect(getTriggerClicks()).toBe(0);
        expect(changes).toEqual([]);
        expect(openChanges).toEqual([{ open: true, reason: "trigger" }]);

        // Once focus is on the listbox, Enter and Space still do not commit or toggle.
        listbox.focus();
        const enterOnListbox = dispatchKey(listbox, "Enter");
        const spaceOnListbox = dispatchKey(listbox, " ");
        expect(enterOnListbox.defaultPrevented).toBe(true);
        expect(spaceOnListbox.defaultPrevented).toBe(true);
        expect(select.open).toBe(true);
        expect(select.value).toBe("");
        expect(changes).toEqual([]);
        expect(openChanges).toEqual([{ open: true, reason: "trigger" }]);

        const escapeKey = dispatchKey(listbox, "Escape");
        expect(escapeKey.defaultPrevented).toBe(true);
        expect(select.open).toBe(false);
        expect(openChanges).toEqual([
          { open: true, reason: "trigger" },
          { open: false, reason: "keyboard" },
        ]);
      }
    });

    it("preserves Tab traversal, disabled Escape, and single handling after listbox focus", async () => {
      const { select, trigger, listbox, changes, openChanges, resetEvents } =
        await renderAbcSelect();
      const before = document.createElement("button");
      before.textContent = "Before";
      const after = document.createElement("button");
      after.textContent = "After";
      document.body.prepend(before);
      document.body.append(after);

      // Tab and Shift+Tab before the first frame close with reason keyboard and allow traversal.
      trigger.focus();
      dispatchKey(trigger, " ");
      const tabBeforeFrame = dispatchKey(trigger, "Tab");
      expect(tabBeforeFrame.defaultPrevented).toBe(false);
      expect(select.open).toBe(false);
      expect(trigger.tabIndex).toBe(0);
      expect(listbox.tabIndex).toBe(-1);

      dispatchKey(trigger, " ");
      const shiftTabBeforeFrame = dispatchKey(trigger, "Tab", { shiftKey: true });
      expect(shiftTabBeforeFrame.defaultPrevented).toBe(false);
      expect(select.open).toBe(false);
      expect(openChanges).toEqual([
        { open: true, reason: "trigger" },
        { open: false, reason: "keyboard" },
        { open: true, reason: "trigger" },
        { open: false, reason: "keyboard" },
      ]);

      // Trusted Tab and Shift+Tab from the open trigger move focus to neighbouring buttons.
      // Flush the open frame first and re-focus trigger so Playwright IPC does not race rAF.
      resetEvents();
      trigger.focus();
      dispatchKey(trigger, " ");
      await nextFrame();
      trigger.focus();
      await userEvent.tab();
      await nextFrame();
      expect(select.open).toBe(false);
      expect(document.activeElement).toBe(after);

      trigger.focus();
      dispatchKey(trigger, " ");
      await nextFrame();
      trigger.focus();
      await userEvent.tab({ shift: true });
      await nextFrame();
      expect(select.open).toBe(false);
      expect(document.activeElement).toBe(before);
      expect(openChanges).toEqual([
        { open: true, reason: "trigger" },
        { open: false, reason: "keyboard" },
        { open: true, reason: "trigger" },
        { open: false, reason: "keyboard" },
      ]);

      // When disabled, the trigger ignores keys, while an already-open listbox still closes on Escape.
      resetEvents();
      before.focus();
      select.disabled = true;
      select.open = true;
      await nextFrame();
      const disabledTriggerEnd = dispatchKey(trigger, "End");
      expect(disabledTriggerEnd.defaultPrevented).toBe(false);
      expect(select.activeValue).toBe("a");
      const disabledListboxEscape = dispatchKey(listbox, "Escape");
      expect(disabledListboxEscape.defaultPrevented).toBe(true);
      expect(select.open).toBe(false);
      expect(openChanges).toEqual([{ open: true }, { open: false, reason: "keyboard" }]);
      select.disabled = false;
      await nextFrame();

      // Once the open frame focuses the listbox, each key is handled once.
      resetEvents();
      trigger.focus();
      dispatchKey(trigger, " ");
      await nextFrame();
      expect(select.shadowRoot?.activeElement).toBe(listbox);

      dispatchKey(listbox, "ArrowDown");
      expect(select.activeValue).toBe("b");
      dispatchKey(listbox, "ArrowDown");
      expect(select.activeValue).toBe("c");
      dispatchKey(listbox, "Enter");
      await nextFrame();

      expect(select.open).toBe(false);
      expect(select.value).toBe("c");
      expect(changes).toEqual(["c"]);
      expect(openChanges).toEqual([
        { open: true, reason: "trigger" },
        { open: false, reason: "selection" },
      ]);
      expect(select.shadowRoot?.activeElement).toBe(trigger);
    });
  });

  describe("typeahead (#6744)", () => {
    async function renderFruitSelect(initialValue = "apple") {
      const select = await renderSelect({
        label: "Fruit",
        value: initialValue,
        children: [
          createOption("Apple", "apple"),
          createOption("Apricot", "apricot"),
          createOption("Banana", "banana"),
        ],
      });
      const trigger = select.shadowRoot?.querySelector<HTMLButtonElement>(
        ".trigger",
      ) as HTMLButtonElement;
      const listbox = select.shadowRoot?.querySelector<HTMLElement>(
        '[role="listbox"]',
      ) as HTMLElement;
      const events: string[] = [];
      select.addEventListener("input", () => events.push("input"));
      select.addEventListener("change", () => events.push("change"));
      return { select, trigger, listbox, events };
    }

    it("ignores punctuation keys when closed or open without changing value, highlight, or emitting events", async () => {
      const { select, trigger, listbox, events } = await renderFruitSelect("apple");
      trigger.focus();

      for (const key of ["-", ".", "/"]) {
        trigger.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, composed: true }));
        expect(select.value).toBe("apple");
        expect(select.activeValue).toBe("apple");
        expect(events).toEqual([]);
      }

      select.show();
      await nextFrame();
      listbox.focus();

      for (const key of ["-", ".", "/"]) {
        listbox.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, composed: true }));
        expect(select.value).toBe("apple");
        expect(select.activeValue).toBe("apple");
        expect(events).toEqual([]);
      }
    });

    it("keeps the current match while adding letters and cycles after a pause", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      onTestFinished(() => {
        vi.useRealTimers();
      });

      const { select, trigger } = await renderFruitSelect("banana");
      trigger.focus();

      trigger.dispatchEvent(
        new KeyboardEvent("keydown", { key: "a", bubbles: true, composed: true }),
      );
      expect(select.value).toBe("apple");
      expect(select.activeValue).toBe("apple");

      trigger.dispatchEvent(
        new KeyboardEvent("keydown", { key: "p", bubbles: true, composed: true }),
      );
      expect(select.value).toBe("apple");
      expect(select.activeValue).toBe("apple");

      // After the typeahead pause, pressing "a" again advances to the next matching option.
      vi.advanceTimersByTime(500);
      trigger.dispatchEvent(
        new KeyboardEvent("keydown", { key: "a", bubbles: true, composed: true }),
      );
      expect(select.value).toBe("apricot");
      expect(select.activeValue).toBe("apricot");
    });

    it("starts typeahead from the option chosen programmatically via value", async () => {
      const { select, trigger } = await renderFruitSelect("apple");
      select.value = "banana";
      await nextFrame();
      expect(select.activeValue).toBe("banana");

      trigger.focus();
      trigger.dispatchEvent(
        new KeyboardEvent("keydown", { key: "a", bubbles: true, composed: true }),
      );
      expect(select.value).toBe("apple");

      trigger.dispatchEvent(
        new KeyboardEvent("keydown", { key: "p", bubbles: true, composed: true }),
      );
      expect(select.value).toBe("apple");
    });
  });
});
