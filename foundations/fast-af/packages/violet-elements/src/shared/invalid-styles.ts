import { css } from "@lushly-dev/fast-element";

/**
 * The broken edge of an invalid field in forced colours, which drop the colour of its border. It is
 * painted over the border, so the field keeps its size and its own focus ring. An unavailable field
 * keeps its unavailable look. Name here the part that draws a field's border; every field takes
 * these rules with its token defaults.
 */
export const invalidStyles = css.partial`
    @media (forced-colors: active) {
        :host([invalid]:not([disabled], :disabled)) :is(.control-frame, .control-shell > .trigger, .box) {
            position: relative;
            /* The page shows through the gaps whichever hover, open or focus rule applies. */
            border-color: Canvas !important;
            &::after {
                content: "";
                position: absolute;
                inset: -1px;
                border: 2px dashed ButtonText;
                border-radius: inherit;
                pointer-events: none;
            }
        }
    }
`;
