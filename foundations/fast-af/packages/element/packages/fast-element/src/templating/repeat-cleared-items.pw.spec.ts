import { expect, test } from "@playwright/test";

for (const cleared of ["empty", "null", "undefined"] as const) {
    test(`repeat ignores the old array once its items are ${cleared}`, async ({
        page,
    }) => {
        const errors: string[] = [];
        page.on("pageerror", error => errors.push(error.message));
        await page.goto("/");

        const { rows, rebound } = await page.evaluate(async value => {
            // @ts-expect-error: Client module.
            const { html, repeat, Observable, Updates } = await import("/main.js");
            const model = { items: null as string[] | null | undefined };
            Observable.defineProperty(model, "items");
            const old = ["first"];
            model.items = old;
            const host = document.createElement("div");
            document.body.append(host);
            const row = html`<p>${(x: string) => x}</p>`;
            const view =
                html`${repeat((x: typeof model) => x.items as string[], row)}`.create();
            view.bind(model);
            view.appendTo(host);

            const clear = { empty: [], null: null, undefined }[value];
            model.items = clear;
            await Updates.next();
            // The list no longer shows this array, so changing it must not touch the list.
            old.push("second");
            await Updates.next();
            model.items = ["third"];
            await Updates.next();
            const readRows = () =>
                Array.from(host.querySelectorAll("p"), p => p.textContent);
            const rows = readRows();

            // Reusing the same array after clearing must restore its subscription.
            const current = model.items;
            model.items = clear;
            await Updates.next();
            model.items = current;
            await Updates.next();
            current.push("fourth");
            await Updates.next();
            return { rows, rebound: readRows() };
        }, cleared);

        expect(rows, "the rows after the list is given new items").toEqual(["third"]);
        expect(rebound).toEqual(["third", "fourth"]);
        expect(errors).toEqual([]);
    });
}
