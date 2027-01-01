import { css } from "@lushly-dev/fast-element";

/** How much of its colour an unavailable control's text, icon or mark keeps. */
const DISABLED_OPACITY = "0.55";

/**
 * The cursor and forced-colours outline of an unavailable control. Apply it to the control, and
 * `disabledContentStyles` to the text and icons in it.
 */
export const disabledStyles = css.partial`
    cursor: not-allowed;
    @media (forced-colors: active) {
        /* Some unavailable controls still receive pointer or roving keyboard focus. */
        &:not(:focus-within),
        &:focus {
            outline: 3px double GrayText;
            outline-offset: -3px;
        }
        &:focus-visible {
            outline-color: Highlight;
        }
    }
`;

/**
 * Fade the text, icon or mark of an unavailable control. Opacity multiplies, so name the parts
 * that hold the content: never an element that can draw a focus ring while unavailable (a natively
 * disabled one loses focus) or that holds a popup or message, nor a part inside another faded one. System colours show the state in forced colours.
 */
export const disabledContentStyles = css.partial`
    @media (forced-colors: none) {
        opacity: ${DISABLED_OPACITY};
    }
`;

/**
 * Fade options through an inherited value rather than opacity on the list, so an unavailable
 * option in an unavailable list fades once.
 */
export const disabledOptionStyles = css.partial`
    @media (forced-colors: none) {
        --_option-content-opacity: ${DISABLED_OPACITY};
    }
`;
