// The thread of messages to the agent, and the small box that writes them.
// Append-only: a sent message cannot be edited or removed, so the record shows
// what the user said and when. Everything is set as text, and masked first.

import { el } from "/dom.js";
import { shown } from "/mask-view.js";
import {
  anchorExcerpt,
  anchorLabel,
  chipLabel,
  clip,
  deliveryInfo,
  introLine,
  onSteeringChange,
  registerSteeringView,
  sendLabel,
  setDelivery,
  setSteering,
  stateLabel,
  steeringMessages,
} from "/steering-store.js";

/**
 * There is one message box on screen at a time. This one is it while the agent runs, or when the user has pointed at something;
 * otherwise the task composer is.
 * @param {{ post: (url: string, body: any) => Promise<any>, saved: (taskId: string, steering: any[], steeringDelivery?: any) => void, changed: () => void, reveal: () => void }} deps
 *   changed: the box was opened or closed. reveal: bring the activity thread on screen (narrow windows show one panel at a time)
 */
export function createSteeringView({ post, saved, changed, reveal }) {
  const get = (/** @type {string} */ id) => /** @type {any} */ (document.getElementById(id));
  const panel = get("steering"),
    list = get("steering-list"),
    form = get("steering-form"),
    text = get("steering-text"),
    chip = get("steering-anchor"),
    problem = get("steering-error"),
    send = get("steering-send"),
    intro = get("steering-intro");
  let taskId = null,
    anchor = null,
    sending = false,
    open = false,
    running = false,
    waiting = false,
    later = false;
  /** Whether this box is the one on screen. A question from the agent takes its place, unless the user is pointing at something. */
  const showing = () => open && (Boolean(anchor) || (running && !waiting && !later));

  function setAnchor(next) {
    anchor = next;
    chip.hidden = !anchor;
    chip.replaceChildren();
    if (!anchor) return;
    const remove = el("button", "subtle", "Remove ×");
    remove.type = "button";
    remove.setAttribute("aria-label", "Remove the anchor: " + chipLabel(anchor));
    remove.onclick = () => {
      setAnchor(null);
      changed();
      if (!form.hidden) text.focus();
    };
    chip.append(el("span", null, shown(chipLabel(anchor))), " ", remove);
    // The excerpt the message is about, so the user sees what the agent will be told.
    const excerpt = anchorExcerpt(anchor);
    if (excerpt) chip.append(el("code", "steering-excerpt", shown(excerpt)));
  }
  registerSteeringView(
    (next) => {
      if (!open) return;
      setAnchor(next);
      reveal();
      changed();
      text.focus();
    },
    (id) => {
      reveal();
      const item = Array.from(list.children).find((item) => item.dataset.message === id);
      item?.scrollIntoView({ block: "nearest" });
      item?.focus();
    },
  );

  function draw() {
    const info = deliveryInfo();
    intro.textContent = introLine(info);
    send.textContent = sendLabel(info);
    const messages = steeringMessages();
    list.replaceChildren();
    panel.hidden = !open || !messages.length;
    const firstWaiting = messages.find((message) => message.state === "next_attempt")?.id;
    for (const message of messages) {
      const item = el("li", "steering-item");
      item.dataset.message = message.id;
      item.tabIndex = -1;
      item.dataset.state = message.state;
      const head = el("p", "steering-head");
      head.append(el("strong", null, "You said"), " · ", el("time", null, new Date(message.createdAt).toLocaleString()));
      item.append(head, el("p", "steering-anchor", shown(anchorLabel(message.anchor))));
      const excerpt = anchorExcerpt(message.anchor);
      if (excerpt) item.append(el("code", "steering-excerpt", shown(excerpt)));
      item.append(el("p", "steering-body", shown(message.body)), el("p", "steering-state", stateLabel(message, message.id === firstWaiting)));
      // The agent's reply sits under the message it answered; its words are untrusted, so they are masked and set as text.
      if (message.state === "answered" && message.reply) {
        const reply = el("div", "steering-reply");
        reply.append(el("p", "steering-reply-head", `${info.label ?? "The agent"}'s next message`), el("p", "steering-reply-body", shown(message.reply)));
        item.append(reply);
      }
      list.append(item);
    }
  }
  onSteeringChange(draw);

  form.onsubmit = async (event) => {
    event.preventDefault();
    const body = text.value.trim();
    if (!body || sending || !taskId) return;
    sending = true;
    send.disabled = true;
    problem.hidden = true;
    try {
      const payload = { body, ...(anchor && { anchor }) };
      const result = await post(`/tasks/${taskId}/steering`, payload);
      text.value = "";
      setAnchor(null);
      saved(taskId, result.steering, result.steeringDelivery);
      changed();
    } catch (failure) {
      problem.textContent = failure.message;
      problem.hidden = false;
    } finally {
      sending = false;
      send.disabled = false;
    }
  };
  text.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) form.requestSubmit();
  });

  return {
    showing,
    /** The box the user can type in now, or null when it is not this one. */
    box: () => (showing() ? text : null),
    /** Swap to the task composer, which takes files and longer instructions, or back. @param {boolean} value */
    writeLater(value) {
      later = value;
      changed();
    },
    canWriteNow: () => open && running && !waiting && later,
    /** @param {any} detail the open task's detail, or null @param {boolean} asked the agent is waiting for a decision */
    update(detail, asked) {
      open = Boolean(detail && !detail.task.archivedAt && (detail.steering?.length || detail.runs?.some((run) => run.purpose === "execution")));
      if (detail?.task.id !== taskId) {
        later = false;
        taskId = detail?.task.id ?? null;
        setAnchor(null);
        text.value = "";
        problem.hidden = true;
      }
      const runs = detail?.runs ?? [];
      running = runs.at(-1)?.purpose === "execution" && ["queued", "running"].includes(runs.at(-1).status);
      waiting = asked;
      setDelivery({
        ...(detail?.steeringDelivery ?? {}),
        running: runs.filter((run) => ["queued", "running"].includes(run.status)).map((run) => run.id),
      });
      setSteering(open ? (detail.steering ?? []) : [], open);
      if (!intro.textContent) draw();
      panel.hidden = !open || !steeringMessages().length;
      form.hidden = !showing();
    },
  };
}

export { clip };
