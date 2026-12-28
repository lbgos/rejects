import { assert, it } from "@effect/vitest";

import { draftSummary, rawMessage } from "./gmail.ts";

const decoded = (raw: string | undefined) => Buffer.from(raw ?? "", "base64url").toString("utf8");
const encoded = (data: string | Uint8Array) => Buffer.from(data).toString("base64url");

const textPart = (body: string, contentType = "text/plain; charset=UTF-8") => ({
  mimeType: "text/plain",
  headers: [{ name: "Content-Type", value: contentType }],
  body: { data: encoded(body) },
});

interface TestPart {
  readonly mimeType?: string;
  readonly filename?: string;
  readonly body?: { readonly data?: string };
  readonly headers?: ReadonlyArray<{ readonly name: string; readonly value: string }>;
  readonly parts?: ReadonlyArray<TestPart>;
}
const draft = (payload: TestPart) => ({ id: "r-1", message: { id: "m1", payload } });

it("builds a reply in the thread and refuses header values that add lines", () => {
  const message = decoded(
    rawMessage(
      { to: "anna@example.com", subject: "Вторник", body: "Да, в 10." },
      { messageId: "<b@example.com>", references: "<a@example.com>" },
    ),
  );
  assert.include(message, "To: anna@example.com\r\n");
  assert.include(message, `Subject: =?UTF-8?B?${Buffer.from("Вторник").toString("base64")}?=`);
  assert.include(
    message,
    "In-Reply-To: <b@example.com>\r\nReferences: <a@example.com> <b@example.com>",
  );
  assert.include(message, Buffer.from("Да, в 10.").toString("base64"));
  for (const injected of [
    { to: "anna@example.com\r\nBcc: someone@example.net", subject: "Hi", body: "" },
    { to: "anna@example.com", subject: "Hi\nBcc: someone@example.net", body: "" },
    { to: "anna@example.com", cc: "x@example.com\rBcc: y@example.net", subject: "Hi", body: "" },
  ])
    assert.isUndefined(rawMessage(injected));
});

it("names every recipient header of a draft in full", () => {
  const many = Array.from({ length: 12 }, (_, i) => `person${i}@example.com`).join(", ");
  const headers = [
    { name: "To", value: many },
    { name: "cc", value: "copy@example.com" },
    { name: "BCC", value: "hidden@example.net" },
    { name: "Subject", value: "Hi" },
  ];
  assert.deepEqual(draftSummary({ id: "r-1", message: { id: "m1", payload: { headers } } }), {
    draftId: "r-1",
    messageId: "m1",
    to: many,
    cc: "copy@example.com",
    bcc: "hidden@example.net",
    subject: "Hi",
    replyTo: "",
    attachments: [],
    cardProblem: "no-text",
  });
});

it("reads a plain draft's text unchanged", () => {
  const summary = draftSummary(
    draft({
      mimeType: "multipart/mixed",
      headers: [{ name: "Reply-To", value: "reply@example.com" }],
      parts: [textPart("  First line\r\nSecond line  \rThird\r\n")],
    }),
  );
  assert.equal(summary.replyTo, "reply@example.com");
  assert.equal(summary.text, "  First line\nSecond line  \rThird\n");
  assert.deepEqual(summary.attachments, []);
  assert.isUndefined(summary.cardProblem);
});

it("decodes the plain text with its own charset", () => {
  const bytes = Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]);
  const summary = draftSummary(
    draft({
      mimeType: "text/plain",
      headers: [{ name: "Content-Type", value: 'text/plain; charset="windows-1251"' }],
      body: { data: encoded(bytes) },
    }),
  );
  assert.equal(summary.text, "Привет");
});

it("has no card for an HTML draft, both parts, or no plain-text part", () => {
  const htmlPart: TestPart = {
    mimeType: "text/html",
    body: { data: encoded("<p>Hello</p>") },
  };
  const html = draft(htmlPart);
  assert.equal(draftSummary(html).cardProblem, "html");
  assert.isUndefined(draftSummary(html).text);

  const both = draft({
    mimeType: "multipart/alternative",
    parts: [textPart("plain words"), htmlPart],
  });
  assert.equal(draftSummary(both).cardProblem, "html");
  assert.isUndefined(draftSummary(both).text);

  const attachmentOnly = draft({
    mimeType: "application/pdf",
    filename: "contract.pdf",
    body: { data: "" },
  });
  assert.equal(draftSummary(attachmentOnly).cardProblem, "no-text");
  assert.deepEqual(draftSummary(attachmentOnly).attachments, ["contract.pdf"]);
});

it("lists named attachments, inline ones and unnamed parts from nested multipart", () => {
  const payload = draft({
    mimeType: "multipart/mixed",
    parts: [
      {
        mimeType: "multipart/related",
        parts: [
          textPart("Body"),
          {
            mimeType: "image/png",
            filename: "фото.png",
            headers: [{ name: "Content-Disposition", value: "inline" }],
          },
        ],
      },
      {
        mimeType: "application/pdf",
        filename: "report.pdf",
      },
      { mimeType: "application/octet-stream", filename: "" },
      { mimeType: "text/plain", filename: "notes.txt", body: { data: encoded("More") } },
      { ...textPart("A second text"), filename: "" },
    ],
  });
  const summary = draftSummary(payload);
  assert.equal(summary.text, "Body");
  assert.deepEqual(summary.attachments, [
    "фото.png",
    "report.pdf",
    "unnamed file",
    "notes.txt",
    "unnamed file",
  ]);
});

it.each([
  { length: 20_000, cardProblem: undefined },
  { length: 20_001, cardProblem: "too-long" },
])("accepts a $length-character draft as $cardProblem", ({ length, cardProblem }) => {
  const summary = draftSummary(draft(textPart("a".repeat(length))));
  assert.equal(summary.text?.length, cardProblem === undefined ? length : undefined);
  assert.equal(summary.cardProblem, cardProblem);
});

it.each([
  {
    label: "there",
    headers: [{ name: "Reply-To", value: "reply@example.com" }],
    replyTo: "reply@example.com",
  },
  { label: "not", headers: [], replyTo: "" },
])("passes Reply-To $label", ({ headers, replyTo }) => {
  const summary = draftSummary(
    draft({
      mimeType: "text/plain",
      headers: [...headers, { name: "Content-Type", value: "text/plain; charset=UTF-8" }],
      body: { data: encoded("Hi") },
    }),
  );
  assert.equal(summary.replyTo, replyTo);
});
