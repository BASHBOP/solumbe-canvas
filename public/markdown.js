import { el } from "/dom.js";

/**
 * Render the subset of Markdown agents and READMEs actually write (headings,
 * paragraphs, lists, tables, quotes, code, bold, italics, links, images) with
 * DOM calls only. The text came from a model or a file, so none of it is ever
 * parsed as HTML: a `<script>` in the source is shown as the text it is.
 *
 * With no options this is the agent's closing report: small headings, and no
 * link is clickable, because the text is the agent's (a link shows as text with
 * its address). A document preview passes:
 *   - `document: true` for real heading levels and clickable http(s) links;
 *   - `resolveImage(src)` giving the URL to load a relative image from, or null
 *     to show its alt text instead (a remote image is never loaded);
 *   - `onLink(href)` to open a relative link inside the canvas.
 * @param {string} source
 * @param {{ document?: boolean, resolveImage?: (src: string) => string|null, onLink?: (href: string) => void, resolveLink?: (href: string) => string|null }} [options]
 */
export function renderMarkdown(source, options = {}) {
  const root = document.createDocumentFragment();
  const lines = String(source ?? "").split("\n");
  let paragraph = [];
  let list = null;

  const flushParagraph = () => {
    if (paragraph.length) {
      const p = el("p");
      inlineMarkdown(p, paragraph.join(" "), options);
      root.append(p);
    }
    paragraph = [];
  };
  const closeList = () => {
    list = null;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();

    if (trimmed.startsWith("```")) {
      flushParagraph();
      closeList();
      const code = [];
      for (i += 1; i < lines.length && !lines[i].trim().startsWith("```"); i += 1) code.push(lines[i]);
      const pre = el("pre");
      pre.append(el("code", null, code.join("\n")));
      root.append(pre);
      continue;
    }
    if (!trimmed) {
      flushParagraph();
      closeList();
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(trimmed);
    if (heading) {
      flushParagraph();
      closeList();
      const h = el(options.document ? `h${heading[1].length}` : heading[1].length <= 2 ? "h4" : "h5");
      inlineMarkdown(h, heading[2].replace(/\s+#+$/, ""), options);
      root.append(h);
      continue;
    }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      flushParagraph();
      closeList();
      root.append(el("hr"));
      continue;
    }
    const separator = lines[i + 1]?.trim();
    const splitCells = (row) =>
      row
        .trim()
        .replace(/^\|/, "")
        .replace(/(?<!\\)\|$/, "")
        .split(/(?<!\\)\|/)
        .map((cell) => cell.trim().replace(/\\\|/g, "|"));
    if (trimmed.includes("|") && separator?.includes("|") && splitCells(separator).every((cell) => /^:?-{3,}:?$/.test(cell))) {
      flushParagraph();
      closeList();
      const table = el("table");
      const head = el("thead");
      const body = el("tbody");
      const headingRow = el("tr");
      for (const cell of splitCells(trimmed)) {
        const th = el("th");
        th.scope = "col";
        inlineMarkdown(th, cell, options);
        headingRow.append(th);
      }
      head.append(headingRow);
      i += 2;
      for (; i < lines.length && lines[i].trim().includes("|"); i += 1) {
        const row = el("tr");
        for (const cell of splitCells(lines[i])) {
          const td = el("td");
          inlineMarkdown(td, cell, options);
          row.append(td);
        }
        body.append(row);
      }
      i -= 1;
      table.append(head, body);
      const wrap = el("div", "md-table");
      wrap.append(table);
      root.append(wrap);
      continue;
    }
    const item = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (item) {
      flushParagraph();
      const ordered = /\d/.test(item[2]);
      if (!list || list.ordered !== ordered) {
        list = { ordered, node: el(ordered ? "ol" : "ul") };
        root.append(list.node);
      }
      const li = el("li");
      inlineMarkdown(li, item[3], options);
      list.node.append(li);
      continue;
    }
    if (trimmed.startsWith(">")) {
      flushParagraph();
      closeList();
      const quote = el("blockquote");
      inlineMarkdown(quote, trimmed.replace(/^>\s?/, ""), options);
      root.append(quote);
      continue;
    }
    if (list && /^\s{2,}/.test(line)) {
      // a wrapped list item continues the last bullet
      const last = list.node.lastElementChild;
      last.append(document.createTextNode(" "));
      inlineMarkdown(last, trimmed, options);
      continue;
    }
    closeList();
    paragraph.push(trimmed);
  }
  flushParagraph();
  return root;
}

/**
 * Inline Markdown: `code`, **bold**, *italic* / _italic_, [text](href) links and ![alt](src) images.
 * Everything else stays text.
 * @param {Node} parent
 * @param {string} text
 * @param {{ resolveImage?: (src: string) => string|null, onLink?: (href: string) => void, resolveLink?: (href: string) => string|null }} [options]
 */
export function inlineMarkdown(parent, text, options = {}) {
  const pattern =
    /`([^`]+)`|\*\*([^*]+)\*\*|__([^_]+)__|!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)|\[([^\]]+)\]\((<[^<>\n]+>|(?:[^()\s]|\([^()\s]*\))+)\)|\*([^*\s][^*]*)\*|\b_([^_]+)_\b|<(https?:\/\/[^<>\s]+)>|(https?:\/\/[^<>\s]+)/g;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index > last) parent.append(document.createTextNode(text.slice(last, match.index)));
    const [whole, code, bold, bold2, alt, src, linkText, href, em, em2, angleUrl, bareUrl] = match;
    if (code !== undefined) parent.append(el("code", null, code));
    else if (bold !== undefined || bold2 !== undefined) {
      const strong = el("strong");
      inlineMarkdown(strong, bold ?? bold2, options);
      parent.append(strong);
    } else if (src !== undefined) {
      const url = /^[a-z][a-z0-9+.-]*:|^\/\//i.test(src) ? null : (options.resolveImage?.(src) ?? null);
      if (url) {
        const img = el("img");
        img.src = url;
        img.alt = alt;
        img.loading = "lazy";
        parent.append(img);
      } else parent.append(el("span", "md-image-skipped", alt ? `[image: ${alt}]` : "[image]"));
    } else if (linkText !== undefined) {
      const target = href.startsWith("<") ? href.slice(1, -1) : href;
      if (/^https?:\/\//i.test(target) && !options.document) {
        // Agent text is untrusted: a link is shown as plain text, never made clickable (principle 5).
        parent.append(document.createTextNode(linkText === target ? target : `${linkText} (${target})`));
      } else if (/^https?:\/\//i.test(target)) {
        const a = el("a", null, linkText);
        a.href = target;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        parent.append(a);
      } else if (options.onLink && !/^[a-z][a-z0-9+.-]*:|^\/\/|^#/i.test(target)) {
        const resolved = options.resolveLink ? options.resolveLink(target) : target;
        const link = el(resolved ? "button" : "span", resolved ? "md-link" : null, linkText);
        link.title = target;
        if (resolved) {
          link.type = "button";
          link.addEventListener("click", () => options.onLink?.(resolved));
        }
        parent.append(link);
      } else parent.append(document.createTextNode(whole));
    } else if (angleUrl || bareUrl) {
      const url = angleUrl ?? bareUrl.replace(/[.,;:!?)}\]]+$/, "");
      if (!options.document) {
        parent.append(document.createTextNode(whole));
        last = match.index + match[0].length;
        continue;
      }
      const a = el("a", null, url);
      a.href = url;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      parent.append(a);
      if (bareUrl) parent.append(document.createTextNode(bareUrl.slice(url.length)));
    } else parent.append(el("em", null, em ?? em2));
    last = match.index + match[0].length;
  }
  if (last < text.length) parent.append(document.createTextNode(text.slice(last)));
}
