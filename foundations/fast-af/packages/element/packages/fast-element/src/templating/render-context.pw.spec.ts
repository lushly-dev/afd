import { expect, test } from "@playwright/test";

test.describe("Render context", () => {
    for (const mode of ["explicit", "registered"]) {
        test(`reuses the ${mode} template for a replacement item`, async ({ page }) => {
            await page.goto("/");
            const result = await page.evaluate(async mode => {
                const { html, Observable, render, RenderInstruction, Updates } =
                    // @ts-expect-error: Client module.
                    await import("/main.js");

                class Item {
                    constructor(public name: string) {}
                }

                const host = {} as { item: Item };
                Observable.defineProperty(host, "item");
                host.item = new Item("Alice");
                const names: string[] = [];
                const template = html`<span>${(item: Item) => item.name}</span>`;
                const child = {
                    create() {
                        const view = template.create();
                        const bind = view.bind.bind(view);
                        view.bind = (item: Item) => {
                            names.push(item.name);
                            bind(item);
                        };
                        return view;
                    },
                };
                const data = (x: typeof host) => x.item;
                RenderInstruction.register({ type: Item, template: child });
                const directive =
                    mode === "explicit" ? render(data, child) : render(data);
                html`${directive}`.render(host, document.body);
                const span = document.querySelector("span");

                Observable.notify(host, "item");
                await Updates.next();
                host.item = new Item("Bob");
                await Updates.next();

                return {
                    names,
                    reused: span === document.querySelector("span"),
                    text: span?.textContent,
                };
            }, mode);

            expect(result).toEqual({
                names: ["Alice", "Bob"],
                reused: true,
                text: "Bob",
            });
        });
    }

    test("does not bind replacement data to the outgoing template", async ({ page }) => {
        await page.goto("/");
        const result = await page.evaluate(async () => {
            // @ts-expect-error: Client module.
            const { html, Observable, render, Updates } = await import("/main.js");
            const host = {} as { item: { kind: string } };
            Observable.defineProperty(host, "item");
            host.item = { kind: "a" };

            const seen: string[] = [];
            const first = html`<span>${(item: typeof host.item) => {
                seen.push(item.kind);
                return item.kind;
            }}</span>`;
            const second = html`<span>second</span>`;
            const directive = render(
                (x: typeof host) => x.item,
                (x: typeof host) => (x.item.kind === "a" ? first : second),
            );
            html`${directive}`.render(host, document.body);
            host.item = { kind: "b" };
            await Updates.next();
            return { seen, text: document.querySelector("span")?.textContent };
        });

        expect(result).toEqual({ seen: ["a"], text: "second" });
    });

    test("hydrates with the parent and parent context available at first bind", async ({
        page,
    }) => {
        await page.goto("/");
        const result = await page.evaluate(async () => {
            // @ts-expect-error: Client module.
            const { html, render, enableHydration } = await import("/main.js");
            enableHydration();

            const host = { item: "Alice" };
            const container = document.createElement("div");
            container.innerHTML =
                "<!--fe:b--><span><!--fe:b-->Alice<!--fe:/b--></span><!--fe:/b-->";
            const span = container.querySelector("span");
            const bindings: boolean[] = [];
            const child = html`<span>${(item: string, c: any) => {
                bindings.push(c.parent === host && c.parentContext === view.context);
                return item;
            }}</span>`;
            const template = html`${render((x: typeof host) => x.item, child)}`;
            const view = template.hydrate(container.firstChild, container.lastChild);
            view.bind(host);
            return { bindings, reused: span === container.querySelector("span") };
        });

        expect(result).toEqual({ bindings: [true], reused: true });
    });
});
