import { api } from "/dom.js";

const form = document.getElementById("feedback-form");
const status = document.getElementById("feedback-status");
const issue = "https://github.com/BASHBOP/solumbe-canvas/issues/new";
let version;
api("/health")
  .then((health) => {
    version = health.version;
  })
  .catch(() => {});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const fields = new window.FormData(form);
  const title = fields.get("title").trim();
  const details = fields.get("details").trim();
  if (!title || !details) {
    status.textContent = "Enter a title and details.";
    return;
  }
  const body = ["**" + fields.get("kind") + "**", details, version ? "Canvas version " + version : ""].filter(Boolean).join("\n\n");
  const report = "# " + title + "\n\n" + body + "\n";
  status.textContent = "";
  if (event.submitter?.value === "copy") {
    try {
      await navigator.clipboard.writeText(report);
      status.textContent = "Feedback copied.";
    } catch {
      status.textContent = "Clipboard unavailable. Use Download Markdown to save your feedback.";
    }
  } else if (event.submitter?.value === "download") {
    const url = URL.createObjectURL(new window.Blob([report], { type: "text/markdown;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "solumbe-canvas-feedback.md";
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    status.textContent = "Feedback downloaded.";
  } else {
    const url = new URL(issue);
    url.searchParams.set("title", title);
    url.searchParams.set("body", body);
    if (url.href.length > 8000) {
      url.searchParams.delete("body");
      status.textContent = "Copy your feedback or download it, then paste the details into your GitHub draft.";
    } else status.textContent = "Review your draft on GitHub before submitting it.";
    window.open(url.href, "_blank", "noopener,noreferrer");
  }
});
