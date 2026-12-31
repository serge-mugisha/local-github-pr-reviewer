/** Machine-written files: long, and reviewed through the change that produced them. */
const GENERATED_FILE = new RegExp(
  "(^|/)(package-lock\\.json|npm-shrinkwrap\\.json|yarn\\.lock|pnpm-lock\\.yaml|bun\\.lockb?|" +
    "uv\\.lock|poetry\\.lock|Pipfile\\.lock|Cargo\\.lock|Gemfile\\.lock|composer\\.lock|go\\.sum|" +
    "Podfile\\.lock|Package\\.resolved)$|\\.min\\.(js|css)$|\\.(js|css)\\.map$",
);

// Only a file header can start a line with "diff --git": content lines carry a prefix.
function fileSections(diff: string): string[] {
  return diff.split(/^(?=diff --git )/m).filter(Boolean);
}

function sectionPath(section: string): string | undefined {
  return /^diff --git a\/.+ b\/(.+)$/.exec(section.split("\n", 1)[0]!)?.[1];
}

// A file renamed to a generated name still holds the source that was removed.
function isGenerated(section: string, path: string): boolean {
  const oldPath = /^rename from (.+)$/m.exec(section)?.[1] ?? path;
  return GENERATED_FILE.test(path) && GENERATED_FILE.test(oldPath);
}

/** Keep whole files, in order, while they fit in `maxBytes`. The others come back as `rest`. */
export function splitDiff(
  diff: string,
  maxBytes: number,
): { diff: string; rest: string; restFiles: string[] } {
  const kept: string[] = [];
  const rest: string[] = [];
  let left = maxBytes;
  for (const section of fileSections(diff)) {
    const size = Buffer.byteLength(section);
    if (size <= left) {
      kept.push(section);
      left -= size;
    } else {
      rest.push(section);
    }
  }
  return {
    diff: kept.join(""),
    rest: rest.join(""),
    restFiles: rest.map((section) => sectionPath(section) ?? "(unnamed file)"),
  };
}

/**
 * Drop generated files from a unified diff and name them, so the reviewer can
 * still open one. A diff with nothing else is returned whole.
 */
export function omitGeneratedFiles(diff: string): { diff: string; omittedFiles: string[] } {
  const sections = fileSections(diff);
  const omittedFiles: string[] = [];
  const kept = sections.filter((section) => {
    const path = sectionPath(section);
    if (!path || !isGenerated(section, path)) return true;
    omittedFiles.push(path);
    return false;
  });
  if (!kept.some((section) => section.startsWith("diff --git "))) {
    return { diff, omittedFiles: [] };
  }
  return { diff: kept.join(""), omittedFiles };
}
