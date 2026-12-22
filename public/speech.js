import { pref } from "/dom.js";
import { shown } from "/mask-view.js";

// One user-initiated utterance per workspace. Cancel queued and playing audio together.
export function setupSpeech() {
  let active;
  const status = document.getElementById("speech-status");
  // The Listen setting. Off hides every [data-speak] button, including ones drawn later (workspace.css).
  const setting = /** @type {HTMLInputElement} */ (document.getElementById("listen-mode"));
  const turnOff = document.getElementById("speech-off");
  function say(message, unavailable = false) {
    status.textContent = message;
    turnOff.hidden = !unavailable;
  }
  const visibility = new window.MutationObserver(() => {
    if (active?.button.closest("[hidden]")) stop();
  });
  function stop() {
    if (!active) return;
    const previous = active;
    active = null;
    visibility.disconnect();
    previous.controller.abort();
    previous.audio.pause();
    if (previous.url) window.URL.revokeObjectURL(previous.url);
    previous.button.textContent = previous.label;
    say("");
  }
  function listen(on) {
    setting.checked = on;
    if (on) delete document.documentElement.dataset.listen;
    else {
      document.documentElement.dataset.listen = "off";
      stop();
      say("");
    }
  }
  const save = (on) => {
    pref.set("listen", on ? "on" : "off");
    listen(on);
  };
  listen(pref.get("listen") !== "off");
  setting.addEventListener("change", () => save(setting.checked));
  window.addEventListener("storage", (event) => {
    if (event.key === "canvas:listen" || event.key === null) listen(pref.get("listen") !== "off");
  });
  turnOff.addEventListener("click", () => {
    save(false);
    // The pressed button is gone; Settings is where Listen is turned back on.
    document.getElementById("settings-open").focus();
  });
  for (const button of document.querySelectorAll("[data-speak]")) {
    button.addEventListener("click", async () => {
      const same = active?.button === button;
      stop();
      if (same) return;
      // The voice reads the masked plain text, as the screen shows it; the server masks it again before it reaches the voice.
      const text = shown(document.getElementById(button.dataset.speak).textContent).trim();
      if (!text) return;
      const request = { button, label: button.textContent, controller: new window.AbortController(), audio: new window.Audio(), url: null };
      active = request;
      visibility.observe(document.getElementById("request-view"), { attributes: true, attributeFilter: ["hidden"], subtree: true });
      button.textContent = "Stop speech";
      say("Preparing speech…");
      try {
        const response = await fetch("/speech/kokoro", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text }),
          signal: request.controller.signal,
        });
        if (!response.ok) throw Object.assign(new Error((await response.json()).error), { status: response.status });
        const blob = await response.blob();
        if (active !== request) return;
        request.url = window.URL.createObjectURL(blob);
        request.audio.src = request.url;
        request.audio.onended = () => {
          if (active === request) stop();
        };
        request.audio.onerror = () => {
          if (active === request) {
            stop();
            say("Audio playback failed.");
          }
        };
        await request.audio.play();
        if (active === request) say("Reading aloud");
      } catch (error) {
        if (active === request) {
          stop();
          say(error.message || "Speech unavailable.", error.status === 503);
        }
      }
    });
  }
  window.addEventListener("pagehide", stop);
  return stop;
}
