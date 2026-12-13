import { describe, expect, it } from "vitest";

import { matchesReviewedGreenhouseSubmitRequest } from "./reviewed-greenhouse-submit-request.js";

type Capture = Parameters<typeof matchesReviewedGreenhouseSubmitRequest>[0];
const approved = { fieldName: "job_application[answers_attributes][17][text_value]", text: "Résumé + café 100% & tea\n下一行 📄\n" };
const short = { fieldName: "letter", text: "Reviewed letter" };
const urlType = "application/x-www-form-urlencoded";
const boundary = "----WebKitFormBoundary1234567890abcd";
const multipartType = "multipart/form-data; boundary=" + boundary;

function urlCapture(body: string | Buffer, overrides: Partial<Capture> = {}): Capture {
  return { method: "POST", contentType: urlType, body: Buffer.from(body), ...overrides };
}

function part(headers: string, value: string | Buffer): Buffer {
  return Buffer.concat([Buffer.from("--" + boundary + "\r\n" + headers + "\r\n\r\n"), Buffer.from(value), Buffer.from("\r\n")]);
}

function textPart(name: string, value: string | Buffer): Buffer {
  return part('Content-Disposition: form-data; name="' + name + '"', value);
}

function filePart(name: string, value: Buffer, filename = "resume.pdf"): Buffer {
  return part('Content-Disposition: form-data; name="' + name + '"; filename="' + filename + '"\r\nContent-Type: application/pdf', value);
}

function multipart(...parts: Buffer[]): Capture {
  return { method: "POST", contentType: multipartType,
    body: Buffer.concat([...parts, Buffer.from("--" + boundary + "--\r\n")]) };
}

describe("reviewed Greenhouse submit request", () => {
  it("reads a uniquely named native URL-encoded textarea including UTF-8, +, % and HTML CRLF", () => {
    const form = new URLSearchParams([
      ["_charset_", "UTF-8"], ["tag", "one"], ["tag", "two"],
      [approved.fieldName, approved.text.replace(/\n/g, "\r\n")],
    ]);
    const wire = urlCapture(form.toString());
    const before = Buffer.from(wire.body!);
    expect(matchesReviewedGreenhouseSubmitRequest({ ...wire, contentLength: String(before.length) }, approved)).toBe(true);
    expect(wire.body).toEqual(before);
  });

  it("accepts byte-for-byte text equality and never equates spacing or Unicode normalization", () => {
    const raw = { fieldName: "letter", text: "Café\nNext\n" };
    const capture = (text: string) => urlCapture(new URLSearchParams({ letter: text }).toString());
    expect(matchesReviewedGreenhouseSubmitRequest(capture(raw.text), raw)).toBe(true);
    for (const text of [raw.text.trim(), raw.text + " ", raw.text.normalize("NFD"), raw.text.replace(/\n/g, "\r")]) {
      expect(matchesReviewedGreenhouseSubmitRequest(capture(text), raw)).toBe(false);
    }
  });

  it.each([
    ["absent field", "other=Reviewed+letter"],
    ["wrong case", "Letter=Reviewed+letter"],
    ["duplicate matching field", "letter=Reviewed+letter&letter=Reviewed+letter"],
    ["duplicate escaped field name", "letter=Reviewed+letter&%6Cetter=Reviewed+letter"],
    ["changed text", "letter=Another+letter"],
    ["invalid percent escape in target", "letter=Reviewed%ZZletter"],
    ["incomplete hex pair", "letter=Reviewed+letter&other=%A"],
    ["invalid UTF-8 in unrelated value", "letter=Reviewed+letter&other=%C0%AF"],
    ["invalid UTF-8 in unrelated name", "letter=Reviewed+letter&%FF=true"],
    ["trailing empty tuple", "letter=Reviewed+letter&"],
    ["bare unrelated key", "letter=Reviewed+letter&other"],
    ["unencoded separator in a value", "letter=Reviewed+letter&other=a=b"],
    ["unsupported declared charset", "letter=Reviewed+letter&_charset_=iso-8859-1"],
    ["NUL in a field name", "letter=Reviewed+letter&letter%00=x"],
  ])("rejects URL-encoded %s", (_label, body) => {
    expect(matchesReviewedGreenhouseSubmitRequest(urlCapture(body), short)).toBe(false);
  });

  it.each<[string, Partial<Capture>]>([
    ["non-POST method", { method: "PUT" }],
    ["omitted body", { body: null }],
    ["empty body", { body: Buffer.alloc(0) }],
    ["absent type", { contentType: null }],
    ["unsupported type", { contentType: "application/json" }],
    ["unsupported charset", { contentType: urlType + "; charset=windows-1252" }],
    ["duplicated charset", { contentType: urlType + "; charset=utf-8; charset=utf-8" }],
    ["multiple types", { contentType: urlType + ", " + urlType }],
    ["compressed body", { contentEncoding: "gzip" }],
    ["combined encodings", { contentEncoding: "identity, identity" }],
    ["wrong content length", { contentLength: "1000" }],
    ["combined content length", { contentLength: "22, 22" }],
    ["oversize content type", { contentType: urlType + " ".repeat(257) }],
    ["oversize encoded form", { body: Buffer.from("letter=Reviewed+letter&padding=" + "a".repeat(256 * 1024)) }],
  ])("rejects %s", (_label, overrides) => {
    expect(matchesReviewedGreenhouseSubmitRequest(urlCapture("letter=Reviewed+letter", overrides), short)).toBe(false);
  });

  it("accepts a UTF-8 charset header and preserves a real replacement character", () => {
    const text = "literal \uFFFD";
    const body = "letter=literal+%EF%BF%BD";
    const capture = urlCapture(body, { contentType: urlType + '; charset="UTF-8"', contentEncoding: "identity" });
    expect(matchesReviewedGreenhouseSubmitRequest(capture, { ...short, text })).toBe(true);
    expect(matchesReviewedGreenhouseSubmitRequest(urlCapture("letter=literal+%FF"), { ...short, text })).toBe(false);
    expect(matchesReviewedGreenhouseSubmitRequest(urlCapture(Buffer.from([0xff, 0x61])), short)).toBe(false);
  });

  it("checks native multipart serialization with a binary attachment, without changing the captured bytes", async () => {
    const fields = new FormData();
    fields.append("resume", new Blob([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0xff, 0x00])], { type: "application/pdf" }), "resume.pdf");
    fields.append(approved.fieldName, approved.text);
    fields.append("email", "fixture@example.invalid");
    const encoded = new Request("https://example.invalid/synthetic", { method: "POST", body: fields });
    const bytes = Buffer.from(await encoded.arrayBuffer());
    const backing = Buffer.concat([Buffer.from("prefix"), bytes, Buffer.from("suffix")]);
    const body = backing.subarray(6, 6 + bytes.length);
    expect(matchesReviewedGreenhouseSubmitRequest({ method: "POST", contentType: encoded.headers.get("content-type"), body }, approved)).toBe(true);
    expect(body).toEqual(bytes);
  });

  it("requires the exact approved PDF name, field and bytes in a reviewed multipart request", () => {
    const bytes = Buffer.from("%PDF-approved\0");
    const attachment = { fieldName: "job_application[resume]", filename: "resume.pdf" as const, mimeType: "application/pdf" as const, bytes };
    const reviewed = { ...short, attachment };
    const exact = multipart(filePart(attachment.fieldName, bytes, attachment.filename), textPart(short.fieldName, short.text));
    expect(matchesReviewedGreenhouseSubmitRequest(exact, reviewed)).toBe(true);
    for (const capture of [
      multipart(textPart(short.fieldName, short.text)),
      multipart(filePart("other", bytes), textPart(short.fieldName, short.text)),
      multipart(filePart(attachment.fieldName, bytes, "other.pdf"), textPart(short.fieldName, short.text)),
      multipart(filePart(attachment.fieldName, Buffer.from("%PDF-changed"), attachment.filename), textPart(short.fieldName, short.text)),
      multipart(filePart(attachment.fieldName, bytes, attachment.filename), filePart("other", Buffer.from("%PDF-extra")), textPart(short.fieldName, short.text)),
      multipart(filePart(attachment.fieldName, bytes, attachment.filename), filePart(attachment.fieldName, bytes, attachment.filename), textPart(short.fieldName, short.text)),
      multipart(part(`Content-Disposition: form-data; name="${attachment.fieldName}"; filename="${attachment.filename}"\r\nContent-Type: text/plain`, bytes), textPart(short.fieldName, short.text)),
      multipart(filePart(attachment.fieldName, bytes, attachment.filename), textPart(attachment.fieldName, "text"), textPart(short.fieldName, short.text)),
      urlCapture(new URLSearchParams({ [short.fieldName]: short.text }).toString()),
    ]) expect(matchesReviewedGreenhouseSubmitRequest(capture, reviewed)).toBe(false);
    expect(matchesReviewedGreenhouseSubmitRequest(exact, { ...reviewed, attachment: { ...attachment, bytes: Buffer.from("not pdf") } })).toBe(false);
  });

  it("accepts a well-formed quoted boundary and an optional final CRLF", () => {
    const all = multipart(textPart(short.fieldName, short.text));
    const body = all.body!.subarray(0, -2);
    expect(matchesReviewedGreenhouseSubmitRequest({ ...all, body, contentType: 'multipart/form-data; boundary="' + boundary + '"' }, short)).toBe(true);
  });

  it.each([
    ["absent field", [textPart("other", short.text)]],
    ["duplicate text", [textPart("letter", short.text), textPart("letter", short.text)]],
    ["same-name file", [filePart("letter", Buffer.from(short.text))]],
    ["duplicate file and text", [textPart("letter", short.text), filePart("letter", Buffer.from("same"), "")]],
    ["wrong text", [textPart("letter", "Different letter")]],
    ["invalid UTF-8 data", [textPart("letter", short.text), textPart("other", Buffer.from([0xff]))]],
    ["UTF-8 BOM drift", [textPart("letter", "\uFEFF" + short.text)]],
    ["bad charset", [textPart("letter", short.text), textPart("_charset_", "ISO-8859-1")]],
    ["transfer encoding", [part('Content-Disposition: form-data; name="letter"\r\nContent-Transfer-Encoding: base64', Buffer.from(short.text).toString("base64"))]],
    ["explicit non-native text encoding", [part('Content-Disposition: form-data; name="letter"\r\nContent-Type: text/plain; charset=iso-8859-1', short.text)]],
    ["duplicate disposition name", [part('Content-Disposition: form-data; name="other"; name="letter"', short.text)]],
    ["duplicate disposition header", [part('Content-Disposition: form-data; name="other"\r\nContent-Disposition: form-data; name="letter"', short.text)]],
    ["filename extension parameter", [part('Content-Disposition: form-data; name="letter"; filename*=UTF-8\'\'letter.txt', short.text)]],
  ] as const)("rejects multipart %s", (_label, fields) => {
    expect(matchesReviewedGreenhouseSubmitRequest(multipart(...fields), short)).toBe(false);
  });

  it("rejects mismatched boundaries, truncated framing and bytes after the closing boundary", () => {
    const complete = multipart(textPart("letter", short.text));
    const body = Buffer.from(complete.body!);
    for (const capture of [
      { ...complete, contentType: "multipart/form-data; boundary=other" },
      { ...complete, contentType: multipartType + "; boundary=" + boundary },
      { ...complete, body: body.subarray(0, -5) },
      { ...complete, body: Buffer.concat([body, Buffer.from("unparsed data")]) },
    ]) expect(matchesReviewedGreenhouseSubmitRequest(capture, short)).toBe(false);
  });

  it("preserves the reviewed text, attachment and aggregate form bounds", () => {
    const maxText = "界".repeat(20_000);
    const capture = (text: string) => urlCapture(new URLSearchParams({ letter: text }).toString());
    expect(matchesReviewedGreenhouseSubmitRequest(capture(maxText), { ...short, text: maxText })).toBe(true);
    expect(matchesReviewedGreenhouseSubmitRequest(capture(maxText + "x"), { ...short, text: maxText + "x" })).toBe(false);

    const letter = textPart("letter", short.text);
    const maxAttachment = Buffer.alloc(5 * 1024 * 1024);
    expect(matchesReviewedGreenhouseSubmitRequest(multipart(filePart("resume", maxAttachment), letter), short)).toBe(true);
    expect(matchesReviewedGreenhouseSubmitRequest(multipart(filePart("resume", maxAttachment), filePart("extra", Buffer.alloc(1)), letter), short)).toBe(false);
    expect(matchesReviewedGreenhouseSubmitRequest(multipart(letter, textPart("padding", Buffer.alloc(256 * 1024, 97))), short)).toBe(false);
    expect(matchesReviewedGreenhouseSubmitRequest(multipart(filePart("resume", Buffer.alloc(6 * 1024 * 1024)), letter), short)).toBe(false);
  });
});
