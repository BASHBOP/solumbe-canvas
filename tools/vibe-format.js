#!/usr/bin/env node
// vibe-format: enforce Vibe-style output formatting
// Pipe text through this to clean emoji, smart quotes, and normalize whitespace.
//
// Usage:
//   echo "text with 🎉 emoji" | node tools/vibe-format.js
//   cat README.md | node tools/vibe-format.js

import process from "node:process";

const EMOJI_REGEX = /\p{Emoji}/gu;
const SMART_QUOTES = /[""\u2018\u2019\u201C\u201D\u2039\u203A]/g;

async function main() {
  let input = "";

  if (process.argv[2]) {
    input = process.argv.slice(2).join(" ");
  } else if (process.stdin.isTTY) {
    process.stdout.write(`
vibe-format: clean text for Vibe-style output

Usage:
  echo "text with 🎉 emoji" | node tools/vibe-format.js
  cat file.md | node tools/vibe-format.js

Cleans:
  - Removes all emoji
  - Converts smart/curly quotes to straight quotes
  - Normalizes whitespace
  - Preserves code blocks and tables
`);
    return;
  } else {
    const { readFileSync } = await import("node:fs");
    input = readFileSync(0, "utf-8");
  }

  const lines = input.split("\n");
  const result = [];
  let inCodeBlock = false;

  for (const line of lines) {
    const trimmed = line.trim();

    // Preserve code blocks exactly
    if (trimmed.startsWith("```")) {
      inCodeBlock = !inCodeBlock;
      result.push(line);
      continue;
    }

    if (inCodeBlock) {
      result.push(line);
      continue;
    }

    // Preserve table lines exactly (start with |)
    if (trimmed.startsWith("|")) {
      result.push(line);
      continue;
    }

    // Clean regular lines
    result.push(line.replace(EMOJI_REGEX, "").replace(SMART_QUOTES, '"').replace(/\s+/g, " ").trim());
  }

  process.stdout.write(result.join("\n") + "\n");
}

main().catch((e) => {
  process.stderr.write(`vibe-format error: ${e.message}\n`);
  process.exit(1);
});
