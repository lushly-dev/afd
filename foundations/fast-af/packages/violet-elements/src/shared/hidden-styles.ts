// A host display rule overrides the browser's hidden rule. Leave find-in-page
// to the browser and let a page's own display declarations take precedence.
export const hiddenStyles = ":host([hidden]:not([hidden=until-found i])){display:none}";
