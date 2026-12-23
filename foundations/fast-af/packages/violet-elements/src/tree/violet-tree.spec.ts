import { afterEach, describe, expect, it } from "vitest";

import {
  assertHostDescribedByLifecycle,
  assertLateSupportingTextDescribedBy,
} from "../../test/described-by";
import "../tree-item/violet-tree-item.define";
import "./violet-tree.define";
import type { VioletTree } from "./violet-tree";

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function renderTree(markup: string): Promise<VioletTree> {
  document.body.innerHTML = markup;
  await customElements.whenDefined("violet-tree");
  await customElements.whenDefined("violet-tree-item");
  await nextFrame();
  await nextFrame();
  return document.querySelector("violet-tree") as VioletTree;
}

describe("violet-tree", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("selects an item and emits change when a tree item is clicked", async () => {
    const tree = await renderTree(`
            <violet-tree value="propagation">
                <violet-tree-item value="operations" expanded>
                    Operations
                    <violet-tree-item value="propagation">Propagation</violet-tree-item>
                    <violet-tree-item value="irrigation">Irrigation</violet-tree-item>
                </violet-tree-item>
            </violet-tree>
        `);

    let emittedValue = "";
    tree.addEventListener("change", (event) => {
      emittedValue = (event as CustomEvent<{ value: string }>).detail.value;
    });

    const target = tree.querySelector('violet-tree-item[value="irrigation"]') as HTMLElement | null;
    target?.shadowRoot
      ?.querySelector("[part='row']")
      ?.dispatchEvent(new MouseEvent("click", { bubbles: true, composed: true }));
    await nextFrame();

    expect(tree.value).toBe("irrigation");
    expect(emittedValue).toBe("irrigation");
    expect(target?.getAttribute("aria-selected")).toBe("true");
  });

  it("describes its tree by the host's aria-describedby targets and its own caption", async () => {
    const tree = await renderTree(`
      <violet-tree label="Operations">
        <violet-tree-item value="propagation">Propagation</violet-tree-item>
      </violet-tree>
    `);
    await assertHostDescribedByLifecycle({
      host: tree,
      getControls: (el) => [el.shadowRoot?.querySelector('[role="tree"]') as HTMLElement],
      supportingText: "Choose an operations zone.",
      errorText: "Select an active zone.",
      axMatcher: (node) => node.role?.value === "tree" && node.name?.value === "Operations",
    });
  });

  it("links supporting text added after connection to its tree", async () => {
    await assertLateSupportingTextDescribedBy(
      () => {
        const tree = document.createElement("violet-tree") as VioletTree;
        tree.label = "Operations";
        const item = document.createElement("violet-tree-item");
        item.setAttribute("value", "propagation");
        item.textContent = "Propagation";
        tree.append(item);
        return tree;
      },
      {
        getControls: (el) => [el.shadowRoot?.querySelector('[role="tree"]') as HTMLElement],
        supportingText: "Choose an operations zone.",
        axMatcher: (node) => node.role?.value === "tree" && node.name?.value === "Operations",
      },
    );
  });

  it("announces change only when the value changes, activate on every pick, and lets no item's request out (#4225)", async () => {
    const tree = await renderTree(`
            <div class="outside">
                <violet-tree value="propagation">
                    <violet-tree-item value="operations" expanded>
                        Operations
                        <violet-tree-item value="propagation">Propagation</violet-tree-item>
                        <violet-tree-item value="irrigation">Irrigation</violet-tree-item>
                    </violet-tree-item>
                </violet-tree>
            </div>
        `);
    const heard: Array<[string, unknown]> = [];
    const outside = document.querySelector(".outside") as HTMLElement;
    for (const type of ["change", "activate", "select-request", "toggle-request"]) {
      outside.addEventListener(type, (event) => heard.push([type, (event as CustomEvent).detail]));
    }
    const click = (value: string, part = "row") =>
      tree
        .querySelector(`violet-tree-item[value="${value}"]`)
        ?.shadowRoot?.querySelector(`[part='${part}']`)
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true, composed: true }));

    click("irrigation");
    click("irrigation");
    await nextFrame();
    const irrigation = tree.querySelector('violet-tree-item[value="irrigation"]') as HTMLElement;
    expect(heard).toEqual([
      ["change", { value: "irrigation", itemId: irrigation.id }],
      ["activate", { itemValue: "irrigation", itemId: irrigation.id }],
      ["activate", { itemValue: "irrigation", itemId: irrigation.id }],
    ]);

    heard.length = 0;
    tree.value = "propagation";
    await nextFrame();
    expect(heard).toEqual([]);

    // A branch's toggle collapses it, and its request stays inside the tree too.
    click("operations", "toggle");
    await nextFrame();
    expect(
      tree.querySelector('violet-tree-item[value="operations"]')?.hasAttribute("expanded"),
    ).toBe(false);
    expect(heard).toEqual([]);
  });

  it("supports arrow key expansion and focus movement", async () => {
    const tree = await renderTree(`
            <violet-tree>
                <violet-tree-item value="operations">
                    Operations
                    <violet-tree-item value="propagation">Propagation</violet-tree-item>
                    <violet-tree-item value="irrigation">Irrigation</violet-tree-item>
                </violet-tree-item>
                <violet-tree-item value="reports">Reports</violet-tree-item>
            </violet-tree>
        `);

    const root = tree.querySelector('violet-tree-item[value="operations"]') as HTMLElement | null;
    root?.focus();
    root?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, composed: true }),
    );
    await nextFrame();

    expect(root?.getAttribute("aria-expanded")).toBe("true");

    root?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, composed: true }),
    );
    await nextFrame();

    const child = tree.querySelector('violet-tree-item[value="propagation"]') as HTMLElement | null;
    expect(child?.getAttribute("tabindex")).toBe("0");
  });

  it("moves focus with typeahead", async () => {
    const tree = await renderTree(`
            <violet-tree>
                <violet-tree-item value="operations">Operations</violet-tree-item>
                <violet-tree-item value="reports">Reports</violet-tree-item>
                <violet-tree-item value="settings">Settings</violet-tree-item>
            </violet-tree>
        `);

    const first = tree.querySelector('violet-tree-item[value="operations"]') as HTMLElement | null;
    first?.focus();
    first?.dispatchEvent(new KeyboardEvent("keydown", { key: "r", bubbles: true, composed: true }));
    await nextFrame();

    const reports = tree.querySelector('violet-tree-item[value="reports"]') as HTMLElement | null;
    expect(reports?.getAttribute("tabindex")).toBe("0");
  });

  it("labels the inner tree from aria-label without reflecting a default onto the host", async () => {
    const tree = await renderTree(`
            <violet-tree>
                <violet-tree-item value="a">A</violet-tree-item>
            </violet-tree>
        `);
    const inner = () => tree.shadowRoot?.querySelector('[role="tree"]') as HTMLElement;

    expect(tree.hasAttribute("aria-label")).toBe(false);
    expect(inner().getAttribute("aria-label")).toBe("Tree");

    const labelled = await renderTree(`
            <violet-tree aria-label="Site map">
                <violet-tree-item value="a">A</violet-tree-item>
            </violet-tree>
        `);
    await nextFrame();
    expect(labelled.shadowRoot?.querySelector('[role="tree"]')?.getAttribute("aria-label")).toBe(
      "Site map",
    );
  });
});

describe("violet-tree value and items (#5602)", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  const selected = (tree: VioletTree) =>
    [...tree.querySelectorAll("violet-tree-item")]
      .filter((item) => item.getAttribute("aria-selected") === "true")
      .map((item) => item.getAttribute("value"));

  const item = (value: string) => {
    const element = document.createElement("violet-tree-item");
    element.setAttribute("value", value);
    element.textContent = value;
    return element;
  };

  it.each(["docs", "app"])("selects the item that value names in markup: %s", async (value) => {
    const tree = await renderTree(`
            <violet-tree value="${value}">
                <violet-tree-item value="src" expanded>
                    src
                    <violet-tree-item value="app">app.ts</violet-tree-item>
                </violet-tree-item>
                <violet-tree-item value="docs">docs</violet-tree-item>
            </violet-tree>
        `);

    expect(tree.value).toBe(value);
    expect(selected(tree)).toEqual([value]);
  });

  it("keeps the item that value names selected while it is disabled", async () => {
    const tree = await renderTree(`
            <violet-tree value="docs">
                <violet-tree-item value="src">src</violet-tree-item>
                <violet-tree-item value="docs" disabled>docs</violet-tree-item>
            </violet-tree>
        `);
    expect(selected(tree)).toEqual(["docs"]);

    tree.querySelector("violet-tree-item")?.append(item("app"));
    await nextFrame();
    expect(tree.value).toBe("docs");
    expect(selected(tree)).toEqual(["docs"]);
  });

  it("keeps a value no item has yet and selects the item when it arrives, at the root or in a branch", async () => {
    const tree = await renderTree('<violet-tree value="docs"></violet-tree>');
    const changes: Event[] = [];
    tree.addEventListener("change", (event) => changes.push(event));

    const src = item("src");
    tree.append(src);
    await nextFrame();
    expect(tree.value).toBe("docs");
    expect(selected(tree)).toEqual([]);

    tree.append(item("docs"));
    await nextFrame();
    expect(selected(tree)).toEqual(["docs"]);

    tree.value = "app";
    expect(tree.value).toBe("app");
    expect(selected(tree)).toEqual([]);

    const app = item("app");
    src.append(app);
    await nextFrame();
    expect(tree.value).toBe("app");
    expect(selected(tree)).toEqual(["app"]);
    expect(app.getAttribute("aria-level")).toBe("2");

    // The value outlives its item, but not an item that arrives marked selected.
    app.remove();
    await nextFrame();
    expect(tree.value).toBe("app");
    const marked = item("notes");
    marked.setAttribute("selected", "");
    tree.append(marked);
    await nextFrame();
    expect(tree.value).toBe("notes");
    expect(selected(tree)).toEqual(["notes"]);
    expect(changes).toEqual([]);
  });
});

describe("violet-tree construction", () => {
  it("can be created with document.createElement", () => {
    expect(() => document.createElement("violet-tree")).not.toThrow();
  });

  it("emits expanded-change and expands lazy expandable branches by keyboard", async () => {
    const tree = await renderTree(`
            <violet-tree>
                <violet-tree-item value="remote" expandable>Remote</violet-tree-item>
                <violet-tree-item value="leaf">Leaf</violet-tree-item>
            </violet-tree>
        `);
    const details: { value: string; expanded: boolean }[] = [];
    tree.addEventListener("expanded-change", (event) => {
      details.push((event as CustomEvent<{ value: string; expanded: boolean }>).detail);
    });

    const remote = tree.querySelector('violet-tree-item[value="remote"]') as HTMLElement;
    const leaf = tree.querySelector('violet-tree-item[value="leaf"]') as HTMLElement;
    expect(remote.getAttribute("aria-expanded")).toBe("false");
    expect(leaf.hasAttribute("aria-expanded")).toBe(false);

    remote.focus();
    remote.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, composed: true }),
    );
    await nextFrame();
    remote.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, composed: true }),
    );
    await nextFrame();

    expect(details).toEqual([
      expect.objectContaining({ value: "remote", expanded: true }),
      expect.objectContaining({ value: "remote", expanded: false }),
    ]);
  });
});
