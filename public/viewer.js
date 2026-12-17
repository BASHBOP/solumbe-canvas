import { colourCode } from "/code-colour.js";
// What a tab in the main area shows: a file, a diff, or an image. A Markdown
// file can be read rendered or as source; an image is shown, not described;
// a changed image is shown before and after.

import { api, el } from "/dom.js";
import { renderDiff } from "/diff.js";
import { SECRET_FILE_NOTE, isSecretFile, shown } from "/mask-view.js";
import { renderMarkdown } from "/markdown.js";

const IMAGE = /\.(png|jpe?g|gif|webp)$/i;
const MARKDOWN = /\.(md|markdown)$/i;
export const isImage = (/** @type {string} */ file) => IMAGE.test(file);
export const isMarkdown = (/** @type {string} */ file) => MARKDOWN.test(file);

/** @param {string} root @param {string} file @param {"head"} [rev] */
export function fileUrl(root, file, rev) {
  const query = new URLSearchParams({ root, path: file });
  if (rev) query.set("rev", rev);
  return `/workspace/file?${query}`;
}

/**
 * A path named inside a document, resolved against that document's directory.
 * Null when it would leave the root.
 * @param {string} from the document's own path
 * @param {string} target
 */
export function resolveRelative(from, target) {
  const clean = target.split("#")[0].split("?")[0];
  if (!clean) return null;
  const parts = clean.startsWith("/") ? [] : from.split("/").slice(0, -1);
  for (const part of clean.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else parts.push(part);
  }
  return parts.join("/") || null;
}

const kb = (/** @type {number} */ bytes) =>
  bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

/** Object URLs made for the pane on screen, released when it is drawn again. */
let objectUrls = [];
let drawing = 0;

/** @param {string} text */
function sourceView(text, path) {
  const lines = text.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  // One row per line, so a long line wraps beside its own number. Colouring
  // a line alone matches colouring the whole text: no token spans a line.
  const box = el("div", "code");
  for (const [index, line] of lines.entries()) {
    const number = el("span", "code-gutter", String(index + 1));
    number.setAttribute("aria-hidden", "true");
    const row = el("div", "code-line");
    row.append(number, colourCode(el("span", "code-text"), line, path));
    box.append(row);
  }
  return box;
}

/**
 * An image fetched from this server. Fetching it (rather than pointing an
 * <img> at the URL) is what lets a missing file say why it is missing.
 * @param {string} url
 * @param {string} alt
 * @param {string} [missing] what to say when the server has no such file
 */
function imageView(url, alt, missing) {
  const figure = el("figure", "image-view");
  const note = el("figcaption", "image-note", "loading…");
  figure.append(note);
  const token = drawing;
  fetch(url)
    .then(async (response) => {
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(response.status === 404 && missing ? missing : (body.error ?? `could not load (${response.status})`));
      }
      return response.blob();
    })
    .then((blob) => {
      if (token !== drawing) return;
      const src = URL.createObjectURL(blob);
      objectUrls.push(src);
      const img = el("img");
      img.alt = alt;
      img.src = src;
      const frame = el("button", "image-frame");
      frame.type = "button";
      frame.title = "Click to switch between fitted and actual size";
      frame.addEventListener("click", () => frame.classList.toggle("actual"));
      frame.append(img);
      img.addEventListener("load", () => {
        note.textContent = `${img.naturalWidth} × ${img.naturalHeight} px · ${kb(blob.size)}`;
      });
      img.addEventListener("error", () => {
        note.textContent = "This file could not be shown as an image.";
        frame.remove();
      });
      figure.prepend(frame);
    })
    .catch((error) => {
      if (token === drawing) note.textContent = String(error.message ?? error);
    });
  return figure;
}

/**
 * @param {{ label: string, value: string }[]} modes
 * @param {string} current
 * @param {(value: string) => void} pick
 */
function modeSwitch(modes, current, pick) {
  const box = el("div", "seg");
  box.setAttribute("role", "group");
  for (const mode of modes) {
    const button = el("button", null, mode.label);
    button.type = "button";
    button.setAttribute("aria-pressed", String(mode.value === current));
    button.addEventListener("click", () => pick(mode.value));
    box.append(button);
  }
  return box;
}

/**
 * @param {any} doc
 * @param {HTMLElement} pane
 * @param {{ open: (doc: { kind: string, root: string, path: string, status?: string|null }) => void, rootLabel: (root: string) => string }} ctx
 */
export function renderDoc(doc, pane, ctx) {
  drawing += 1;
  const token = drawing;
  for (const url of objectUrls) URL.revokeObjectURL(url);
  objectUrls = [];
  const redraw = () => renderDoc(doc, pane, ctx);

  const head = el("div", "doc-head");
  const title = el("div", "doc-title");
  const tools = el("div", "doc-tools");
  head.append(title, tools);
  const body = el("div", "doc-body");
  pane.replaceChildren(head, body);
  const say = (/** @type {string} */ message, /** @type {string} */ cls = "doc-note") => body.replaceChildren(el("div", cls, message));

  if (doc.kind === "image") {
    title.append(el("span", "doc-path", doc.path), el("span", "doc-meta", "screenshot from the agent"));
    body.append(imageView(doc.src, `Screenshot ${doc.path}`));
    return;
  }

  title.append(el("span", "doc-path", doc.path), el("span", "doc-meta", ctx.rootLabel(doc.root)));
  const markdownOptions = {
    document: true,
    resolveImage: (/** @type {string} */ src) => {
      const target = resolveRelative(doc.path, src);
      return target && isImage(target) ? fileUrl(doc.root, target) : null;
    },
    onLink: (/** @type {string} */ href) => {
      const target = resolveRelative(doc.path, href);
      if (target) ctx.open({ kind: "file", root: doc.root, path: target });
    },
  };
  const markdownView = (/** @type {string} */ text) => {
    const article = el("article", "md md-doc");
    article.append(renderMarkdown(text, markdownOptions));
    return article;
  };
  const fail = (/** @type {any} */ error) => {
    if (token === drawing) say(String(error.message ?? error), "doc-note failed");
  };

  if (doc.kind === "file") {
    if (isImage(doc.path)) {
      body.append(imageView(fileUrl(doc.root, doc.path), doc.path));
      return;
    }
    const markdown = isMarkdown(doc.path);
    doc.mode ??= markdown ? "preview" : "source";
    if (markdown) {
      tools.append(
        modeSwitch(
          [
            { label: "Preview", value: "preview" },
            { label: "Source", value: "source" },
          ],
          doc.mode,
          (mode) => {
            doc.mode = mode;
            redraw();
          },
        ),
      );
    }
    say("loading…");
    api("/workspace/file", { root: doc.root, path: doc.path })
      .then((file) => {
        if (token !== drawing) return;
        title.append(el("span", "doc-meta", kb(file.size)));
        body.replaceChildren();
        if (file.secret || isSecretFile(doc.path)) return say(SECRET_FILE_NOTE);
        const content = shown(file.content);
        if (file.truncated) body.append(el("div", "doc-note", `Showing the first ${kb(file.content.length)} of ${kb(file.size)}.`));
        body.append(doc.mode === "preview" ? markdownView(content) : sourceView(content, doc.path));
        return undefined;
      })
      .catch(fail);
    return;
  }

  // A diff.
  const openFile = el("button", "ghost-btn", "Open file");
  openFile.type = "button";
  openFile.addEventListener("click", () => ctx.open({ kind: "file", root: doc.root, path: doc.path }));
  const image = isImage(doc.path);
  const markdown = isMarkdown(doc.path);
  doc.mode ??= "diff";
  if (markdown) {
    tools.append(
      modeSwitch(
        [
          { label: "Diff", value: "diff" },
          { label: "Preview", value: "preview" },
        ],
        doc.mode,
        (mode) => {
          doc.mode = mode;
          redraw();
        },
      ),
    );
  }
  if (doc.status !== "D" && !image) tools.append(openFile);

  if (image) {
    const pair = el("div", "image-pair");
    const side = (/** @type {string} */ label, /** @type {HTMLElement} */ view) => {
      const column = el("section", "image-side");
      column.append(el("h3", null, label), view);
      return column;
    };
    pair.append(
      side("Before · HEAD", imageView(fileUrl(doc.root, doc.path, "head"), `${doc.path} at HEAD`, "New file: there is no committed version.")),
      side("After · working tree", imageView(fileUrl(doc.root, doc.path), `${doc.path} now`, "Deleted: the file is no longer in the working tree.")),
    );
    body.append(pair);
    return;
  }

  say("loading…");
  if (markdown && doc.mode === "preview") {
    // A deleted file has nothing in the working tree to preview, so its committed version is shown and labelled.
    api("/workspace/file", { root: doc.root, path: doc.path, rev: doc.status === "D" ? "head" : null })
      .then((file) => {
        if (token !== drawing) return;
        body.replaceChildren();
        if (file.secret || isSecretFile(doc.path)) return say(SECRET_FILE_NOTE);
        if (doc.status === "D") body.append(el("div", "doc-note", "Deleted. This is the version in HEAD."));
        body.append(markdownView(shown(file.content)));
        return undefined;
      })
      .catch(fail);
    return;
  }
  api("/workspace/diff", { root: doc.root, path: doc.path })
    .then((answer) => {
      if (token !== drawing) return;
      body.replaceChildren();
      if (answer.secret || isSecretFile(doc.path)) return say(SECRET_FILE_NOTE);
      if (answer.binary) return say("A binary file: there is no text diff to show.");
      if (!answer.diff) return say("No changes against HEAD.");
      if (answer.truncated) body.append(el("div", "doc-note", "A long diff: only its first megabyte is shown."));
      body.append(renderDiff(answer.diff, doc.path));
      return undefined;
    })
    .catch(fail);
}
