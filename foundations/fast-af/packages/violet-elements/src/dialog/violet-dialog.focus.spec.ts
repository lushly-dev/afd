import { afterEach, describe, expect, it, onTestFailed } from "vitest";
import { server, userEvent } from "vitest/browser";

import "./violet-dialog.define";
import type { VioletDialog } from "./violet-dialog";

type Trace = (step: string, open?: boolean) => void;

async function settle(trace?: Trace): Promise<void> {
  for (const frame of ["frame1", "frame2"]) {
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => {
        trace?.(frame);
        resolve();
      }),
    );
  }
}

async function fixture(type = "modal") {
  const before = document.createElement("button");
  before.textContent = "Before";
  const dialog = document.createElement("violet-dialog") as VioletDialog;
  dialog.type = type;
  dialog.style.setProperty("--_duration-base", "200ms");
  dialog.innerHTML = '<span slot="title">Title</span><input aria-label="Name">';
  const after = document.createElement("button");
  after.textContent = "After";
  document.body.append(before, dialog, after);
  await settle();
  const native = dialog.shadowRoot!.querySelector("dialog")!;
  const input = dialog.querySelector("input")!;
  return { before, dialog, after, native, input };
}

describe("closed violet-dialog focus", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("Tabs past a never-opened dialog with a title and input", async () => {
    const { before, after } = await fixture();
    before.focus();
    await userEvent.tab();
    expect(document.activeElement).toBe(after);
  });

  for (const type of ["modal", "non-modal"]) {
    it(`excludes descendants after ${type} close while preserving animations and focus`, async () => {
      const { before, dialog, after, native, input } = await fixture(type);
      before.focus();
      dialog.show();
      await settle();
      expect(native.open).toBe(true);
      expect(native.matches(":modal")).toBe(type === "modal");
      expect(getComputedStyle(native).display).toBe("flex");
      const opening = native.getAnimations();
      expect(
        opening.some(
          (animation) =>
            animation instanceof CSSTransition && animation.transitionProperty === "opacity",
        ),
      ).toBe(true);
      await Promise.all(opening.map((animation) => animation.finished));
      input.focus();
      expect(document.activeElement).toBe(input);
      const rect = input.getBoundingClientRect();
      const x = rect.x + rect.width / 2;
      const y = rect.y + rect.height / 2;
      const openHit = dialog.shadowRoot!.elementFromPoint(x, y);
      if (server.browser === "chromium") {
        expect(openHit).toBe(input);
      } else {
        // Firefox returns the shadow body wrapping the slot for elementFromPoint on a slotted input.
        expect(openHit === input || openHit === dialog.shadowRoot!.querySelector(".body")).toBe(
          true,
        );
      }

      dialog.hide();
      await settle();
      expect(native.open).toBe(false);
      expect(document.activeElement).toBe(before);
      const closing = native.getAnimations();
      if (server.browser === "chromium") {
        expect(
          closing.some(
            (animation) =>
              animation instanceof CSSTransition && animation.transitionProperty === "opacity",
          ),
        ).toBe(true);
        expect(getComputedStyle(native).display).toBe("flex");
      }
      // Chromium can cancel the opacity transition when the discrete display transition hides it.
      await Promise.allSettled(closing.map((animation) => animation.finished));
      await settle();

      expect(getComputedStyle(native).display).toBe("none");
      expect(input.getClientRects().length).toBe(0);
      expect(dialog.shadowRoot!.elementFromPoint(x, y)).not.toBe(input);
      expect(document.elementFromPoint(x, y)).not.toBe(dialog);
      await userEvent.tab();
      expect(document.activeElement).toBe(after);
    });
  }
});

describe("violet-dialog returnFocusTo (#3976)", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  async function openFromIntermediate() {
    const parts = await fixture();
    const invoker = document.createElement("button");
    invoker.textContent = "Invoker";
    document.body.prepend(invoker);
    // An asynchronous open: focus moved off the invoker before the dialog showed.
    parts.before.focus();
    parts.dialog.returnFocusTo = invoker;
    parts.dialog.show();
    await settle();
    parts.input.focus();
    return { ...parts, invoker };
  }

  it("focuses returnFocusTo on hide() with no stop on the recorded control", async () => {
    const { dialog, before, invoker } = await openFromIntermediate();
    const seen: Element[] = [];
    const record = (event: FocusEvent) => seen.push(event.target as Element);
    document.addEventListener("focusin", record);

    dialog.hide();
    // Synchronous: the move happens in the same task as the native close.
    expect(document.activeElement).toBe(invoker);
    await settle();
    document.removeEventListener("focusin", record);

    expect(document.activeElement).toBe(invoker);
    expect(seen.at(-1)).toBe(invoker);
    expect(seen.filter((target) => target === invoker)).toHaveLength(1);
    expect(seen).not.toContain(before);
  });

  it("focuses returnFocusTo when Escape closes the dialog", async () => {
    const { invoker } = await openFromIntermediate();
    await userEvent.keyboard("{Escape}");
    await settle();
    expect(document.activeElement).toBe(invoker);
  });

  it("still focuses a returnFocusTo set after the dialog opened", async () => {
    const { dialog, before, invoker } = await openFromIntermediate();
    dialog.returnFocusTo = null;
    dialog.hide();
    await settle();
    expect(document.activeElement).toBe(before);

    before.focus();
    dialog.show();
    await settle();
    dialog.returnFocusTo = invoker;
    dialog.hide();
    // The close the dialog makes moves focus in the same task.
    expect(document.activeElement).toBe(invoker);
    await settle();
    expect(document.activeElement).toBe(invoker);
  });

  it("falls back to the recorded control when returnFocusTo is disconnected", async () => {
    const { dialog, before, invoker } = await openFromIntermediate();
    invoker.remove();
    dialog.hide();
    await settle();
    expect(document.activeElement).toBe(before);
  });
});

describe("violet-dialog returnFocusTo on every close path (#3976)", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  async function open(
    type = "modal",
    setBeforeOpen = true,
    options?: { mouseFocusableControls?: boolean },
  ) {
    const parts = await fixture(type);
    if (options?.mouseFocusableControls) {
      parts.before.setAttribute("tabindex", "0");
      parts.after.setAttribute("tabindex", "0");
    }
    const invoker = document.createElement("button");
    invoker.textContent = "Invoker";
    document.body.prepend(invoker);
    parts.before.focus();
    if (setBeforeOpen) {
      parts.dialog.returnFocusTo = invoker;
    }
    parts.dialog.show();
    await settle();
    parts.input.focus();
    const seen: Element[] = [];
    const record = (event: FocusEvent) => seen.push(event.target as Element);
    document.addEventListener("focusin", record);
    const stop = () => document.removeEventListener("focusin", record);
    return { ...parts, invoker, seen, stop };
  }

  /**
   * Independently observes whether a genuine pointer click on a plain `<button>` (without
   * `tabindex`) moves focus off a focused `<input>` on the current browser engine. Uses only
   * native controls outside Violet so the expected focus target is never derived from the
   * component under test.
   */
  async function nativePlainButtonFocusesOnClick(): Promise<boolean> {
    const input = document.createElement("input");
    input.setAttribute("aria-label", "Native probe input");
    const button = document.createElement("button");
    button.textContent = "Native probe button";
    let clicks = 0;
    button.addEventListener("click", () => {
      clicks += 1;
    });
    document.body.append(input, button);
    try {
      await settle();
      input.focus();
      expect(document.activeElement).toBe(input);
      await userEvent.click(button);
      await settle();
      expect(clicks).toBe(1);
      const active = document.activeElement;
      if (active === button) {
        return true;
      }
      if (active === document.body) {
        return false;
      }
      throw new Error(
        `Expected native plain-button click to focus the button or blur to body, got ${active?.tagName ?? "null"}`,
      );
    } finally {
      input.remove();
      button.remove();
    }
  }

  async function clickEmptyPage(): Promise<void> {
    const empty = document.createElement("div");
    // Stay below the dialog but clear of the test frame’s bottom edge, which can be offscreen.
    empty.style.cssText = "position: fixed; left: 25%; top: 50%; width: 32px; height: 32px;";
    document.body.append(empty);
    await userEvent.click(empty);
  }

  type Parts = Awaited<ReturnType<typeof open>>;

  // Vitest hides output from passing tests, so include the earlier control on listener failure.
  let control: object[] | undefined;

  function traceClose(parts: Parts, path: "control" | "listener"): Trace | undefined {
    if (server.browser !== "webkit") return;

    const samples: object[] = [];
    if (path === "control") control = samples;
    const start = performance.now();
    const trace: Trace = (step, open) => {
      const active = document.activeElement;
      samples.push({
        ms: performance.now() - start,
        step,
        active: active instanceof HTMLButtonElement ? active.textContent : active?.tagName,
        open,
        componentOpen: parts.dialog.open,
        nativeOpen: parts.native.open,
      });
    };
    onTestFailed(() => {
      console.log(
        "WebKit dialog close",
        JSON.stringify({ path, samples, control: path === "listener" ? control : undefined }),
      );
    });
    parts.native.addEventListener("close", () => trace("close"), { capture: true });
    parts.dialog.addEventListener("open-change", (event) => {
      trace("open-change", (event as CustomEvent<{ open: boolean }>).detail.open);
    });
    return trace;
  }

  async function expectReturned(parts: Parts, trace?: Trace) {
    await settle(trace);
    trace?.("settled");
    parts.stop();
    expect(parts.native.open).toBe(false);
    expect(document.activeElement).toBe(parts.invoker);
    expect(parts.seen).not.toContain(parts.before);
    expect(parts.seen.filter((target) => target === parts.invoker)).toHaveLength(1);
  }

  it("open = false", async () => {
    const parts = await open();
    parts.dialog.open = false;
    await expectReturned(parts);
  });

  it("the close button", async () => {
    const parts = await open();
    const close = parts.dialog.shadowRoot!.querySelector<HTMLElement>(".close-button")!;
    await userEvent.click(close);
    await expectReturned(parts);
  });

  it("type alert", async () => {
    const parts = await open("alert");
    parts.dialog.hide();
    await expectReturned(parts);
  });

  for (const type of ["modal", "non-modal"]) {
    it(`a ${type} closed by the native dialog's close()`, async () => {
      const parts = await open(type);
      const trace = type === "modal" ? traceClose(parts, "control") : undefined;
      trace?.("before");
      parts.native.close();
      trace?.("returned");
      await expectReturned(parts, trace);
      expect(parts.dialog.open).toBe(false);
    });
  }

  it("a native close() with returnFocusTo set after opening still lands on it", async () => {
    const parts = await open("modal", false);
    parts.dialog.returnFocusTo = parts.invoker;
    parts.native.close();
    await settle();
    parts.stop();
    expect(document.activeElement).toBe(parts.invoker);
  });

  it("a non-modal light dismiss on empty page returns focus", async () => {
    const parts = await open("non-modal");
    await clickEmptyPage();
    await settle();
    parts.stop();
    expect(parts.native.open).toBe(false);
    expect(parts.dialog.open).toBe(false);
    expect(document.activeElement).toBe(parts.invoker);
  });

  it("a non-modal light dismiss on empty page without returnFocusTo restores the recorded control", async () => {
    const parts = await open("non-modal", false);
    await clickEmptyPage();
    await settle();
    parts.stop();
    expect(parts.native.open).toBe(false);
    expect(parts.dialog.open).toBe(false);
    expect(document.activeElement).toBe(parts.before);
  });

  it("a non-modal light dismiss by clicking another mouse-focusable control leaves focus on that control", async () => {
    const parts = await open("non-modal", true, { mouseFocusableControls: true });
    await userEvent.click(parts.after);
    await settle();
    parts.stop();
    expect(parts.native.open).toBe(false);
    expect(parts.dialog.open).toBe(false);
    expect(document.activeElement).toBe(parts.after);
    expect(parts.seen).not.toContain(parts.invoker);
  });

  it("a non-modal light dismiss by clicking the recorded mouse-focusable control leaves focus there", async () => {
    const parts = await open("non-modal", true, { mouseFocusableControls: true });
    await userEvent.click(parts.before);
    await settle();
    parts.stop();
    expect(parts.native.open).toBe(false);
    expect(parts.dialog.open).toBe(false);
    expect(document.activeElement).toBe(parts.before);
    expect(parts.seen).not.toContain(parts.invoker);
  });

  it("a non-modal light dismiss by clicking a plain other button matches native button focus", async () => {
    const nativeButtonTakesFocus = await nativePlainButtonFocusesOnClick();
    const parts = await open("non-modal");
    const expectedTarget = nativeButtonTakesFocus ? parts.after : parts.invoker;
    await userEvent.click(parts.after);
    await settle();
    parts.stop();
    expect(parts.native.open).toBe(false);
    expect(parts.dialog.open).toBe(false);
    expect(document.activeElement).toBe(expectedTarget);
  });

  it("a non-modal light dismiss by clicking the plain recorded button matches native button focus", async () => {
    const nativeButtonTakesFocus = await nativePlainButtonFocusesOnClick();
    const parts = await open("non-modal");
    const expectedTarget = nativeButtonTakesFocus ? parts.before : parts.invoker;
    await userEvent.click(parts.before);
    await settle();
    parts.stop();
    expect(parts.native.open).toBe(false);
    expect(parts.dialog.open).toBe(false);
    expect(document.activeElement).toBe(expectedTarget);
  });

  it("a non-modal light dismiss by clicking a plain other button without returnFocusTo matches native button focus or restores the recorded fallback", async () => {
    const nativeButtonTakesFocus = await nativePlainButtonFocusesOnClick();
    const parts = await open("non-modal", false);
    const expectedTarget = nativeButtonTakesFocus ? parts.after : parts.before;
    await userEvent.click(parts.after);
    await settle();
    parts.stop();
    expect(parts.native.open).toBe(false);
    expect(parts.dialog.open).toBe(false);
    expect(document.activeElement).toBe(expectedTarget);
  });

  it("hide() while focus is on another control outside a non-modal dialog leaves it there", async () => {
    const parts = await open("non-modal");
    parts.after.focus();
    parts.dialog.hide();
    await settle();
    parts.stop();
    expect(parts.native.open).toBe(false);
    expect(document.activeElement).toBe(parts.after);
  });

  it("ignores a close event left over from an opening that hide() then show() replaced", async () => {
    const parts = await open("non-modal");
    parts.dialog.hide();
    parts.dialog.show();
    parts.input.focus();
    await settle();
    parts.stop();
    expect(parts.native.open).toBe(true);
    expect(parts.dialog.open).toBe(true);
    expect(document.activeElement).toBe(parts.input);
    parts.dialog.hide();
    await settle();
    expect(document.activeElement).toBe(parts.invoker);
  });

  it("restores focus before open-change, so a listener that moves focus wins", async () => {
    const parts = await open("modal");
    const trace = traceClose(parts, "listener");
    parts.dialog.addEventListener("open-change", () => {
      parts.after.focus();
      trace?.("listener");
    });
    trace?.("before");
    parts.native.close();
    trace?.("returned");
    await settle(trace);
    trace?.("settled");
    parts.stop();
    expect(document.activeElement).toBe(parts.after);
  });
});
