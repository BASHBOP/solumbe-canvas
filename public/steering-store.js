// Messages from the user to the agent, shared by the thread panel, the live edit
// view, the edit replay and the check results. Plain data and small helpers, so
// each view can point at something ("start a message about this line") and show
// a marker where messages exist, without knowing about the others.
//
// Every string reaches the page through textContent (`el`), and the text is
// masked by the caller with `shown`, because a message and its excerpt can hold
// whatever the user pasted or the agent wrote.

import { el } from "/dom.js";

export const EXCERPT_MAX = 300;

/** @type {any[]} */
let messages = [];
const changed = new Set();
/** @type {null | ((anchor: any) => void)} */
let starter = null;
/** @type {null | ((id: string) => void)} */
let revealer = null;
let postable = false;

/** @param {any[]} next @param {boolean} canPost */
export function setSteering(next, canPost) {
  const same = JSON.stringify(next) === JSON.stringify(messages) && canPost === postable;
  messages = next;
  postable = canPost;
  if (!same) for (const listener of changed) listener();
}
export const steeringMessages = () => messages;
export const canMessage = () => postable;
/** @param {() => void} listener */
export function onSteeringChange(listener) {
  changed.add(listener);
}
/** @param {(anchor: any) => void} handler @param {(id: string) => void} reveal */
export function registerSteeringView(handler, reveal) {
  starter = handler;
  revealer = reveal;
}
/** Begin a message about something on screen. @param {any} anchor */
export function startMessage(anchor) {
  starter?.(anchor);
}

/** @param {string} value @param {number} [max] */
export function clip(value, max = EXCERPT_MAX) {
  const text = String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > max ? text.slice(0, max - 1) + "…" : text;
}

/** Messages about one thing. @param {"line"|"reason"|"check"} kind @param {{ file?: string, line?: number, name?: string }} where */
export function messagesAbout(kind, where) {
  return messages.filter((message) => {
    const anchor = message.anchor;
    if (anchor?.kind !== kind) return false;
    return kind === "check" ? anchor.name === where.name : anchor.file === where.file && anchor.line === where.line;
  });
}

/** A small "1 message" button that opens the first of them in the thread. */
export function marker(/** @type {"line"|"reason"|"check"} */ kind, /** @type {{ file?: string, line?: number, name?: string }} */ where) {
  const found = messagesAbout(kind, where);
  if (!found.length) return null;
  const node = el("button", "message-marker", found.length === 1 ? "1 message" : found.length + " messages");
  node.type = "button";
  node.setAttribute(
    "aria-label",
    `${node.textContent} from you about this ${kind === "line" ? "line" : kind === "reason" ? "reason" : "check"}: show in the thread`,
  );
  node.onclick = () => revealer?.(found[0].id);
  return node;
}

/** The line number as a button that starts a message about the line. */
export function lineButton(/** @type {string} */ file, /** @type {number|undefined} */ line, /** @type {string} */ excerpt) {
  if (!canMessage() || !Number.isInteger(line) || !file) return el("span", "edit-no", line ? String(line) : "");
  const node = el("button", "edit-no edit-no-button", String(line));
  node.type = "button";
  node.title = "Message the agent about this line";
  node.setAttribute("aria-label", `Message the agent about ${file} line ${line}`);
  node.onclick = () => startMessage({ kind: "line", file, line, text: clip(excerpt) });
  return node;
}

/** @param {any} anchor @returns {string} */
export function anchorLabel(anchor) {
  if (!anchor) return "You, not about anything in particular";
  if (anchor.kind === "line") return `You on ${anchor.file} line ${anchor.line}`;
  if (anchor.kind === "reason") return `You on the reason at ${anchor.file} line ${anchor.line}`;
  if (anchor.kind === "plan") return `You on plan option ${anchor.label || anchor.option}`;
  return `You on check ${anchor.name}`;
}
/** What the anchor said when the message was written. @param {any} anchor */
export function anchorExcerpt(anchor) {
  if (anchor?.kind === "line") return anchor.text;
  if (anchor?.kind === "reason") return anchor.reason;
  if (anchor?.kind === "check") return anchor.result ? "Result: " + anchor.result : "";
  return "";
}
/** @param {any} anchor */
export function chipLabel(anchor) {
  if (anchor.kind === "line") return `About ${anchor.file} line ${anchor.line}`;
  if (anchor.kind === "reason") return `About the reason at ${anchor.file} line ${anchor.line}`;
  if (anchor.kind === "plan") return `About plan option ${anchor.label || anchor.option}`;
  return `About check ${anchor.name}`;
}

export const NEXT_ATTEMPT_LONG = "Next attempt. The agent can't take messages while it runs, so this goes into its next attempt.";
/** @param {any} message @param {boolean} first the first message still waiting */
export function stateLabel(message, first) {
  if (message.state === "sent") return `Sent with attempt ${message.sentAttempt}`;
  return first ? NEXT_ATTEMPT_LONG : "Next attempt";
}
