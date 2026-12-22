/** Password and code fields, also ones a "show password" button turned into text. */
export const SECRET_FIELDS =
  "input[type=password], input[autocomplete~=current-password], input[autocomplete~=new-password], input[autocomplete~=one-time-code]";

/** What the page shows as text, fields included. */
export const PAGE_TEXT = `[
  document.body?.innerText ?? "",
  ...[...document.querySelectorAll("input:not([type=password]), textarea")].map((field) => field.value),
].join("\\n")`;
