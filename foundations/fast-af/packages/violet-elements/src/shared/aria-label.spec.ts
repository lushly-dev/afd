import "../slider/violet-slider.define";
import "../switch/violet-switch.define";
import "../text-field/violet-text-field.define";
import { Observable } from "@lushly-dev/fast-element";
import { afterEach, expect, it } from "vitest";
import { getAxNodes, isChromium } from "../../test/ax-tree";

function settle(): Promise<void> {
  return new Promise((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
}

afterEach(() => {
  document.body.replaceChildren();
});

for (const [tag, role] of [
  ["violet-switch", "switch"],
  ["violet-slider", "slider"],
  ["violet-text-field", "textbox"],
] as const) {
  it(`${tag} follows aria-label while focused and after a move`, async () => {
    const host = document.createElement(tag);
    if (role === "switch") host.textContent = "Notifications";
    host.setAttribute("aria-label", "First");
    document.body.append(host);
    await settle();
    const input = host.shadowRoot!.querySelector("input")!;
    input.focus();

    async function checkName(name: string) {
      await settle();
      expect(host.shadowRoot?.activeElement).toBe(input);
      expect.soft(input.getAttribute("aria-label")).toBe(role === "switch" && !name ? null : name);
      if (isChromium) {
        const node = (await getAxNodes()).find((item) => item.role?.value === role);
        expect.soft(node?.name?.value).toBe(name || (role === "switch" ? "Notifications" : ""));
      }
    }

    host.setAttribute("aria-label", "Second");
    await checkName("Second");
    host.removeAttribute("aria-label");
    await checkName("");
    host.setAttribute("aria-label", "Third");
    await checkName("Third");

    // FAST unbinds detached inputs even if the host observer is still running.
    let notifications = 0;
    const subscriber = {
      handleChange() {
        notifications++;
      },
    };
    const notifier = Observable.getNotifier(host);
    notifier.subscribe(subscriber, "aria-label");
    host.remove();
    host.setAttribute("aria-label", "Detached");
    await settle();
    expect(notifications).toBe(0);
    expect.soft(input.getAttribute("aria-label")).toBe("Third");
    const section = document.createElement("section");
    document.body.append(section);
    section.append(host);
    await settle();
    input.focus();
    await checkName("Detached");
    host.setAttribute("aria-label", "Moved");
    await checkName("Moved");
    notifier.unsubscribe(subscriber, "aria-label");
    expect.soft(notifications).toBe(1);

    if (role !== "switch") {
      host.setAttribute("label", "Visible");
      await settle();
      host.setAttribute("aria-label", "Hidden");
      await checkName("Visible");
      host.removeAttribute("label");
      await checkName("Hidden");
      host.setAttribute("aria-label", "Restored");
      await checkName("Restored");
    }
  });
}
