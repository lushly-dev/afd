import { expect, test } from "@playwright/test";
import { nullableBooleanConverter } from "./attributes.js";

// The migration guide offers this converter for an attribute that keeps an explicit "false".
for (const value of [true, false]) {
    test(`nullableBooleanConverter reads back the attribute it writes for ${value}`, () => {
        const attribute = nullableBooleanConverter.toView(value);

        expect(attribute).toBe(String(value));
        expect(
            nullableBooleanConverter.fromView(attribute),
            `the value read from "${attribute}"`,
        ).toBe(value);
    });
}

test("nullableBooleanConverter reads an empty attribute as null", () => {
    expect(nullableBooleanConverter.fromView("")).toBeNull();
});
