import { expect, test } from "@playwright/test";

test.describe("Attribute guards", () => {
    for (const failure of ["callback", "converter"]) {
        test(`recovers both directions after a throwing ${failure}`, async ({ page }) => {
            await page.goto("/");
            const result = await page.evaluate(async failure => {
                // @ts-expect-error: Client module.
                const { FASTElement, Updates, uniqueElementName } = await import("/main.js");
                class TestEl extends FASTElement {
                    valueChanged(_: unknown, value: string) {
                        if (failure === "callback" && value === "bad") {
                            throw new Error("callback");
                        }
                    }
                }

                const converter = {
                    fromView: (value: string) => value,
                    toView(value: string) {
                        if (value === "bad") {
                            throw new Error("converter");
                        }
                        return value;
                    },
                };
                const name = uniqueElementName();
                await TestEl.define({ name, attributes: [{ property: "value", converter }] });
                const element = document.createElement(name) as any;
                let error;
                Updates.setMode(false);
                try {
                    if (failure === "callback") {
                        element.attributeChangedCallback("value", null, "bad");
                    } else {
                        element.value = "bad";
                    }
                } catch (e) {
                    error = (e as Error).message;
                } finally {
                    Updates.setMode(true);
                }

                element.setAttribute("value", "incoming");
                const property = element.value;
                element.value = "outgoing";
                await Updates.next();
                return { error, property, attribute: element.getAttribute("value") };
            }, failure);

            expect(result).toEqual({
                error: failure,
                property: "incoming",
                attribute: "outgoing",
            });
        });
    }
});
