// Runs in a time- and heap-limited child. Only inspect in-memory package parts.
import fs from "node:fs";
import path from "node:path";
import { crc32 } from "node:zlib";
import { fromBufferPromise } from "yauzl";
import { SaxesParser } from "saxes";

/** @typedef {{tag:string,attrs:Record<string,string>, children:Xml[], text:string}} Xml */
/** @param {Buffer|undefined} bytes @param {string} root */
function xml(bytes, root) {
  if (!bytes) throw Error("Missing " + root);
  const parser = new SaxesParser();
  /** @type {Xml[]} */ const stack = [];
  /** @type {Xml} */ const document = { tag: "", attrs: {}, children: [], text: "" };
  stack.push(document);
  let count = 0;
  parser.on("doctype", () => {
    throw Error("Unsupported XML declaration");
  });
  parser.on("opentag", (tag) => {
    if (++count > 150000 || stack.length > 128) throw Error("XML exceeds safe reading limits");
    const node = { tag: tag.name.split(":").pop() ?? "", attrs: tag.attributes, children: [], text: "" };
    stack.at(-1)?.children.push(node);
    stack.push(node);
  });
  parser.on("closetag", () => {
    stack.pop();
  });
  parser.on("text", (text) => {
    stack[stack.length - 1].text += text;
  });
  parser.write(new TextDecoder("utf-8", { fatal: true }).decode(bytes)).close();
  if (document.children[0]?.tag !== root) throw Error("Invalid " + root);
  return document.children[0];
}
/** @param {Xml} node @param {string} tag @returns {Xml[]} */
function inside(node, tag) {
  return node.children.flatMap((child) => (child.tag === tag ? [child] : inside(child, tag)));
}
/** @param {Xml} node */
function runs(node) {
  return inside(node, "t")
    .map((t) => t.text)
    .join("");
}
/** @param {Buffer} bytes @param {string} kind */
async function office(bytes, kind) {
  const zip = await fromBufferPromise(bytes, { lazyEntries: true });
  const parts = new Map();
  let total = 0;
  try {
    if (zip.entryCount > 2048) throw Error("Too many package entries");
    for await (const e of zip.eachEntry()) {
      if (/vbaProject\.bin$/i.test(e.fileName)) throw Error("Macro-enabled documents are unsupported");
      if (
        !/^(\[Content_Types\]\.xml|word\/document\.xml|xl\/(?:workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/[^/]+\.xml))$/.test(
          e.fileName,
        )
      )
        continue;
      total += e.uncompressedSize;
      if (total > 12 * 1024 * 1024 || parts.has(e.fileName)) throw Error("Invalid or oversized Office package");
      const chunks = [];
      for await (const chunk of await zip.openReadStreamPromise(e)) chunks.push(chunk);
      const data = Buffer.concat(chunks);
      if (crc32(data) !== e.crc32) throw Error("Damaged Office package");
      parts.set(e.fileName, data);
    }
  } finally {
    zip.close();
  }
  const main = kind === "docx" ? "word/document.xml" : "xl/workbook.xml";
  const expected = kind === "docx" ? "wordprocessingml.document" : "spreadsheetml.sheet";
  if (
    !inside(xml(parts.get("[Content_Types].xml"), "Types"), "Override").some(
      (n) => n.attrs.PartName === "/" + main && n.attrs.ContentType === "application/vnd.openxmlformats-officedocument." + expected + ".main+xml",
    )
  )
    throw Error("Office contents do not match file type");
  if (kind === "docx")
    return [
      {
        label: "Document",
        text: inside(xml(parts.get(main), "document"), "p")
          .map(runs)
          .join("\n"),
      },
    ];
  const relations = inside(xml(parts.get("xl/_rels/workbook.xml.rels"), "Relationships"), "Relationship");
  const strings = parts.has("xl/sharedStrings.xml") ? inside(xml(parts.get("xl/sharedStrings.xml"), "sst"), "si").map(runs) : [];
  return inside(xml(parts.get(main), "workbook"), "sheet").map((sheet) => {
    const rel = relations.find((r) => r.attrs.Id === sheet.attrs["r:id"]);
    if (!rel || rel.attrs.TargetMode === "External" || !rel.attrs.Type.endsWith("/worksheet")) throw Error("Unsupported sheet relationship");
    const target = path.posix.resolve("/xl", rel.attrs.Target).slice(1);
    const rows = inside(xml(parts.get(target), "worksheet"), "row").map((row) =>
      inside(row, "c")
        .map((cell) => {
          const v = inside(cell, "v")[0]?.text ?? "";
          const value = inside(cell, "f").length
            ? "[formula omitted]"
            : cell.attrs.t === "s"
              ? strings[Number(v)]
              : cell.attrs.t === "inlineStr"
                ? runs(cell)
                : v;
          return cell.attrs.r + "=" + value;
        })
        .join("\t"),
    );
    return { label: "Sheet: " + sheet.attrs.name, text: rows.join("\n") };
  });
}
/** @param {Buffer} bytes */
async function pdf(bytes) {
  if (!bytes.subarray(0, 5).equals(Buffer.from("%PDF-")) || !bytes.subarray(-2048).includes("%%EOF")) throw Error("Incomplete PDF");
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const doc = await getDocument({
    data: new Uint8Array(bytes),
    stopAtErrors: true,
    useSystemFonts: false,
    disableFontFace: true,
    useWorkerFetch: false,
    useWasm: false,
    verbosity: 0,
  }).promise;
  if (doc.numPages > 500) throw Error("Too many PDF pages");
  const pageLabels = await doc.getPageLabels();
  const pages = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    pages.push({
      label: "Page " + i + (pageLabels?.[i - 1] && pageLabels[i - 1] !== String(i) ? " (" + pageLabels[i - 1] + ")" : ""),
      text: content.items
        .map((item) => ("str" in item ? item.str + (item.hasEOL ? "\n" : " ") : ""))
        .join("")
        .trim(),
    });
    page.cleanup();
  }
  return pages;
}
try {
  const bytes = fs.readFileSync(0);
  const kind = process.argv[2];
  const sections = kind === "pdf" ? await pdf(bytes) : await office(bytes, kind);
  const readable = sections.some((s) => s.text.trim());
  const text = readable ? sections.map((s) => s.label + "\n" + (s.text.trim() || "[no readable text]")).join("\n\n") : "";
  process.stdout.write(
    JSON.stringify({
      text: text.slice(0, 24000),
      note: !readable ? "No extractable text" + (kind === "pdf" ? " (possibly scanned)" : "") : text.length > 24000 ? "First 24,000 characters" : "Local text",
    }),
  );
} catch (error) {
  process.stderr.write(String(/** @type {Error} */ (error).message));
  process.exitCode = 1;
}
