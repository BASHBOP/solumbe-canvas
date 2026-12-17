import { maskSecrets } from "../public/mask.js";

// Speech is opt-in per click. The upstream address is owned by the local host.
export async function synthesizeSpeech(/** @type {unknown} */ text, /** @type {AbortSignal} */ signal) {
  if (typeof text !== "string" || !text.trim() || text.length > 4000)
    throw Object.assign(new Error("Choose up to 4,000 characters to read aloud."), { status: 400 });
  // Whatever asked, the voice reads the masked plain text, never a secret or an escape code.
  text = maskSecrets(text);
  const url = new URL(process.env.SOLUMBE_KOKORO_URL || "http://127.0.0.1:8880");
  if (url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname) || url.username || url.password)
    throw new Error("Kokoro requires a loopback HTTP address.");
  try {
    const response = await fetch(new URL("/v1/audio/speech", url), {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "kokoro", voice: process.env.SOLUMBE_KOKORO_VOICE || "bf_emma", input: text, response_format: "wav", stream: false }),
      signal: globalThis.AbortSignal.any([signal, globalThis.AbortSignal.timeout(90000)]),
    });
    if (!response.ok || !response.body) throw new Error();
    const reader = response.body.getReader(),
      chunks = [];
    let length = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        length += value.length;
        if (length > 16000000) throw new Error();
        chunks.push(value);
      }
    } finally {
      await reader.cancel();
    }
    const wav = Buffer.concat(chunks);
    if (wav.length <= 44 || wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 12) !== "WAVE") throw new Error();
    return wav;
  } catch {
    throw Object.assign(new Error("Local Kokoro speech is unavailable. Check the speech service and try again."), { status: 503 });
  }
}
