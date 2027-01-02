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

  it("renders collapsed ranges and the full page sequence for page 8 of 20", async () => {
    const pagination = await renderPagination(`
            <violet-pagination page="8" page-count="20" sibling-count="1" boundary-count="1"></violet-pagination>
        `);

    const labels = Array.from(pagination.shadowRoot?.querySelectorAll(".list > li") ?? [], (item) =>
      item.textContent?.trim(),
    );
    expect(labels).toEqual(["Previous", "1", "...", "7", "8", "9", "...", "20", "Next"]);
    expect(pagination.shadowRoot?.querySelectorAll(".ellipsis").length).toBe(2);
  });

  it("refreshes button disabled state when disabled changes with no other change", async () => {
    const pagination = await renderPagination(`
            <violet-pagination disabled page="1" page-count="3"></violet-pagination>
        `);

    const buttonStates = () =>
      Array.from(
        pagination.shadowRoot?.querySelectorAll<HTMLButtonElement>(".button") ?? [],
        (button) => [button.textContent?.trim(), button.disabled],
      );

    expect(buttonStates()).toEqual([
      ["Previous", true],
      ["1", true],
      ["2", true],
      ["3", true],
      ["Next", true],
    ]);

    pagination.disabled = false;
    await nextFrame();

    expect(buttonStates()).toEqual([
      ["Previous", true],
      ["1", true],
      ["2", false],
      ["3", false],
      ["Next", false],
    ]);

    pagination.disabled = true;
    await nextFrame();

    expect(buttonStates()).toEqual([
      ["Previous", true],
      ["1", true],
      ["2", true],
      ["3", true],
      ["Next", true],
    ]);
  });

  it("shows one page for counts of zero and one without duplicating page numbers", async () => {
    const threePages = await renderPagination(`
            <violet-pagination page="1" page-count="3" sibling-count="1" boundary-count="1"></violet-pagination>
        `);
    expect(
      Array.from(threePages.shadowRoot?.querySelectorAll(".list > li") ?? [], (item) =>
        item.textContent?.trim(),
      ),
    ).toEqual(["Previous", "1", "2", "3", "Next"]);

    const zeroPages = await renderPagination(`
            <violet-pagination page="1" page-count="0"></violet-pagination>
        `);
    expect(
      Array.from(zeroPages.shadowRoot?.querySelectorAll(".list > li") ?? [], (item) =>
        item.textContent?.trim(),
      ),
    ).toEqual(["Previous", "1", "Next"]);

    const onePage = await renderPagination(`
            <violet-pagination page="1" page-count="1"></violet-pagination>
        `);
    expect(
      Array.from(onePage.shadowRoot?.querySelectorAll(".list > li") ?? [], (item) =>
        item.textContent?.trim(),
      ),
    ).toEqual(["Previous", "1", "Next"]);
  });
});
