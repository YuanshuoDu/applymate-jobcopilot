import { open } from "node:fs/promises";
import type { ElementHandle, JSHandle } from "playwright-core";

export const MAX_REVIEWED_GREENHOUSE_RESUME_BYTES = 5 * 1024 * 1024;
export type ReviewedGreenhouseResumeFile = Readonly<{ filename: "resume.pdf"; mimeType: "application/pdf"; buffer: Buffer }>;
export type ReviewedGreenhouseResumeBinding = Readonly<{
  fieldName: string;
  filename: "resume.pdf";
  mimeType: "application/pdf";
  size: number;
}>;

export async function readReviewedGreenhouseResume(path: string | undefined): Promise<ReviewedGreenhouseResumeFile | null> {
  if (!path) return null;
  let file: Awaited<ReturnType<typeof open>> | undefined;
  try {
    file = await open(path, "r");
    const before = await file.stat();
    if (!before.isFile() || before.size < 5 || before.size > MAX_REVIEWED_GREENHOUSE_RESUME_BYTES) return null;
    const buffer = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < buffer.length) {
      const read = await file.read(buffer, offset, buffer.length - offset, offset);
      if (!read.bytesRead) return null;
      offset += read.bytesRead;
    }
    const after = await file.stat();
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs ||
      !buffer.subarray(0, 5).equals(Buffer.from("%PDF-"))) return null;
    return { filename: "resume.pdf", mimeType: "application/pdf", buffer };
  } catch {
    return null;
  } finally {
    await file?.close().catch(() => undefined);
  }
}

export async function findReviewedGreenhouseResumeInput(
  form: JSHandle<HTMLFormElement | null>,
): Promise<ElementHandle<HTMLInputElement> | null> {
  try {
    const handle = await form.evaluateHandle(owner => {
      if (!owner) return null;
      const validName = (name: string) => typeof name === "string" && !!name.trim() && !/["\\\u0000-\u001f\u007f]/.test(name) && !/%(?:0a|0d|22)/i.test(name);
      const files = Array.from(owner.elements).filter((control): control is HTMLInputElement =>
        control instanceof HTMLInputElement && control.type === "file");
      if (files.length !== 1) return null;
      const input = files[0]!;
      if (input.form !== owner || !input.isConnected || input.disabled || input.matches(":disabled") || !validName(input.name) ||
        owner.elements.namedItem(input.name) !== input || input.files?.length !== 0) return null;
      return input;
    });
    return handle.asElement() as ElementHandle<HTMLInputElement> | null;
  } catch {
    return null;
  }
}

export async function stageReviewedGreenhouseResume(
  input: ElementHandle<HTMLInputElement>, form: JSHandle<HTMLFormElement | null>, file: ReviewedGreenhouseResumeFile,
): Promise<ReviewedGreenhouseResumeBinding | null> {
  try {
    const fieldName = await currentResumeFieldName(input, form, null);
    if (!fieldName) return null;
    await input.setInputFiles({ name: file.filename, mimeType: file.mimeType, buffer: Buffer.from(file.buffer) });
    const bound = await currentResumeFieldName(input, form, file);
    return bound === fieldName ? { fieldName: bound, filename: file.filename, mimeType: file.mimeType, size: file.buffer.byteLength } : null;
  } catch {
    return null;
  }
}

export async function reviewedGreenhouseResumeIsCurrent(
  input: ElementHandle<HTMLInputElement>, form: JSHandle<HTMLFormElement | null>, binding: ReviewedGreenhouseResumeBinding,
): Promise<boolean> {
  return (await currentResumeFieldName(input, form, binding)) === binding.fieldName;
}

async function currentResumeFieldName(
  input: ElementHandle<HTMLInputElement>, form: JSHandle<HTMLFormElement | null>,
  expected: ReviewedGreenhouseResumeFile | ReviewedGreenhouseResumeBinding | null,
): Promise<string | null> {
  return form.evaluate((owner, { element, expectedFile }) => {
    if (!(owner instanceof HTMLFormElement) || !(element instanceof HTMLInputElement)) return null;
    const validName = (name: string) => typeof name === "string" && !!name.trim() && !/["\\\u0000-\u001f\u007f]/.test(name) && !/%(?:0a|0d|22)/i.test(name);
    const inputs = Array.from(owner.elements).filter((control): control is HTMLInputElement =>
      control instanceof HTMLInputElement && control.type === "file");
    const name = element.name;
    if (inputs.length !== 1 || inputs[0] !== element || element.form !== owner || !element.isConnected || element.disabled || element.matches(":disabled") ||
      !validName(name) || owner.elements.namedItem(name) !== element) return null;
    const files = element.files;
    if (!expectedFile) return files?.length === 0 ? name : null;
    if (files?.length !== 1) return null;
    const file = files[0]!;
    return file.name === expectedFile.filename && file.type === expectedFile.mimeType && file.size === expectedFile.size
      ? name : null;
  }, { element: input, expectedFile: expected ? {
    filename: expected.filename, mimeType: expected.mimeType,
    size: "buffer" in expected ? expected.buffer.byteLength : expected.size,
  } : null });
}
