import { describe, it, expect, vi } from "vitest";
import { generateResumePdf } from "./resume-pdf.js";
import { readFileSync, statSync, unlinkSync } from "node:fs";

describe("generateResumePdf", () => {
  it("generates PDF file that exists and has content", async () => {
    const path = await generateResumePdf("test-user", {
      personalInfo: { fullName: "Jean Dupont", email: "jean@test.com" },
      skills: ["TypeScript", "React"],
      experience: [
        { title: "Engineer", company: "Acme", startDate: "2020", endDate: "2024" },
      ],
    });
    expect(path).toMatch(/\.pdf$/);
    expect(statSync(path).size).toBeGreaterThan(500);
    // Clean up
    unlinkSync(path);
  });

  it("keeps concurrent same-owner renders isolated when the clock is fixed", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_735_689_600_000);
    const paths: string[] = [];
    try {
      const results = await Promise.allSettled([
        generateResumePdf("same-owner", { personalInfo: { fullName: "First Candidate" }, summary: "First snapshot" }),
        generateResumePdf("same-owner", { personalInfo: { fullName: "Second Candidate" }, summary: "Second snapshot" }),
      ]);
      for (const result of results) if (result.status === "fulfilled") paths.push(result.value);
      expect(results.every(result => result.status === "fulfilled")).toBe(true);
      expect(paths).toHaveLength(2);
      expect(new Set(paths.map(path => path.split(/[\\/]/).at(-1))).size).toBe(2);
      expect(readFileSync(paths[0]!).equals(readFileSync(paths[1]!))).toBe(false);
    } finally {
      now.mockRestore();
      for (const path of paths) unlinkSync(path);
    }
  });
});
