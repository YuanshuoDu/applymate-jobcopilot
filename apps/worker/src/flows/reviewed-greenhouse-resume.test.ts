import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import type { ElementHandle, JSHandle } from "playwright-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  findReviewedGreenhouseResumeInput, MAX_REVIEWED_GREENHOUSE_RESUME_BYTES, readReviewedGreenhouseResume,
  reviewedGreenhouseResumeIsCurrent, stageReviewedGreenhouseResume,
} from "./reviewed-greenhouse-resume.js";

const directories: string[] = [];

class Controls extends Array<SerializedInput> {
  namedItem(name: string): SerializedInput | null {
    const matches = this.filter(control => control.name === name);
    return matches.length === 1 ? matches[0]! : null;
  }
}

class SerializedInput {
  type = "file";
  name = "job_application[resume]";
  form: SerializedForm | null = null;
  isConnected = true;
  disabled = false;
  disabledByFieldset = false;
  files: Array<{ name: string; type: string; size: number }> = [];
  onUpload: (() => void) | null = null;

  matches(selector: string): boolean {
    return selector === ":disabled" && (this.disabled || this.disabledByFieldset);
  }

  async setInputFiles(file: { name: string; mimeType: string; buffer: Buffer }): Promise<void> {
    this.files = [{ name: file.name, type: file.mimeType, size: file.buffer.byteLength }];
    this.onUpload?.();
  }
}

class SerializedForm {
  elements = new Controls();
}

function invokeInPage<TArgs extends unknown[], TResult>(callback: (...args: TArgs) => TResult, ...args: TArgs): TResult {
  const isolated = runInNewContext(`(${callback.toString()})`, {
    HTMLFormElement: SerializedForm,
    HTMLInputElement: SerializedInput,
  }) as (...pageArgs: TArgs) => TResult;
  return isolated(...args);
}

function serializedFormFixture() {
  const owner = new SerializedForm();
  const input = new SerializedInput();
  input.form = owner;
  owner.elements.push(input);
  const handle = {
    evaluateHandle: async (callback: (form: HTMLFormElement | null) => unknown) => {
      const value = invokeInPage(callback, owner as unknown as HTMLFormElement);
      return { asElement: () => value ? value as ElementHandle<HTMLInputElement> : null };
    },
    evaluate: async <Args, Result>(callback: (form: HTMLFormElement | null, args: Args) => Result, args: Args) =>
      invokeInPage(callback, owner as unknown as HTMLFormElement, args),
  } as unknown as JSHandle<HTMLFormElement | null>;
  return { owner, input, handle };
}

async function fixture(bytes: Buffer): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "reviewed-greenhouse-resume-"));
  directories.push(directory);
  const path = join(directory, "source.pdf");
  await writeFile(path, bytes);
  return path;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

describe("reviewed Greenhouse resume", () => {
  it("loads only a bounded PDF and assigns the fixed native multipart filename", async () => {
    const bytes = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.from([0xff, 0x00, 0x25])]);
    const approved = await readReviewedGreenhouseResume(await fixture(bytes));
    expect(approved).toEqual({ filename: "resume.pdf", mimeType: "application/pdf", buffer: bytes });
  });

  it.each([undefined, "", "missing.pdf"])("does not resolve an absent path", async path => {
    await expect(readReviewedGreenhouseResume(path)).resolves.toBeNull();
  });

  it("rejects non-PDF and over-limit material before staging", async () => {
    expect(await readReviewedGreenhouseResume(await fixture(Buffer.from("not a pdf")))).toBeNull();
    expect(await readReviewedGreenhouseResume(await fixture(Buffer.concat([
      Buffer.from("%PDF-"), Buffer.alloc(MAX_REVIEWED_GREENHOUSE_RESUME_BYTES - 4),
    ])))).toBeNull();
  });

  it("keeps DOM checks self-contained after Playwright serializes them and rejects upload-time renaming", async () => {
    const fixture = serializedFormFixture();
    const input = await findReviewedGreenhouseResumeInput(fixture.handle);
    expect(input).not.toBeNull();
    const file = { filename: "resume.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-approved") } as const;
    const binding = await stageReviewedGreenhouseResume(input!, fixture.handle, file);
    expect(binding).toEqual({ fieldName: fixture.input.name, filename: file.filename, mimeType: file.mimeType, size: file.buffer.length });
    expect(await reviewedGreenhouseResumeIsCurrent(input!, fixture.handle, binding!)).toBe(true);

    const renamed = serializedFormFixture();
    renamed.input.onUpload = () => { renamed.input.name = "job_application[changed]"; };
    const renamedInput = await findReviewedGreenhouseResumeInput(renamed.handle);
    expect(await stageReviewedGreenhouseResume(renamedInput!, renamed.handle, file)).toBeNull();
  });

  it("rejects a file control disabled by its fieldset", async () => {
    const fixture = serializedFormFixture();
    fixture.input.disabledByFieldset = true;
    expect(await findReviewedGreenhouseResumeInput(fixture.handle)).toBeNull();
  });
});
