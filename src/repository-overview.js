/** Extract introductory prose, skipping badges, code, front matter and setup sections.
 * @param {string} text */
function introduction(text) {
  const prose = text
    .replace(/\r\n/g, "\n")
    .replace(/^---\n[\s\S]*?\n---(?:\n|$)/, "")
    .replace(/<!--[^]*?(?:-->|$)/g, "")
    .replace(/^(?:`{3,}|~{3,})[^\n]*\n[^]*?(?:^(?:`{3,}|~{3,})[^\n]*$|(?![^]))/gm, "")
    .replace(/^#{1,6}\s+(?:installation|install|getting started|quick start|usage|development|setup|table of contents)\s*#*\s*$[^]*/im, "")
    .replace(/^#{1,6}\s+.*$|^[^\n]+\n[=-]{3,}$/gm, "\n")
    .replace(/\[?!\[[^\]]*\]\([^\n]*?\)(?:\]\([^\n]*?\))?/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
  return prose
    .split(/\n\s*\n/)
    .map((part) => part.trim())
    .find((part) => part && !/^(?:[-*+] |\d+\. |\||https?:|\[.*\]:)/.test(part))
    ?.replace(/\*\*|`/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** @param {string[]} names @param {(path: string) => Promise<string>} read */
export async function repositoryOverview(names, read) {
  const sources = [
    ...["readme.md", "readme.markdown", "readme.rst", "readme.txt", "readme"].map((name) => names.find((entry) => entry.toLowerCase() === name)),
    ...["package.json", "pyproject.toml", "Cargo.toml"].filter((name) => names.includes(name)),
  ];
  for (const source of sources) {
    if (!source) continue;
    try {
      const content = await read(source);
      let description;
      if (source === "package.json") description = JSON.parse(content).description;
      else if (source.endsWith(".toml")) {
        const section = content.match(/^\[(?:project|tool\.poetry|package)\][^\S\n]*\n([^]*?)(?=^\[|(?![^]))/m)?.[1];
        description = section?.match(/^description\s*=\s*["'](.+?)["']\s*(?:#.*)?$/m)?.[1];
      } else description = introduction(content);
      if (typeof description !== "string" || !description.trim()) continue;
      description = description.trim().replace(/\s+/g, " ");
      return { source, description: description.length <= 340 ? description : description.slice(0, 339).replace(/\s+\S*$/, "") + "…" };
    } catch {
      // An unreadable README or invalid manifest can still have a usable sibling.
    }
  }
  const manifests = [
    ["Cargo.toml", "Rust project"],
    ["go.mod", "Go module"],
    ["pyproject.toml", "Python project"],
    ["Package.swift", "Swift package"],
    ["pom.xml", "Maven project"],
    ["package.json", "JavaScript package"],
  ];
  const detected = manifests.find(([file]) => names.includes(file));
  return detected
    ? { source: detected[0], description: `This repository contains a ${detected[1]}. Its purpose is not documented yet.` }
    : { source: null, description: "This repository has no documented description yet." };
}
