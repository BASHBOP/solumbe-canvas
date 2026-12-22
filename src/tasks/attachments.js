import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { imageSize } from "image-size";
import { byteLimit, fileLimit, formats, fileFormat, decodeReferenceText } from "../../public/attachment-formats.js";
export const ATTACHMENT_BODY_LIMIT = 64000 + fileLimit * Math.ceil(byteLimit / 3) * 4;
export const imageExtensions = Object.fromEntries(formats.filter((f) => f.reader === "image").map((f) => [f.type, f.extensions[0]]));
/** @param {unknown} input */
export function validateAttachments(input) {
  if (input === undefined) return [];
  const invalid = (/** @type {string} */ message) => Object.assign(new Error(message), { status: 400 });
  if (!Array.isArray(input) || input.length > fileLimit) throw invalid("Attach up to four files per task.");
  return input.map((file) => {
    const name =
      String(file?.name ?? (imageExtensions[file?.type] ? "image." + imageExtensions[file.type] : ""))
        .split(/[/\\]/)
        .at(-1)
        ?.replace(/[\p{Cc}\p{Cf}]/gu, "")
        .trim() ?? "";
    const format = fileFormat(name);
    if (!format || name.length > 160 || format.type !== file.type) throw invalid("Unsupported file or mismatched type: " + name);
    const data = file.data;
    if (typeof data !== "string" || data.length > Math.ceil(byteLimit / 3) * 4) throw invalid(name + " exceeds the 2 MiB limit.");
    const bytes = Buffer.from(data, "base64");
    if (!bytes.length || bytes.length > byteLimit || bytes.toString("base64") !== data) throw invalid(name + ": empty, invalid, or oversized file.");
    let text = "",
      note = "";
    try {
      if (format.reader === "image") {
        const image = imageSize(bytes);
        if (
          !image.width ||
          !image.height ||
          image.type !== format.extensions[0] ||
          (image.type === "png" && !bytes.subarray(-12).includes("IEND")) ||
          (image.type === "gif" && bytes.at(-1) !== 0x3b) ||
          (image.type === "jpg" && bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) ||
          (image.type === "webp" && bytes.readUInt32LE(4) + 8 !== bytes.length)
        )
          throw Error("Incomplete or mismatched image");
        note = "Local image preview";
      } else if (["docx", "xlsx", "pdf"].includes(format.reader)) {
        const result = spawnSync(
          process.execPath,
          ["--max-old-space-size=192", fileURLToPath(new URL("./extract-document.js", import.meta.url)), format.reader],
          // Reading takes well under a second, but a busy Mac can take over ten to start the reader, and that wait counts too.
          { input: bytes, encoding: "utf8", timeout: 30000, maxBuffer: 256000 },
        );
        if (result.status !== 0) throw Error(result.stderr?.slice(0, 160) || "Local reader exceeded its limits");
        ({ text, note } = JSON.parse(result.stdout));
      } else {
        text = decodeReferenceText(bytes);
        if (format.reader === "json") JSON.parse(text);
        note = text.length > 24000 ? "First 24,000 characters" : "Local text";
        text = text.slice(0, 24000);
      }
    } catch (error) {
      throw invalid(name + ": unreadable or corrupt. " + /** @type {Error} */ (error).message);
    }
    return { name, type: format.type, data, bytes: bytes.length, text, note };
  });
}
