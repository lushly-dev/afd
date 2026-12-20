import { css } from "@lushly-dev/fast-element";

/**
 * Hatch the control without dimming its text or changing the hit area. Keep
 * dashed edges for drop targets and let system colours replace the pattern.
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
    @media (forced-colors: none) {
        /* State and hover background shorthands must not erase the cue. */
        background-image: repeating-linear-gradient(
            135deg,
            transparent 0 5px,
            color-mix(in srgb, currentColor 20%, transparent) 5px 6px
        ) !important;
    }
`;

/** A compact mark needs closer stripes, including on a mid-tone switch track. */
export const disabledMarkStyles = css.partial`
    ${disabledStyles}
    @media (forced-colors: none) {
        background-image: repeating-linear-gradient(
            135deg,
            transparent 0 3px,
            color-mix(in srgb, currentColor 48%, transparent) 3px 4px
        ) !important;
    }
`;
