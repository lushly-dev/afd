import { afterEach, describe, expect, it, vi } from "vitest";
import { cdp, server, userEvent } from "vitest/browser";

const isChromium = server.browser === "chromium";

import {
  assertHostDescribedByLifecycle,
  assertLateSupportingTextDescribedBy,
} from "../../test/described-by";
import "./violet-file-upload.define";
import "../theme/violet-theme.define";
import { loadVioletBuiltInTheme } from "../theme/violet-theme-runtime";
import type { VioletFileUpload } from "./violet-file-upload";

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

function createFile(name: string, type: string, contents = "sample", repetitions = 1): File {
  return new File([contents.repeat(repetitions)], name, { type });
}

async function renderUpload(initial: File[] = []): Promise<VioletFileUpload> {
  document.body.innerHTML = "";
  const form = document.createElement("form");
  const upload = document.createElement("violet-file-upload") as VioletFileUpload;
  upload.label = "Upload field map";
  upload.name = "field-map";
  upload.files = initial;
  form.append(upload);
  document.body.append(form);
  await customElements.whenDefined("violet-file-upload");
  await nextFrame();
  return upload;
}

/**
 * Emulates a dark forced-colours theme (Windows "Night sky"), or restores the media Playwright
 * emulates by default, so later spec files on the page do not follow the host.
 */
async function emulateForcedColors(active: boolean): Promise<void> {
  const session = cdp() as unknown as { send(method: string, params?: object): Promise<unknown> };
  await session.send("Emulation.setEmulatedMedia", {
    features: [
      { name: "forced-colors", value: active ? "active" : "none" },
      { name: "prefers-color-scheme", value: active ? "dark" : "light" },
    ],
  });
}

/** What a system colour resolves to in the current colour scheme. */
function systemColor(name: string): string {
  const probe = document.createElement("span");
  probe.style.color = name;
  document.body.append(probe);
  const value = getComputedStyle(probe).color;
  probe.remove();
  return value;
}

describe("violet-file-upload", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it.each([false, true])("resets a moved upload with initial file: %s", async (filled) => {
    const initial = filled ? [createFile("first.txt", "text/plain")] : [];
    const upload = await renderUpload(initial);
    const form = upload.closest("form") as HTMLFormElement;
    upload.required = true;
    upload.files = [createFile("map.txt", "text/plain")];
    await nextFrame();
    expect(new FormData(form).has("field-map")).toBe(true);
    form.appendChild(upload);
    form.reset();
    await nextFrame();

    expect(upload.files).toEqual(initial);
    expect(upload.shadowRoot?.querySelector(".summary")?.textContent).toContain(
      filled ? "first.txt" : "No file selected yet.",
    );
    expect(form.checkValidity()).toBe(filled);
    expect((new FormData(form).get("field-map") as File | null)?.name).toBe(initial[0]?.name);
  });

  it("renders a browse action and empty summary", async () => {
    const upload = await renderUpload();
    expect(upload.shadowRoot?.textContent).toContain("Browse file");
    expect(upload.shadowRoot?.textContent).toContain("No file selected yet.");
  });

  it("keeps status text undimmed while disabling the browse action", async () => {
    const upload = await renderUpload();
    upload.disabled = true;
    await nextFrame();

    const surface = upload.shadowRoot?.querySelector(".surface") as HTMLElement;
    const summary = upload.shadowRoot?.querySelector(".summary") as HTMLElement;
    const button = upload.shadowRoot
      ?.querySelector("violet-button")
      ?.shadowRoot?.querySelector("button");
    expect(button?.disabled).toBe(true);
    expect(getComputedStyle(surface).opacity).toBe("1");
    expect(getComputedStyle(summary).opacity).toBe("1");
  });

  it("submits selected files through form-associated state", async () => {
    const upload = await renderUpload();
    const file = createFile("field-map.pdf", "application/pdf", "field-map", 32);

    expect(upload.setFiles([file])).toBe(true);
    await nextFrame();

    const form = upload.closest("form") as HTMLFormElement;
    const formData = new FormData(form);
    expect(formData.get("field-map")).toBe(file);
    expect(upload.files).toHaveLength(1);
  });

  it("forwards accessible name and descriptions to the browse trigger", async () => {
    const upload = await renderUpload();
    upload.supportingText = "Accepted formats: PDF or PNG.";
    upload.errorText = "Add a valid file.";
    upload.invalid = true;
    await nextFrame();

    const trigger = upload.shadowRoot
      ?.querySelector("violet-button")
      ?.shadowRoot?.querySelector("button");
    expect(trigger).toBeTruthy();
    expect(trigger?.getAttribute("aria-label")).toBe("Upload field map: Browse file");
    // The ids are in the upload's shadow root, the button host's tree, so the inner button gets
    // the elements themselves.
    const references = trigger as unknown as Record<
      "ariaDescribedByElements" | "ariaErrorMessageElements",
      Element[] | null
    >;
    const root = upload.shadowRoot as ShadowRoot;
    expect(references.ariaDescribedByElements).toContain(root.getElementById(upload.summaryId));
    expect(references.ariaErrorMessageElements).toEqual([root.getElementById(upload.errorId)]);
  });

  it("describes its surface and browse button by host aria-describedby targets, summary, and caption", async () => {
    const upload = await renderUpload();
    const getControls = (el: VioletFileUpload): HTMLElement[] => [
      el.shadowRoot?.querySelector(".surface") as HTMLElement,
      el.shadowRoot
        ?.querySelector('[part~="browse-button"]')
        ?.shadowRoot?.querySelector("button") as HTMLButtonElement,
    ];
    const getLeadingCaptions = (el: VioletFileUpload): Element[] => {
      const summary = el.shadowRoot?.getElementById(el.summaryId);
      return summary ? [summary] : [];
    };

    await assertHostDescribedByLifecycle({
      host: upload,
      getControls,
      getLeadingCaptions,
      supportingText: "Accepted formats: PDF or PNG.",
      errorText: "Add a valid file.",
      axMatcher: (node) =>
        node.role?.value === "button" && node.name?.value === "Upload field map: Browse file",
    });

    // Switching appearance swaps the browse button and summary node; host targets stay linked.
    const dropHint = document.createElement("p");
    dropHint.id = "dropzone-host-hint";
    dropHint.textContent = "Filled by an agent.";
    document.body.prepend(dropHint);
    upload.setAttribute("aria-describedby", dropHint.id);
    upload.supportingText = "Drop PDF or PNG.";
    upload.appearance = "dropzone";
    await nextFrame();
    await nextFrame();

    const summary = upload.shadowRoot?.getElementById(upload.summaryId);
    const supporting = upload.shadowRoot?.getElementById(upload.supportingId);
    for (const control of getControls(upload)) {
      expect(Array.from(control.ariaDescribedByElements ?? [])).toEqual([
        dropHint,
        summary,
        supporting,
      ]);
    }
  });

  it("links supporting text added after connection to its surface and browse button", async () => {
    await assertLateSupportingTextDescribedBy(
      () => {
        const upload = document.createElement("violet-file-upload") as VioletFileUpload;
        upload.label = "Upload field map";
        return upload;
      },
      {
        getControls: (el) => [
          el.shadowRoot?.querySelector(".surface") as HTMLElement,
          el.shadowRoot
            ?.querySelector('[part~="browse-button"]')
            ?.shadowRoot?.querySelector("button") as HTMLButtonElement,
        ],
        getLeadingCaptions: (el) => {
          const summary = el.shadowRoot?.getElementById(el.summaryId);
          return summary ? [summary] : [];
        },
        supportingText: "Accepted formats: PDF or PNG.",
        axMatcher: (node) =>
          node.role?.value === "button" && node.name?.value === "Upload field map: Browse file",
      },
    );
  });

  it("rejects files that exceed the accepted file count", async () => {
    const upload = await renderUpload();
    upload.multiple = true;
    upload.maxFiles = "2";

    const result = upload.setFiles([
      createFile("north.pdf", "application/pdf"),
      createFile("south.pdf", "application/pdf"),
      createFile("west.pdf", "application/pdf"),
    ]);
    await nextFrame();

    expect(result).toBe(false);
    expect(upload.validationMessage).toContain("Select no more than 2 files.");
    expect(upload.files).toHaveLength(0);
  });

  it("rejects files that do not match the accepted types", async () => {
    const upload = await renderUpload();
    upload.accept = ".pdf,.png";

    const result = upload.setFiles([createFile("field-map.csv", "text/csv")]);
    await nextFrame();

    expect(result).toBe(false);
    expect(upload.validationMessage).toContain("does not match the accepted file types");
  });

  it("removes a selected file and clears the form value", async () => {
    const upload = await renderUpload();
    const file = createFile("field-map.pdf", "application/pdf", "field-map", 32);

    upload.setFiles([file]);
    await nextFrame();
    upload.removeFileAt(0);
    await nextFrame();

    const form = upload.closest("form") as HTMLFormElement;
    const formData = new FormData(form);
    expect(upload.files).toHaveLength(0);
    expect(formData.get("field-map")).toBeNull();
  });

  it("emits one input and one change event for a native selection", async () => {
    const upload = await renderUpload();
    const input = upload.shadowRoot?.querySelector("input") as HTMLInputElement | null;
    const file = createFile("field-map.pdf", "application/pdf", "field-map", 32);
    const transfer = new DataTransfer();
    transfer.items.add(file);

    let inputCount = 0;
    let changeCount = 0;
    upload.addEventListener("input", () => (inputCount += 1));
    upload.addEventListener("change", () => (changeCount += 1));

    expect(input).toBeTruthy();
    Object.defineProperty(input, "files", {
      configurable: true,
      value: transfer.files,
    });

    input?.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    input?.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    await nextFrame();

    expect(upload.files).toHaveLength(1);
    expect(inputCount).toBe(1);
    expect(changeCount).toBe(1);
  });

  it.each(["light", "dark", "high-contrast"])(
    "keeps dropzone resting and drag-active borders at >= 3:1 in %s (#657)",
    async (preset) => {
      await loadVioletBuiltInTheme();
      document.body.innerHTML = "";
      const theme = document.createElement("violet-theme");
      theme.setAttribute("preset", preset);
      // violet-theme uses display: contents, so paint the page backdrop on a real box inside it.
      const backdrop = document.createElement("div");
      backdrop.style.background = "var(--violet-color-surface-page)";
      const upload = document.createElement("violet-file-upload") as VioletFileUpload;
      upload.appearance = "dropzone";
      upload.label = "Upload files";
      backdrop.append(upload);
      theme.append(backdrop);
      document.body.append(theme);
      await customElements.whenDefined("violet-file-upload");
      await nextFrame();
      await nextFrame();

      const surface = upload.shadowRoot?.querySelector(".surface") as HTMLElement;
      surface.style.transition = "none";

      const parseRgba = (color: string): [number, number, number, number] => {
        const nums = (color.match(/[\d.]+/g) ?? []).map(Number);
        if (color.startsWith("color(srgb")) {
          return [(nums[0] ?? 0) * 255, (nums[1] ?? 0) * 255, (nums[2] ?? 0) * 255, nums[3] ?? 1];
        }
        return [nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0, nums[3] ?? 1];
      };
      const composite = (
        fg: [number, number, number, number],
        bg: [number, number, number, number],
      ): [number, number, number] => [
        fg[0] * fg[3] + bg[0] * (1 - fg[3]),
        fg[1] * fg[3] + bg[1] * (1 - fg[3]),
        fg[2] * fg[3] + bg[2] * (1 - fg[3]),
      ];
      const luminance = (rgb: [number, number, number]): number => {
        const [r = 0, g = 0, b = 0] = rgb.map((v) => {
          const c = v / 255;
          return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
        });
        return r * 0.2126 + g * 0.7152 + b * 0.0722;
      };
      const contrast = (fgColor: string, bgColor: string, backdropColor: string): number => {
        const backdropRgba = parseRgba(backdropColor);
        const bg = composite(parseRgba(bgColor), backdropRgba);
        const fg = composite(parseRgba(fgColor), [bg[0], bg[1], bg[2], 1]);
        const l1 = luminance(fg);
        const l2 = luminance(bg);
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      };

      const pageBg = getComputedStyle(backdrop).backgroundColor;
      const resting = getComputedStyle(surface);
      const restingBorder = resting.borderTopColor;
      expect(contrast(restingBorder, resting.backgroundColor, pageBg)).toBeGreaterThanOrEqual(3);

      await userEvent.hover(surface);
      await nextFrame();
      expect(surface.matches(":hover")).toBe(true);
      const hovered = getComputedStyle(surface);
      expect(
        contrast(hovered.borderTopColor, hovered.backgroundColor, pageBg),
      ).toBeGreaterThanOrEqual(3);
      await userEvent.unhover(surface);
      await nextFrame();

      const browseButton = upload.shadowRoot
        ?.querySelector("violet-button")
        ?.shadowRoot?.querySelector("button") as HTMLButtonElement | null;
      expect(browseButton).toBeTruthy();
      browseButton?.focus();
      await nextFrame();
      expect(surface.matches(":focus-within")).toBe(true);
      const focused = getComputedStyle(surface);
      expect(focused.borderTopColor).not.toBe(restingBorder);
      expect(
        contrast(focused.borderTopColor, focused.backgroundColor, pageBg),
      ).toBeGreaterThanOrEqual(3);
      browseButton?.blur();
      await nextFrame();

      upload.dragActive = true;
      await nextFrame();
      expect(upload.hasAttribute("data-drag-active")).toBe(true);
      const dragActive = getComputedStyle(surface);
      expect(dragActive.borderTopColor).not.toBe(restingBorder);
      expect(
        contrast(dragActive.borderTopColor, dragActive.backgroundColor, pageBg),
      ).toBeGreaterThanOrEqual(3);
    },
  );

  if (isChromium)
    describe("under forced colours", () => {
      afterEach(async () => {
        await emulateForcedColors(false);
      });

      // #2183: the surface opts out of colour adjustment, so the drag-active rule's author border
      // and focus shadow outranked the forced-colours rule for the surface.
      it("paints the drag-active, focused, invalid and disabled dropzone in system colours", async () => {
        await loadVioletBuiltInTheme();
        await emulateForcedColors(true);
        document.body.innerHTML = "";
        const theme = document.createElement("violet-theme");
        const upload = document.createElement("violet-file-upload") as VioletFileUpload;
        upload.appearance = "dropzone";
        upload.label = "Upload files";
        theme.append(upload);
        document.body.append(theme);
        await customElements.whenDefined("violet-file-upload");
        await nextFrame();
        await nextFrame();

        expect(matchMedia("(forced-colors: active)").matches).toBe(true);
        const surface = upload.shadowRoot?.querySelector(".surface") as HTMLElement;
        surface.style.transition = "none";
        const resting = getComputedStyle(surface);
        expect(resting.forcedColorAdjust).toBe("none");
        expect(resting.borderTopColor).toBe(systemColor("ButtonText"));
        expect(resting.boxShadow).toBe("none");
        const title = upload.shadowRoot?.querySelector(".dropzone-title") as HTMLElement;
        const message = upload.shadowRoot?.querySelector(".dropzone-message") as HTMLElement;
        expect(getComputedStyle(title).color).toBe(systemColor("CanvasText"));
        expect(getComputedStyle(message).color).toBe(systemColor("CanvasText"));
        const browse = upload.shadowRoot
          ?.querySelector("violet-button")
          ?.shadowRoot?.querySelector("button") as HTMLElement;
        expect(getComputedStyle(browse).forcedColorAdjust).toBe("auto");
        expect(getComputedStyle(browse).color).toBe(systemColor("ButtonText"));

        await userEvent.hover(surface);
        await nextFrame();
        expect(surface.matches(":hover")).toBe(true);
        const hovered = getComputedStyle(surface);
        expect(hovered.borderTopColor).toBe(systemColor("ButtonText"));
        expect(hovered.backgroundColor).toBe(systemColor("Canvas"));
        await userEvent.unhover(surface);
        await nextFrame();

        upload.dragActive = true;
        await nextFrame();
        expect(upload.hasAttribute("data-drag-active")).toBe(true);
        const dragActive = getComputedStyle(surface);
        expect(dragActive.backgroundColor).toBe(systemColor("Canvas"));
        expect(dragActive.borderTopColor).toBe(systemColor("Highlight"));
        expect(dragActive.boxShadow).toBe("none");
        expect(dragActive.outlineColor).toBe(systemColor("Highlight"));
        upload.dragActive = false;
        await nextFrame();

        const browseButton = upload.shadowRoot
          ?.querySelector("violet-button")
          ?.shadowRoot?.querySelector("button") as HTMLButtonElement;
        browseButton.focus();
        await nextFrame();
        expect(surface.matches(":focus-within")).toBe(true);
        const focused = getComputedStyle(surface);
        expect(focused.borderTopColor).toBe(systemColor("Highlight"));
        expect(focused.boxShadow).toBe("none");
        browseButton.blur();
        await nextFrame();

        upload.setAttribute("invalid", "");
        await nextFrame();
        expect(getComputedStyle(surface).borderTopColor).toBe(systemColor("LinkText"));
        upload.removeAttribute("invalid");

        upload.setAttribute("disabled", "");
        await nextFrame();
        expect(getComputedStyle(surface).borderTopColor).toBe(systemColor("GrayText"));
      });
    });

  describe("the state contract (#4224)", () => {
    it("announces files once, on input and change, not on remove", async () => {
      const upload = await renderUpload();
      upload.multiple = true;
      const first = createFile("a.pdf", "application/pdf");
      const second = createFile("b.pdf", "application/pdf");
      upload.setFiles([first, second]);
      const seen: [string, unknown][] = [];
      for (const type of ["remove", "input", "change"]) {
        upload.addEventListener(type, (event) => seen.push([type, (event as CustomEvent).detail]));
      }

      upload.removeFileAt(0);

      expect(seen).toEqual([
        ["remove", { file: first, index: 0 }],
        ["input", { files: [second] }],
        ["change", { files: [second] }],
      ]);
    });

    it("announces nothing when the same files are set again", async () => {
      const upload = await renderUpload();
      upload.multiple = true;
      const first = createFile("a.pdf", "application/pdf");
      upload.setFiles([first]);
      const events = vi.fn();
      upload.addEventListener("input", events);
      upload.addEventListener("change", events);

      expect(upload.setFiles([first])).toBe(true);
      upload.setFiles([]);
      upload.setFiles([]);

      expect(events).toHaveBeenCalledTimes(2);
    });

    it("clears nothing quietly", async () => {
      const upload = await renderUpload();
      const events = vi.fn();
      upload.addEventListener("input", events);
      upload.addEventListener("change", events);

      upload.clearFiles();

      expect(events).not.toHaveBeenCalled();
    });
  });

  it("inherits ambient --violet-target-size from an ancestor until density or legacy size is set", async () => {
    const upload = await renderUpload();
    const wrapper = document.createElement("div");
    wrapper.style.setProperty("--violet-target-size", "28px");
    upload.parentElement?.replaceChild(wrapper, upload);
    wrapper.append(upload);
    await nextFrame();

    const field = upload.shadowRoot?.querySelector<HTMLElement>(".field");
    expect(field).not.toBeNull();
    expect(getComputedStyle(field!).getPropertyValue("--_target-size").trim()).toBe("28px");

    upload.density = "compact";
    await nextFrame();
    expect(getComputedStyle(field!).getPropertyValue("--_target-size").trim()).toBe("24px");
  });

  it("clears a refusal error when the kept file is chosen again without re-emitting change", async () => {
    const upload = await renderUpload();
    upload.accept = ".txt";
    await nextFrame();

    const input = upload.shadowRoot?.querySelector("input") as HTMLInputElement;
    const chooseNative = (files: File[]) => {
      const transfer = new DataTransfer();
      for (const file of files) {
        transfer.items.add(file);
      }
      input.files = transfer.files;
      input.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
      input.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    };

    const allowed = createFile("a.txt", "text/plain");
    const refused = createFile("b.csv", "text/csv");

    let inputCount = 0;
    let changeCount = 0;
    upload.addEventListener("input", () => (inputCount += 1));
    upload.addEventListener("change", () => (changeCount += 1));

    chooseNative([allowed]);
    await nextFrame();
    expect(upload.files).toEqual([allowed]);
    expect(upload.invalid).toBe(false);
    expect(inputCount).toBe(1);
    expect(changeCount).toBe(1);

    chooseNative([refused]);
    await nextFrame();
    expect(upload.files).toEqual([allowed]);
    expect(upload.invalid).toBe(true);
    expect(upload.validationMessage).toContain("b.csv");
    expect(upload.shadowRoot?.querySelector(".error")?.textContent).toContain("b.csv");
    expect(input.value).toBe("");
    expect(inputCount).toBe(1);
    expect(changeCount).toBe(1);

    chooseNative([allowed]);
    await nextFrame();
    expect(upload.files).toEqual([allowed]);
    expect(upload.invalid).toBe(false);
    expect(upload.validationMessage).toBe("");
    expect(upload.checkValidity()).toBe(true);
    expect(upload.shadowRoot?.querySelector(".error")).toBeNull();
    expect(inputCount).toBe(1);
    expect(changeCount).toBe(1);
  });

  it("updates FormData when name changes and omits files when name is removed", async () => {
    const upload = await renderUpload();
    const form = upload.closest("form") as HTMLFormElement;
    const file = createFile("a.txt", "text/plain");

    expect(upload.setFiles([file])).toBe(true);
    await nextFrame();
    expect(new FormData(form).get("field-map")).toBe(file);

    upload.name = "attachments";
    await nextFrame();
    const renamed = new FormData(form);
    expect(renamed.get("field-map")).toBeNull();
    expect(renamed.get("attachments")).toBe(file);

    upload.removeAttribute("name");
    await nextFrame();
    expect(Array.from(new FormData(form).entries())).toEqual([]);
  });

  it.each(["disabled", "fieldset"] as const)(
    "blocks file removal and disables remove buttons when disabled via %s",
    async (mode) => {
      const upload = await renderUpload();
      const form = upload.closest("form") as HTMLFormElement;
      const fieldset = document.createElement("fieldset");
      if (mode === "fieldset") {
        form.append(fieldset);
        fieldset.append(upload);
      }

      const file = createFile("a.txt", "text/plain");
      expect(upload.setFiles([file])).toBe(true);
      await nextFrame();

      if (mode === "disabled") {
        upload.disabled = true;
      } else {
        fieldset.disabled = true;
      }
      await nextFrame();

      const removeHost = upload.shadowRoot?.querySelector<HTMLElement & { disabled: boolean }>(
        '[part~="remove-button"]',
      );
      const removeButton = removeHost?.shadowRoot?.querySelector("button");
      expect(removeHost?.disabled).toBe(true);
      expect(removeButton?.disabled).toBe(true);

      const events = vi.fn();
      upload.addEventListener("remove", events);
      upload.addEventListener("input", events);
      upload.addEventListener("change", events);

      removeHost?.click();
      upload.removeFileAt(0);
      await nextFrame();

      expect(upload.files).toEqual([file]);
      expect(events).not.toHaveBeenCalled();
    },
  );

  it("disables remove buttons when fieldset disables an upload initially rendered disabled", async () => {
    const upload = await renderUpload();
    const form = upload.closest("form") as HTMLFormElement;
    const fieldset = document.createElement("fieldset");
    form.append(fieldset);
    fieldset.append(upload);

    upload.disabled = true;
    const file = createFile("a.txt", "text/plain");
    expect(upload.setFiles([file])).toBe(true);
    await nextFrame();

    const removeHost = upload.shadowRoot?.querySelector<HTMLElement & { disabled: boolean }>(
      '[part~="remove-button"]',
    );
    expect(removeHost?.disabled).toBe(true);

    upload.disabled = false;
    await nextFrame();
    expect(removeHost?.disabled).toBe(false);

    fieldset.disabled = true;
    await nextFrame();
    expect(removeHost?.disabled).toBe(true);
    expect(removeHost?.shadowRoot?.querySelector("button")?.disabled).toBe(true);
  });
});
