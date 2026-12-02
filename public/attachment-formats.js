// Shared by the composer, local store and launch adapters.
export const fileLimit = 4;
export const byteLimit = 2 * 1024 * 1024;
const office = "application/vnd.openxmlformats-officedocument.";
export const formats = [
  { extensions: ["png"], type: "image/png", reader: "image", native: ["codex", "claude"] },
  { extensions: ["jpg", "jpeg"], type: "image/jpeg", reader: "image", native: ["codex", "claude"] },
  { extensions: ["webp"], type: "image/webp", reader: "image", native: ["codex", "claude"] },
  { extensions: ["pdf"], type: "application/pdf", reader: "pdf" },
  { extensions: ["docx"], type: office + "wordprocessingml.document", reader: "docx" },
  { extensions: ["xlsx"], type: office + "spreadsheetml.sheet", reader: "xlsx" },
  { extensions: ["json"], type: "application/json", reader: "json" },
  { extensions: ["csv"], type: "text/csv", reader: "text" },
  { extensions: ["md", "markdown"], type: "text/markdown", reader: "text" },
  {
    extensions:
      "txt log js jsx cjs mjs ts tsx py rb rs go c h cpp hpp cs java kt swift bash sh zsh sql css scss html xml yaml yml toml ini diff patch vue svelte php dart lua r scala ex exs".split(
        " ",
      ),
    type: "text/plain",
    reader: "text",
  },
];
/** @param {string} name */
export function fileFormat(name) {
  const ext = /\.([^.]+)$/.exec(name)?.[1].toLowerCase() ?? "";
  return formats.find((format) => format.extensions.includes(ext));
}
/** @param {{type:string, readable?:number|boolean, note?:string}} file @param {string} agent */
export function handoffMode(file, agent) {
  const format = formats.find((format) => format.type === file.type);
  if (format?.native?.includes(agent)) return "original";
  return file.readable && format?.reader !== "image" ? "text" : "unavailable";
}
