#!/usr/bin/env node
// The denylist guard (design §12): a tracked file here must not name one machine's own paths,
// hostnames or mailboxes. The repository is public from its first commit, so a leak can't be taken
// back afterwards, and this backs up an obvious rule for the case that actually happens: a
// `git add -A` that sweeps in a scratch file, a copied config, or a transcript.
//
// `git ls-files` decides what to read, so an untracked scratch file is none of its business.
// Matches are reported by file, line and rule, and never by content: the log of a public repo is
// public too.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/** Words a tracked file may use where a real path segment would go. */
const PLACEHOLDERS = new Set(["user", "runner", "example", "name", "somebody"]);

/** Consumer mailboxes. A GitHub noreply address is not one, and is how a commit is signed here. */
const MAILBOXES =
  "gmail|googlemail|outlook|hotmail|live|icloud|me|proton|protonmail|yahoo|gmx|fastmail|tuta|hey";

/** A text file this big belongs in a store, not in a repository, and is not read line by line. */
const MAX_BYTES = 4 * 1024 * 1024;

/** Enough bytes to tell text from an image, without reading a whole asset to find out. */
const SNIFF = 8000;

/**
 * What a tracked file may not contain. `allow` names the matches that are fine after all: examples
 * use placeholder users, and this list is written in this very file.
 *
 * Both separators are matched, since a copied command or a transcript can come from either system.
 */
const RULES = [
  {
    rule: "home directory",
    // /home/<who>/ or /Users/<who>/, with either slash: one person's directory, rather than a
    // documented example.
    pattern: /[\\/](?:home|Users)[\\/]([A-Za-z0-9._-]+)/g,
    allow: (match) => PLACEHOLDERS.has(match[1].toLowerCase()),
  },
  {
    rule: "personal checkout directory",
    pattern: /\brepos[\\/]mine\b/gi,
  },
  {
    rule: "personal handle",
    // Not the repository owner: `hc-nolan` is public and is not this.
    pattern: /\bhnolan\b/gi,
  },
  {
    rule: "private mailbox",
    pattern: new RegExp(`[A-Za-z0-9._%+-]+@(?:${MAILBOXES})\\.[A-Za-z]{2,}`, "gi"),
  },
];

/**
 * Files that hold the patterns above by necessity. They are not scanned; a change to one is a
 * change to the guard, and review is what checks it.
 */
const EXEMPT = new Set(["scripts/denylist.mjs", "scripts/denylist.test.mjs"]);

/**
 * Every place a line breaks a rule, as `{ file, line, rule }`. One report per rule per line: the
 * point is that the file needs a look, not how many times it says the same thing.
 */
export function scanText(file, text) {
  const found = [];
  text.split("\n").forEach((line, index) => {
    for (const { rule, pattern, allow } of RULES) {
      for (const match of line.matchAll(pattern)) {
        if (allow?.(match)) continue;
        found.push({ file, line: index + 1, rule });
        break;
      }
    }
  });
  return found;
}

/** The tracked files, relative to `cwd`. */
export function trackedFiles(cwd = process.cwd()) {
  const out = execFileSync("git", ["ls-files", "-z"], { cwd, encoding: "utf8" });
  return out.split("\0").filter((file) => file !== "");
}

/**
 * Every place a tracked file in `cwd` breaks a rule, plus the text files too large to have been
 * read. A binary file is skipped in silence — an icon holds no prose — but an unreadably large text
 * file is reported, since a swept-in log is exactly what this guard is for.
 */
export function scanRepo(cwd = process.cwd()) {
  const found = [];
  const tooLarge = [];
  for (const file of trackedFiles(cwd)) {
    if (EXEMPT.has(file)) continue;
    let bytes;
    try {
      bytes = readFileSync(join(cwd, file));
    } catch {
      continue; // A tracked file the working tree no longer has: the checkout decides, not this.
    }
    if (bytes.subarray(0, SNIFF).includes(0)) continue;
    if (bytes.byteLength > MAX_BYTES) {
      tooLarge.push(file);
      continue;
    }
    found.push(...scanText(file, bytes.toString("utf8")));
  }
  return { found, tooLarge };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const { found, tooLarge } = scanRepo();
  for (const file of tooLarge) {
    console.error(`✖ ${file} is a text file over ${MAX_BYTES} bytes, so it was not scanned.`);
  }
  if (found.length > 0) {
    console.error("✖ personal references in tracked files:");
    for (const { file, line, rule } of found) console.error(`  ${file}:${line}  ${rule}`);
    console.error("\nRemove them (or, if a rule is wrong, change scripts/denylist.mjs).");
  }
  if (found.length > 0 || tooLarge.length > 0) {
    process.exit(1);
  }
  console.log(`✓ no personal references in ${trackedFiles().length} tracked files.`);
}
