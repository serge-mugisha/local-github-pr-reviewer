/** Machine-written files: long, and reviewed through the change that produced them. */
const GENERATED_FILE = new RegExp(
  "(^|/)(package-lock\\.json|npm-shrinkwrap\\.json|yarn\\.lock|pnpm-lock\\.yaml|bun\\.lockb?|" +
    "uv\\.lock|poetry\\.lock|Pipfile\\.lock|Cargo\\.lock|Gemfile\\.lock|composer\\.lock|go\\.sum|" +
    "Podfile\\.lock|Package\\.resolved)$|\\.min\\.(js|css)$|\\.(js|css)\\.map$",
);

/**
 * Drop generated files from a unified diff and name them, so the reviewer can
 * still open one. A diff with nothing else is returned whole.
 */
export function omitGeneratedFiles(diff: string): { diff: string; omittedFiles: string[] } {
  // Only a file header can start a line with "diff --git": content lines carry a prefix.
  const sections = diff.split(/^(?=diff --git )/m);
  const omittedFiles: string[] = [];
  const kept = sections.filter((section) => {
    const path = /^diff --git a\/.+ b\/(.+)$/m.exec(section.split("\n", 1)[0]!)?.[1];
    if (!path || !GENERATED_FILE.test(path)) return true;
    omittedFiles.push(path);
    return false;
  });
  if (!kept.some((section) => section.startsWith("diff --git "))) {
    return { diff, omittedFiles: [] };
  }
  return { diff: kept.join(""), omittedFiles };
}
