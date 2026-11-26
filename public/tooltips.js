const tooltip = document.createElement("div");
tooltip.id = "workspace-tooltip";
tooltip.className = "workspace-tooltip";
tooltip.setAttribute("role", "tooltip");
tooltip.hidden = true;
document.body.append(tooltip);

let anchor;
let timer;
let hideTimer;

function hide() {
  window.clearTimeout(timer);
  window.clearTimeout(hideTimer);
  if (anchor) {
    const ids = (anchor.getAttribute("aria-describedby") ?? "").split(/\s+/).filter((id) => id && id !== tooltip.id);
    if (ids.length) anchor.setAttribute("aria-describedby", ids.join(" "));
    else anchor.removeAttribute("aria-describedby");
  }
  anchor = null;
  tooltip.hidden = true;
}

function show(node, delay) {
  if (anchor === node) {
    window.clearTimeout(hideTimer);
    return;
  }
  hide();
  anchor = node;
  timer = window.setTimeout(() => {
    if (!node.isConnected) return hide();
    tooltip.textContent = node.dataset.tip;
    const ids = [node.getAttribute("aria-describedby"), tooltip.id].filter(Boolean);
    node.setAttribute("aria-describedby", ids.join(" "));
    tooltip.hidden = false;
    const rect = node.getBoundingClientRect();
    const { width, height } = tooltip.getBoundingClientRect();
    const left = Math.min(Math.max(rect.left + (rect.width - width) / 2, 8), window.innerWidth - width - 8);
    const top = rect.bottom + height + 16 < window.innerHeight ? rect.bottom + 8 : rect.top - height - 8;
    tooltip.style.left = left + "px";
    tooltip.style.top = Math.max(8, top) + "px";
  }, delay);
}

document.addEventListener("pointerover", (event) => {
  const node = event.target.closest?.("[data-tip]");
  if (node && event.pointerType !== "touch") show(node, 500);
});
document.addEventListener("pointerout", (event) => {
  if (anchor?.contains(event.target) && !anchor.contains(event.relatedTarget) && !anchor.matches(":focus-visible")) {
    if (tooltip.hidden) hide();
    else hideTimer = window.setTimeout(hide, 250);
  }
});
tooltip.addEventListener("pointerenter", () => window.clearTimeout(hideTimer));
tooltip.addEventListener("pointerleave", (event) => {
  if (!anchor?.contains(event.relatedTarget) && !anchor?.matches(":focus-visible")) hide();
});
document.addEventListener("focusin", (event) => {
  const node = event.target.closest?.("[data-tip]");
  if (node?.matches(":focus-visible")) show(node, 0);
});
document.addEventListener("focusout", (event) => {
  if (anchor?.contains(event.target)) hide();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && anchor) hide();
});
document.addEventListener("click", hide);
window.addEventListener("resize", hide);
window.addEventListener("scroll", hide, true);
