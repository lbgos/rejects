/** Password and code fields, also ones a "show password" button turned into text. */
export const SECRET_FIELDS =
  "input[type=password], input[autocomplete~=current-password], input[autocomplete~=new-password], input[autocomplete~=one-time-code]";

// A frame from another site cannot be reached from the page, so it is neither read nor masked.
const ROOTS = `const roots = (root) => [root, ...[...root.querySelectorAll("*")].flatMap((element) => {
  const inner = element.shadowRoot ?? element.contentDocument;
  return inner ? roots(inner) : [];
})];`;
const TEXT = `roots(document).flatMap((root) => [
  ...[...(root.host ? root.children : [root.body])].map((element) => element?.innerText ?? ""),
  ...[...root.querySelectorAll("input:not([type=password]), textarea")].map((field) => field.value),
]).join("\\n")`;

/** What the page shows as text, with its fields, open shadow roots and same-origin frames. */
export const PAGE_TEXT = `(() => { ${ROOTS} return ${TEXT}; })()`;

const MASK_LAYER = "t3-mask";
// In a layer, "!important" beats the page's own "!important".
const MASK_CSS = `@layer ${MASK_LAYER} { ${SECRET_FIELDS} {
  color: #f0f !important; -webkit-text-fill-color: #f0f !important; background: #f0f !important;
  transition: none !important; animation: none !important;
} }`;
// Camoufox runs this outside the page's own world, where only the unwrapped page object takes a sheet.
const SHEETS = `const own = (object) => object.wrappedJSObject ?? object;
const unmask = (root) => {
  const sheets = own(root).adoptedStyleSheets;
  for (let index = sheets.length - 1; index >= 0; index--)
    if (sheets[index].cssRules[0]?.name === "${MASK_LAYER}") sheets.splice(index, 1);
};`;

/** Paints over the secret fields until `UNMASK_FIELDS`, also ones the page draws again. Answers with the page's text. */
export const MASK_FIELDS = `(() => {
  ${ROOTS} ${SHEETS}
  for (const root of roots(document)) {
    unmask(root);
    const sheet = new (own((root.ownerDocument ?? root).defaultView).CSSStyleSheet)();
    sheet.replaceSync(${JSON.stringify(MASK_CSS)});
    own(root).adoptedStyleSheets.push(sheet);
  }
  return ${TEXT};
})()`;

/** `covered` is false when a visible secret field was not painted over, as in a frame added since the mask. */
export const UNMASK_FIELDS = `(() => {
  ${ROOTS} ${SHEETS}
  const all = roots(document);
  const covered = all.every((root) => [...root.querySelectorAll(${JSON.stringify(SECRET_FIELDS)})].every((field) => {
    const { webkitTextFillColor, backgroundColor } = getComputedStyle(field);
    return field.getClientRects().length === 0 ||
      [webkitTextFillColor, backgroundColor].every((color) => color === "rgb(255, 0, 255)");
  }));
  for (const root of all) unmask(root);
  return { covered, text: ${TEXT} };
})()`;
