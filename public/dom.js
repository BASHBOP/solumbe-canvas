// The two helpers every module on the page shares.
//
// `el` is the only way text reaches the page: it goes in through textContent,
// never innerHTML, because what the canvas shows (a request, a file name, a
// file's contents, a diff) comes from wherever the events and the files came from.

export const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

/** Per-viewer conveniences only (intro dismissed, trends open, tiles expanded). Storage can be missing or throw. */
export const pref = {
  get(key) {
    try {
      return window.localStorage.getItem(`canvas:${key}`);
    } catch {
      return null;
    }
  },
  set(key, value) {
    try {
      window.localStorage.setItem(`canvas:${key}`, value);
    } catch {
      /* private mode: the preference just won't stick */
    }
  },
};

/**
 * GET a JSON endpoint on this server. Rejects with the server's own message.
 * @param {string} path
 * @param {Record<string, string|null|undefined>} [params]
 */
export async function api(path, params = {}) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== null && value !== undefined) query.set(key, value);
  const response = await fetch(query.size ? `${path}?${query}` : path);
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.ok === false) throw new Error(body.error ?? `${path} answered ${response.status}`);
  return body;
}
