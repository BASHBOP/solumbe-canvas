// The file tree and the changes list in the side panel. Both draw what the
// server's /workspace endpoints returned and nothing else.

import { el } from "/dom.js";

const STATUS_HELP = { M: "modified", A: "added", D: "deleted", R: "renamed", "?": "new, not tracked yet" };
const MAX_MATCHES = 200;

/** @param {string} letter */
function statusMark(letter) {
  const mark = el("span", `st st-${letter === "?" ? "new" : letter}`, letter === "?" ? "U" : letter);
  mark.title = STATUS_HELP[/** @type {keyof typeof STATUS_HELP} */ (letter)] ?? "";
  return mark;
}

const baseName = (/** @type {string} */ file) => file.slice(file.lastIndexOf("/") + 1);
const dirName = (/** @type {string} */ file) => (file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : "");

/**
 * @param {{ treeEl: HTMLElement, filterEl: HTMLInputElement, noteEl: HTMLElement, open: (file: string, status: string|null) => void }} options
 */
export function createExplorer({ treeEl, filterEl, noteEl, open }) {
  /** @type {{ files: string[], status: Record<string, string>, total: number, truncated: boolean }|null} */
  let data = null;
  /** Directories the reader opened. Kept across refreshes and across roots. */
  const expanded = new Set();
  /** @type {string|null} */
  let activePath = null;

  /** @param {string} file @param {number} depth @param {string} label */
  function fileRow(file, depth, label) {
    const letter = data?.status[file] ?? null;
    const row = el("button", "tree-row file");
    row.type = "button";
    row.style.setProperty("--depth", String(depth));
    row.classList.toggle("on", file === activePath);
    row.classList.toggle("deleted", letter === "D");
    row.title = file;
    row.append(el("span", "tree-name", label));
    if (letter) row.append(statusMark(letter));
    row.addEventListener("click", () => open(file, letter));
    return row;
  }

  function draw() {
    treeEl.replaceChildren();
    if (!data) return;
    const query = filterEl.value.trim().toLowerCase();
    if (query) {
      const matches = data.files.filter((file) => file.toLowerCase().includes(query));
      for (const file of matches.slice(0, MAX_MATCHES)) {
        const row = fileRow(file, 0, baseName(file));
        const where = dirName(file);
        if (where) row.querySelector(".tree-name")?.append(el("span", "tree-dir", where));
        treeEl.append(row);
      }
      noteEl.textContent =
        matches.length > MAX_MATCHES ? `first ${MAX_MATCHES} of ${matches.length} matches` : `${matches.length} match${matches.length === 1 ? "" : "es"}`;
      return;
    }

    // Directories that hold a change get a dot, so a change is findable without opening everything.
    const touched = new Set();
    for (const file of Object.keys(data.status)) {
      for (let dir = dirName(file); dir; dir = dirName(dir)) touched.add(dir);
    }
    // One pass builds each directory's children; only open directories are drawn.
    /** @type {Map<string, { dirs: Set<string>, files: string[] }>} */
    const children = new Map([["", { dirs: new Set(), files: [] }]]);
    const node = (/** @type {string} */ dir) => {
      let found = children.get(dir);
      if (!found) {
        found = { dirs: new Set(), files: [] };
        children.set(dir, found);
        node(dirName(dir)).dirs.add(dir);
      }
      return found;
    };
    for (const file of data.files) node(dirName(file)).files.push(file);

    const drawDir = (/** @type {string} */ dir, /** @type {number} */ depth) => {
      const here = /** @type {{ dirs: Set<string>, files: string[] }} */ (children.get(dir));
      for (const sub of [...here.dirs].sort()) {
        const isOpen = expanded.has(sub);
        const row = el("button", "tree-row dir");
        row.type = "button";
        row.style.setProperty("--depth", String(depth));
        row.setAttribute("aria-expanded", String(isOpen));
        row.title = sub;
        row.append(el("span", "tree-caret", isOpen ? "▾" : "▸"), el("span", "tree-name", baseName(sub)));
        if (touched.has(sub)) {
          const dot = el("span", "st st-dot", "●");
          dot.title = "contains changes";
          row.append(dot);
        }
        row.addEventListener("click", () => {
          if (expanded.has(sub)) expanded.delete(sub);
          else expanded.add(sub);
          draw();
        });
        treeEl.append(row);
        if (isOpen) drawDir(sub, depth + 1);
      }
      for (const file of here.files) treeEl.append(fileRow(file, depth, baseName(file)));
    };
    drawDir("", 0);
    noteEl.textContent = data.truncated ? `showing ${data.files.length} of ${data.total} files` : `${data.total} file${data.total === 1 ? "" : "s"}`;
  }

  filterEl.addEventListener("input", draw);
  // Arrow keys walk the rows, the way a tree is expected to behave.
  treeEl.addEventListener("keydown", (keyEvent) => {
    if (keyEvent.key !== "ArrowDown" && keyEvent.key !== "ArrowUp") return;
    const rows = /** @type {HTMLElement[]} */ ([...treeEl.querySelectorAll(".tree-row")]);
    const at = rows.indexOf(/** @type {HTMLElement} */ (document.activeElement));
    const next = rows[at + (keyEvent.key === "ArrowDown" ? 1 : -1)];
    if (next) {
      keyEvent.preventDefault();
      next.focus();
    }
  });

  return {
    /** @param {{ files: string[], status: Record<string, string>, total: number, truncated: boolean }} next */
    show(next) {
      data = next;
      const focused = /** @type {HTMLElement|null} */ (treeEl.contains(document.activeElement) ? document.activeElement : null)?.title;
      const scroll = treeEl.scrollTop;
      draw();
      treeEl.scrollTop = scroll;
      if (focused)
        /** @type {HTMLElement|undefined} */ (
          [...treeEl.querySelectorAll(".tree-row")].find((row) => /** @type {HTMLElement} */ (row).title === focused)
        )?.focus();
    },
    /** @param {string} message */
    fail(message) {
      data = null;
      treeEl.replaceChildren(el("div", "side-empty", message));
      noteEl.textContent = "";
    },
    /** @param {string|null} file the file on screen in the main area */
    setActive(file) {
      activePath = file;
      for (const row of treeEl.querySelectorAll(".tree-row.file")) row.classList.toggle("on", /** @type {HTMLElement} */ (row).title === file);
    },
  };
}

/**
 * @param {{ listEl: HTMLElement, noteEl: HTMLElement, open: (file: string, status: string) => void }} options
 */
export function createChanges({ listEl, noteEl, open }) {
  /** @type {string|null} */
  let activePath = null;
  return {
    /** @param {{ files: { path: string, status: string, added: number|null, deleted: number|null, image: boolean }[], base: string }} data */
    show(data) {
      const scroll = listEl.scrollTop;
      listEl.replaceChildren();
      if (!data.files.length) {
        listEl.append(el("div", "side-empty", "No changes. The working tree matches HEAD."));
        noteEl.textContent = "";
        return;
      }
      let added = 0;
      let deleted = 0;
      for (const file of data.files) {
        added += file.added ?? 0;
        deleted += file.deleted ?? 0;
        const row = el("button", "change-row");
        row.type = "button";
        row.title = file.path;
        row.classList.toggle("on", file.path === activePath);
        const name = el("span", "tree-name", baseName(file.path));
        const where = dirName(file.path);
        if (where) name.append(el("span", "tree-dir", where));
        const counts = el("span", "change-counts");
        // A count git did not give (an image, a binary) is a dash, never a zero.
        if (file.added === null && file.deleted === null) {
          const none = el("span", "unmeasured", "—");
          none.title = file.image ? "An image: there are no lines to count" : "Not counted: a binary file, or too large to read";
          counts.append(none);
        } else counts.append(el("span", "plus", `+${file.added ?? 0}`), el("span", "minus", `−${file.deleted ?? 0}`));
        row.append(statusMark(file.status), name, counts);
        row.addEventListener("click", () => open(file.path, file.status));
        listEl.append(row);
      }
      listEl.scrollTop = scroll;
      noteEl.textContent = `${data.files.length} file${data.files.length === 1 ? "" : "s"} · +${added} −${deleted} against ${data.base}`;
    },
    /** @param {string} message */
    fail(message) {
      listEl.replaceChildren(el("div", "side-empty", message));
      noteEl.textContent = "";
    },
    /** @param {string|null} file */
    setActive(file) {
      activePath = file;
      for (const row of listEl.querySelectorAll(".change-row")) row.classList.toggle("on", /** @type {HTMLElement} */ (row).title === file);
    },
  };
}
