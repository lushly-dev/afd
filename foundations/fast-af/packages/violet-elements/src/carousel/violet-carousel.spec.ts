import { afterEach, describe, expect, it } from "vitest";
import { cdp, server } from "vitest/browser";

const isChromium = server.browser === "chromium";

import "./violet-carousel.define";
import type { VioletCarousel } from "./violet-carousel";

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

/** Waits for the viewport's scroll to end, or 1.5 s when it does not move, and two frames more. */
async function scrollSettled(carousel: VioletCarousel): Promise<void> {
  const viewport = carousel.shadowRoot?.querySelector(".viewport");
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 1500);
    viewport?.addEventListener(
      "scrollend",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
  await nextFrame();
  await nextFrame();
}

async function renderCarousel(markup?: string): Promise<VioletCarousel> {
  document.body.innerHTML =
    markup ??
    `
            <violet-carousel label="Test carousel">
                <section data-label="Slide one">Slide one</section>
                <section data-label="Slide two">Slide two</section>
                <section data-label="Slide three">Slide three</section>
            </violet-carousel>
        `;

  await customElements.whenDefined("violet-carousel");
  await nextFrame();
  await nextFrame();

  return document.querySelector("violet-carousel") as VioletCarousel;
}

describe("violet-carousel", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("renders pager dots for each slotted slide", async () => {
    const carousel = await renderCarousel();

    const dots = carousel.shadowRoot?.querySelectorAll(".dot");
    expect(dots?.length).toBe(3);
  });

  it("announces change with the index when next is clicked (#4225)", async () => {
    const carousel = await renderCarousel();

    const heard: Array<[string, unknown]> = [];
    for (const type of ["change", "slide-change"]) {
      carousel.addEventListener(type, (event) => {
        heard.push([type, (event as CustomEvent).detail]);
      });
    }

    const nextButton = carousel.shadowRoot?.querySelector(
      "[part='next-button']",
    ) as HTMLButtonElement | null;
    nextButton?.click();
    await nextFrame();

    expect(carousel.activeIndex).toBe(1);
    expect(heard).toEqual([["change", { activeIndex: 1 }]]);
  });

  it("announces one change for a jump, not the slides its scroll passes (#4225)", async () => {
    const carousel = await renderCarousel();
    const heard: unknown[] = [];
    carousel.addEventListener("change", (event) => heard.push((event as CustomEvent).detail));

    const dots = carousel.shadowRoot?.querySelectorAll<HTMLButtonElement>(".dot");
    dots?.[2]?.click();
    await scrollSettled(carousel);

    expect(carousel.activeIndex).toBe(2);
    expect(heard).toEqual([{ activeIndex: 2 }]);
  });

  it("announces nothing when activeIndex is set from script, through the scroll that follows (#4225)", async () => {
    const carousel = await renderCarousel();
    const heard: unknown[] = [];
    carousel.addEventListener("change", (event) => heard.push((event as CustomEvent).detail));

    carousel.activeIndex = 2;
    await scrollSettled(carousel);
    expect(carousel.activeIndex).toBe(2);

    carousel.activeIndex = 0;
    await scrollSettled(carousel);
    expect(carousel.activeIndex).toBe(0);
    expect(heard).toEqual([]);
  });

  it("announces change when a person's own scroll settles on another slide (#4225)", async () => {
    const carousel = await renderCarousel();
    const heard: unknown[] = [];
    carousel.addEventListener("change", (event) => heard.push((event as CustomEvent).detail));
    const viewport = carousel.shadowRoot?.querySelector(".viewport") as HTMLElement;
    const slides = Array.from(carousel.children) as HTMLElement[];

    viewport.scrollTo({ left: slides[1]?.offsetLeft ?? 0, behavior: "instant" });
    await scrollSettled(carousel);

    expect(carousel.activeIndex).toBe(1);
    expect(heard).toEqual([{ activeIndex: 1 }]);
  });

  it("announces a person's scroll across several slides once, where it ends (#4225)", async () => {
    const carousel = await renderCarousel();
    const heard: unknown[] = [];
    carousel.addEventListener("change", (event) => heard.push((event as CustomEvent).detail));
    const viewport = carousel.shadowRoot?.querySelector(".viewport") as HTMLElement;
    const slides = Array.from(carousel.children) as HTMLElement[];

    viewport.scrollTo({ left: slides[2]?.offsetLeft ?? 0, behavior: "smooth" });
    await scrollSettled(carousel);

    expect(carousel.activeIndex).toBe(2);
    expect(heard).toEqual([{ activeIndex: 2 }]);
  });

  describe("without scrollend", () => {
    let restore: (() => void) | undefined;

    afterEach(() => {
      restore?.();
      restore = undefined;
    });

    /**
     * Hides `onscrollend` wherever the window's prototype chain defines it, so the carousel takes
     * the browser for one without `scrollend`, and stops the `scrollend` events Chromium still
     * sends before they reach the viewport's own listener.
     */
    function hideScrollEnd(carousel: VioletCarousel): void {
      const removed: Array<[object, PropertyDescriptor]> = [];
      for (let owner: object | null = globalThis; owner; owner = Object.getPrototypeOf(owner)) {
        const descriptor = Object.getOwnPropertyDescriptor(owner, "onscrollend");
        if (descriptor) {
          removed.push([owner, descriptor]);
          delete (owner as Record<string, unknown>).onscrollend;
        }
      }
      const root = carousel.shadowRoot as ShadowRoot;
      const stop = (event: Event) => event.stopImmediatePropagation();
      root.addEventListener("scrollend", stop, { capture: true });
      restore = () => {
        root.removeEventListener("scrollend", stop, { capture: true });
        for (const [owner, descriptor] of removed) {
          Object.defineProperty(owner, "onscrollend", descriptor);
        }
      };
      expect("onscrollend" in globalThis).toBe(false);
    }

    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    it("keeps two script writes in a row quiet, ending on the second (#4225)", async () => {
      const carousel = await renderCarousel();
      hideScrollEnd(carousel);
      const heard: unknown[] = [];
      carousel.addEventListener("change", (event) => heard.push((event as CustomEvent).detail));

      carousel.activeIndex = 1;
      await pause(40);
      carousel.activeIndex = 2;
      await pause(1500);

      expect(carousel.activeIndex).toBe(2);
      expect(heard).toEqual([]);
    });

    it("announces a person's scroll across several slides once, after a pause (#4225)", async () => {
      const carousel = await renderCarousel();
      hideScrollEnd(carousel);
      const heard: unknown[] = [];
      carousel.addEventListener("change", (event) => heard.push((event as CustomEvent).detail));
      const viewport = carousel.shadowRoot?.querySelector(".viewport") as HTMLElement;
      const slides = Array.from(carousel.children) as HTMLElement[];

      viewport.scrollTo({ left: slides[2]?.offsetLeft ?? 0, behavior: "smooth" });
      await pause(1500);

      expect(carousel.activeIndex).toBe(2);
      expect(heard).toEqual([{ activeIndex: 2 }]);
    });
  });

  it("marks inactive slides inert and hidden", async () => {
    const carousel = await renderCarousel();
    const slides = Array.from(carousel.children) as HTMLElement[];

    expect(slides[0]?.hasAttribute("inert")).toBe(false);
    expect(slides[0]?.getAttribute("aria-hidden")).toBe("false");

    expect(slides[1]?.hasAttribute("inert")).toBe(true);
    expect(slides[1]?.getAttribute("aria-hidden")).toBe("true");
  });

  it("wraps to the first slide when loop is enabled", async () => {
    const carousel = await renderCarousel(`
            <violet-carousel label="Looping carousel" active-index="2" loop>
                <section data-label="Slide one">Slide one</section>
                <section data-label="Slide two">Slide two</section>
                <section data-label="Slide three">Slide three</section>
            </violet-carousel>
        `);

    const nextButton = carousel.shadowRoot?.querySelector(
      "[part='next-button']",
    ) as HTMLButtonElement | null;
    nextButton?.click();
    await nextFrame();

    expect(carousel.activeIndex).toBe(0);
  });

  it("supports multiple visible slides with a clamped leading index", async () => {
    const carousel = await renderCarousel(`
            <violet-carousel label="Card strip" slides-per-view="2" active-index="2">
                <section data-label="Slide one">Slide one</section>
                <section data-label="Slide two">Slide two</section>
                <section data-label="Slide three">Slide three</section>
            </violet-carousel>
        `);

    expect(carousel.activeIndex).toBe(1);
    expect(carousel.style.getPropertyValue("--_carousel-slides-per-view")).toBe("2");

    const slides = Array.from(carousel.children) as HTMLElement[];
    expect(slides[0]?.hasAttribute("inert")).toBe(true);
    expect(slides[1]?.hasAttribute("inert")).toBe(false);
    expect(slides[2]?.hasAttribute("inert")).toBe(false);
  });

  it("renders pager dots per reachable page in multi-card mode", async () => {
    const carousel = await renderCarousel(`
            <violet-carousel label="Card strip" slides-per-view="2">
                <section data-label="Slide one">Slide one</section>
                <section data-label="Slide two">Slide two</section>
                <section data-label="Slide three">Slide three</section>
            </violet-carousel>
        `);

    const dots = carousel.shadowRoot?.querySelectorAll(".dot");
    expect(dots?.length).toBe(2);
  });

  it("hides controls when all slides are already visible", async () => {
    const carousel = await renderCarousel(`
            <violet-carousel label="Fully visible strip" slides-per-view="2">
                <section data-label="Slide one">Slide one</section>
                <section data-label="Slide two">Slide two</section>
            </violet-carousel>
        `);

    const controls = carousel.shadowRoot?.querySelector(".controls") as HTMLElement | null;
    expect(controls?.hidden).toBe(true);
  });

  describe("native key handling", () => {
    it("does not cancel Tab, but cancels arrow navigation", async () => {
      const carousel = await renderCarousel();
      const viewport = carousel.shadowRoot?.querySelector(".viewport") as HTMLElement;
      const press = (key: string) => {
        const event = new KeyboardEvent("keydown", {
          key,
          bubbles: true,
          cancelable: true,
          composed: true,
        });
        viewport.dispatchEvent(event);
        return event;
      };

      expect(press("Tab").defaultPrevented).toBe(false);
      expect(press("a").defaultPrevented).toBe(false);
      expect(press("ArrowRight").defaultPrevented).toBe(true);
    });
  });

  if (isChromium)
    describe("coarse pointer sizing (#1569)", () => {
      async function emulateCoarsePointer(coarse: boolean): Promise<void> {
        const session = cdp() as unknown as {
          send(method: string, params?: object): Promise<unknown>;
        };
        if (coarse) {
          await session.send("Emulation.setTouchEmulationEnabled", {
            enabled: true,
            maxTouchPoints: 1,
          });
          await session.send("Emulation.setDeviceMetricsOverride", {
            width: 390,
            height: 844,
            deviceScaleFactor: 2,
            mobile: true,
          });
        } else {
          await session.send("Emulation.setTouchEmulationEnabled", { enabled: false });
          await session.send("Emulation.clearDeviceMetricsOverride");
        }
      }

      afterEach(async () => {
        await emulateCoarsePointer(false);
      });

      it("grows the carousel controls to the comfortable target size on coarse pointers", async () => {
        const carousel = await renderCarousel();
        const dot = carousel.shadowRoot?.querySelector(".dot") as HTMLButtonElement;
        const nextControl = carousel.shadowRoot
          ?.querySelector(".next-button")
          ?.shadowRoot?.querySelector("button") as HTMLButtonElement;

        expect(matchMedia("(any-pointer: coarse)").matches).toBe(false);
        expect(getComputedStyle(carousel).getPropertyValue("--_target-size").trim()).toBe("32px");
        expect(dot.getBoundingClientRect().width).toBeCloseTo(24, 0);
        expect(dot.getBoundingClientRect().height).toBeCloseTo(24, 0);
        expect(nextControl.getBoundingClientRect().height).toBeCloseTo(32, 0);

        await emulateCoarsePointer(true);
        await nextFrame();

        expect(matchMedia("(any-pointer: coarse)").matches).toBe(true);
        expect(getComputedStyle(carousel).getPropertyValue("--_target-size").trim()).toBe("44px");
        expect(dot.getBoundingClientRect().width).toBeCloseTo(44, 0);
        expect(dot.getBoundingClientRect().height).toBeCloseTo(44, 0);
        expect(nextControl.getBoundingClientRect().height).toBeCloseTo(44, 0);

        // An explicit --violet-target-size override still wins on coarse pointers.
        carousel.style.setProperty("--violet-target-size", "24px");
        await nextFrame();
        expect(getComputedStyle(carousel).getPropertyValue("--_target-size").trim()).toBe("24px");
        expect(dot.getBoundingClientRect().width).toBeCloseTo(24, 0);
        expect(dot.getBoundingClientRect().height).toBeCloseTo(24, 0);
      });
    });
});
