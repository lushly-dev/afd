import { afterEach, describe, expect, it } from "vitest";

import "./violet-pagination.define";
import type { VioletPagination } from "./violet-pagination";

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function renderPagination(markup: string): Promise<VioletPagination> {
  document.body.innerHTML = markup;
  await customElements.whenDefined("violet-pagination");
  await nextFrame();
  await nextFrame();
  return document.querySelector("violet-pagination") as VioletPagination;
}

describe("violet-pagination", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("marks the current page with aria-current", async () => {
    const pagination = await renderPagination(`
            <violet-pagination page="4" page-count="9"></violet-pagination>
        `);

    const currentButton = pagination.shadowRoot?.querySelector("[aria-current='page']");
    expect(currentButton?.textContent?.trim()).toBe("4");
  });

  it("announces change with the page when a person navigates, and nothing on a script's write (#4225)", async () => {
    const pagination = await renderPagination(`
            <violet-pagination page="2" page-count="5"></violet-pagination>
        `);

    const heard: Array<[string, unknown]> = [];
    for (const type of ["change", "page-change", "input"]) {
      pagination.addEventListener(type, (event) => {
        heard.push([type, (event as CustomEvent).detail]);
      });
    }

    const nextButton = pagination.shadowRoot?.querySelector(
      "[aria-label='Next page']",
    ) as HTMLButtonElement | null;
    nextButton?.click();
    await nextFrame();

    expect(pagination.page).toBe(3);
    expect(heard).toEqual([["change", { page: 3 }]]);

    pagination.page = 5;
    await nextFrame();
    expect(heard).toEqual([["change", { page: 3 }]]);
  });

  it("renders collapsed ranges for larger page counts", async () => {
    const pagination = await renderPagination(`
            <violet-pagination page="8" page-count="20" sibling-count="1" boundary-count="1"></violet-pagination>
        `);

    const ellipses = pagination.shadowRoot?.querySelectorAll(".ellipsis");
    expect(ellipses?.length).toBeGreaterThan(0);
  });
});
