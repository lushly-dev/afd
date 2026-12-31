import "../slider/violet-range-slider.define";
import "../slider/violet-slider.define";
import "../switch/violet-switch.define";
import { type FASTElement, Updates } from "@lushly-dev/fast-element";
import { afterEach, describe, expect, it } from "vitest";
import { findAxDescription, isChromium } from "../../test/ax-tree";
import { HostDescribedByController, syncHostDescribedBy } from "./described-by";

function twoFrames(): Promise<void> {
  return new Promise((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
}

/** A connected controller whose caption is absent until `renderCaption` runs. `passes` counts syncs. */
function createController() {
  const host = Object.assign(document.createElement("div"), {
    $fastController: { isConnected: true },
  });
  const shadow = host.attachShadow({ mode: "open" });
  const control = document.createElement("button");
  const caption = document.createElement("p");
  shadow.append(control);
  document.body.append(host);
  const state = { passes: 0 };
  const controller = new HostDescribedByController(
    host as unknown as FASTElement,
    () => {
      state.passes += 1;
      return control;
    },
    () => (caption.isConnected ? caption : null),
  );
  return {
    controller,
    caption,
    state,
    renderCaption: () => shadow.append(caption),
    described: () => Array.from(control.ariaDescribedByElements ?? []),
    connect: () => {
      host.$fastController.isConnected = true;
      controller.connect();
    },
    disconnect: () => {
      controller.disconnect();
      host.$fastController.isConnected = false;
    },
  };
}

describe("syncHostDescribedBy", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("orders host targets before captions and deduplicates repeated ids", () => {
    const first = document.createElement("p");
    first.id = "first-hint";
    const second = document.createElement("p");
    second.id = "second-hint";
    const host = document.createElement("div");
    host.setAttribute("aria-describedby", "first-hint missing-id second-hint first-hint");
    const shadow = host.attachShadow({ mode: "open" });
    const control = document.createElement("button");
    const summary = document.createElement("p");
    summary.id = "summary-id";
    const caption = document.createElement("p");
    caption.id = "caption-id";
    shadow.append(control, summary, caption);
    document.body.append(first, second, host);

    syncHostDescribedBy(host, control, [summary, caption, summary, null]);
    expect(Array.from(control.ariaDescribedByElements ?? [])).toEqual([
      first,
      second,
      summary,
      caption,
    ]);
  });

  it("falls back to same-root caption ids when ariaDescribedByElements is unavailable", () => {
    const host = document.createElement("div");
    host.setAttribute("aria-describedby", "ignored-light");
    const shadow = host.attachShadow({ mode: "open" });
    const control = document.createElement("div");
    const sameRootCaption = document.createElement("p");
    sameRootCaption.id = "same-root-caption";
    const foreignHost = document.createElement("div");
    const foreignShadow = foreignHost.attachShadow({ mode: "open" });
    const foreignControl = document.createElement("button");
    foreignShadow.append(foreignControl);
    shadow.append(control, sameRootCaption, foreignHost);
    document.body.append(host);

    const proto = Element.prototype as unknown as Record<string, unknown>;
    const descriptor = Object.getOwnPropertyDescriptor(proto, "ariaDescribedByElements");
    expect(descriptor?.configurable).toBe(true);
    Reflect.deleteProperty(proto, "ariaDescribedByElements");

    try {
      syncHostDescribedBy(host, control, [sameRootCaption]);
      expect(control.getAttribute("aria-describedby")).toBe("same-root-caption");

      // A caption from an outer shadow root cannot be referenced by IDREF inside a nested shadow root.
      syncHostDescribedBy(host, foreignControl, [sameRootCaption]);
      expect(foreignControl.hasAttribute("aria-describedby")).toBe(false);

      syncHostDescribedBy(host, control, null);
      expect(control.hasAttribute("aria-describedby")).toBe(false);
    } finally {
      if (descriptor) {
        Object.defineProperty(proto, "ariaDescribedByElements", descriptor);
      }
    }
  });

  it("re-syncs late host targets on focusin and stops after disconnect", async () => {
    const host = Object.assign(document.createElement("div"), {
      $fastController: { isConnected: true },
    });
    host.setAttribute("aria-describedby", "late-focusin-target");
    const shadow = host.attachShadow({ mode: "open" });
    const control = document.createElement("button");
    const caption = document.createElement("p");
    caption.id = "controller-caption";
    shadow.append(control, caption);
    document.body.append(host);

    const controller = new HostDescribedByController(
      host as unknown as FASTElement,
      () => control,
      () => caption,
    );
    controller.connect();
    await twoFrames();

    // Target is not yet in the document, so only the internal caption is linked.
    expect(Array.from(control.ariaDescribedByElements ?? [])).toEqual([caption]);

    // Appending the target and focusing in re-syncs without another attribute mutation.
    const lateTarget = document.createElement("p");
    lateTarget.id = "late-focusin-target";
    document.body.append(lateTarget);
    host.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));

    expect(Array.from(control.ariaDescribedByElements ?? [])).toEqual([lateTarget, caption]);

    // After disconnect, attribute mutations and focusin stop mutating the control.
    controller.disconnect();
    host.$fastController.isConnected = false;
    const afterDisconnect = document.createElement("p");
    afterDisconnect.id = "ignored-after-disconnect";
    document.body.append(afterDisconnect);
    host.setAttribute("aria-describedby", afterDisconnect.id);
    host.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    await twoFrames();

    expect(Array.from(control.ariaDescribedByElements ?? [])).toEqual([lateTarget, caption]);
  });
});

describe("HostDescribedByController scheduling", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("links a caption that renders after the pending sync", async () => {
    const { controller, caption, renderCaption, described, connect } = createController();
    connect();
    // Runs between the two queued steps, so the caption renders behind the pending sync.
    Updates.enqueue(() => {
      controller.schedule();
      Updates.enqueue(renderCaption);
    });
    await twoFrames();

    expect(described()).toEqual([caption]);
  });

  it("adds one pass for any number of calls while one is pending", async () => {
    const { controller, state, connect } = createController();
    connect();
    await twoFrames();
    state.passes = 0;

    controller.schedule();
    await twoFrames();
    expect(state.passes).toBe(1);

    state.passes = 0;
    controller.schedule();
    controller.schedule();
    Updates.enqueue(() => {
      for (let call = 0; call < 20; call++) {
        controller.schedule();
      }
    });
    await twoFrames();
    await twoFrames();
    expect(state.passes).toBe(2);
  });

  it("drops pending passes on disconnect and links the caption after reconnecting", async () => {
    const { controller, caption, state, renderCaption, described, connect, disconnect } =
      createController();
    connect();
    controller.schedule();
    disconnect();
    state.passes = 0;
    renderCaption();
    await twoFrames();
    expect(state.passes).toBe(0);
    expect(described()).toEqual([]);

    connect();
    await twoFrames();
    expect(described()).toEqual([caption]);
  });

  it("links a late caption when reconnected while a pass is pending", async () => {
    const { controller, caption, state, renderCaption, described, connect, disconnect } =
      createController();
    connect();
    Updates.enqueue(() => {
      controller.schedule();
      disconnect();
      state.passes = 0;
      connect();
      Updates.enqueue(renderCaption);
    });
    await twoFrames();

    expect(described()).toEqual([caption]);
    // The reconnect's own sync and its scheduled pass; the abandoned pass never runs.
    expect(state.passes).toBe(2);
  });
});

describe("switch and slider descriptions", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it.each([
    { tag: "violet-switch", names: ["Alerts"] },
    { tag: "violet-slider", names: ["Volume"] },
    { tag: "violet-range-slider", names: ["Volume Minimum", "Volume Maximum"] },
  ])("links host hints before the active caption on every $tag input", async ({ tag, names }) => {
    const host = document.createElement(tag);
    const isSwitch = tag === "violet-switch";
    if (isSwitch) host.textContent = "Alerts";
    else host.setAttribute("label", "Volume");
    const hint = document.createElement("p");
    hint.id = "hint";
    hint.textContent = "Check settings.";
    document.body.append(hint, host);
    await twoFrames();

    const root = host.shadowRoot as ShadowRoot;
    const inputs = Array.from(root.querySelectorAll("input"));
    expect(inputs).toHaveLength(names.length);
    async function check(targets: Element[], description: string) {
      for (const input of inputs) {
        expect(Array.from(input.ariaDescribedByElements ?? [])).toEqual(targets);
      }
      if (isChromium) {
        for (const name of names) {
          expect(
            await findAxDescription(
              (node) =>
                node.role?.value === (isSwitch ? "switch" : "slider") && node.name?.value === name,
            ),
          ).toBe(description);
        }
      }
    }

    const supporting = () => root.querySelector('[part~="supporting-text"]') as Element;
    const error = () => root.querySelector('[part~="error-message"]') as Element;
    const slot = document.createElement("span");
    slot.slot = "supporting";
    slot.textContent = "Optional.";
    function addCaption() {
      if (isSwitch) host.append(slot);
      else host.setAttribute("supporting-text", "Optional.");
    }

    addCaption();
    await twoFrames();
    await check([supporting()], "Optional.");
    if (isSwitch) slot.remove();
    else host.removeAttribute("supporting-text");
    await twoFrames();
    for (const input of inputs) expect(input.ariaDescribedByElements ?? []).toHaveLength(0);

    host.setAttribute("aria-describedby", hint.id);
    await twoFrames();
    await check([hint], "Check settings.");
    addCaption();
    await twoFrames();
    await check([hint, supporting()], "Check settings. Optional.");

    host.setAttribute("invalid", "");
    await twoFrames();
    host.setAttribute("error-text", "Try again.");
    await twoFrames();
    await check([hint, error()], "Check settings. Try again.");
    host.setAttribute("disabled", "");
    await twoFrames();
    await check([hint, supporting()], "Check settings. Optional.");
    host.removeAttribute("disabled");
    await twoFrames();
    await check([hint, error()], "Check settings. Try again.");

    host.removeAttribute("aria-describedby");
    await twoFrames();
    await check([error()], "Try again.");

    host.setAttribute("aria-describedby", "late");
    await twoFrames();
    hint.id = "late";
    inputs[0].focus();
    await check([hint, error()], "Check settings. Try again.");
    host.removeAttribute("invalid");
    await twoFrames();
    await check([hint, supporting()], "Check settings. Optional.");
  });
});
