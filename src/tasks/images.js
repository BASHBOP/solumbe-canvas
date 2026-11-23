export const TASK_IMAGE_LIMIT = 4;
export const TASK_IMAGE_BYTES = 2 * 1024 * 1024;
export const TASK_IMAGE_BODY_LIMIT = 64000 + TASK_IMAGE_LIMIT * Math.ceil(TASK_IMAGE_BYTES / 3) * 4;

export const imageExtensions = Object.freeze({ "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" });

/** @param {unknown} input */
export function validateTaskImages(input) {
  if (input === undefined) return [];
  const invalid = (/** @type {string} */ message) => Object.assign(new Error(message), { status: 400 });
  if (!Array.isArray(input) || input.length > TASK_IMAGE_LIMIT) throw invalid("Attach up to four images per task.");
  return input.map((image) => {
    const type = image?.type;
    if (!Object.hasOwn(imageExtensions, type)) throw invalid("Attach a PNG, JPEG, or WebP image.");
    const data = image.data;
    if (typeof data !== "string" || data.length > Math.ceil(TASK_IMAGE_BYTES / 3) * 4) throw invalid("Each image must be 2 MB or smaller.");
    const bytes = Buffer.from(data, "base64");
    if (!bytes.length || bytes.length > TASK_IMAGE_BYTES || bytes.toString("base64") !== data) throw invalid("Invalid image data or image exceeds 2 MB.");
    const format = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
      ? "image/png"
      : bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]))
        ? "image/jpeg"
        : bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP"
          ? "image/webp"
          : null;
    if (!format || format !== type) throw invalid("Image contents do not match its file type.");
    const name =
      typeof image.name === "string"
        ? image.name
            .split(/[/\\]/)
            .at(-1)
            .replace(/\p{Cc}/gu, "")
            .trim()
            .slice(0, 160)
        : "";
    return { type: format, data, bytes: bytes.length, name: name || `image.${imageExtensions[format]}` };
  });
}
