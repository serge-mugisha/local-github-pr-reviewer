import { describe, expect, it } from "vitest";
import { omitGeneratedFiles } from "./reviewDiff.js";

const file = (path: string, line = "+x") =>
  `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n${line}\n`;

describe("omitGeneratedFiles", () => {
  it("drops generated files and names them", () => {
    const kept = file("src/a.ts") + file("src/lock.ts");
    expect(
      omitGeneratedFiles(file("package-lock.json") + kept + file("web/dist/app.min.js")),
    ).toEqual({ diff: kept, omittedFiles: ["package-lock.json", "web/dist/app.min.js"] });
  });

  it("is not fooled by file content that looks like a header", () => {
    const diff = file("src/a.ts", "+diff --git a/uv.lock b/uv.lock");
    expect(omitGeneratedFiles(diff)).toEqual({ diff, omittedFiles: [] });
  });

  it("keeps the diff whole when only generated files changed", () => {
    const diff = file("uv.lock");
    expect(omitGeneratedFiles(diff)).toEqual({ diff, omittedFiles: [] });
  });
});
