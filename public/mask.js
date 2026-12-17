// Secret masking and untrusted text. Pure functions, no DOM, relative imports
// only, so the server, the page and the tests all use this one module.
//
// Masking is for display. The agent still reads the real file, and nothing here
// is ever applied to what is written to a worktree or sent to an agent's stdin.
// Where text is stored (the stage log, the task store) it is masked before it is
// written, so a stored log is as safe to share as the screen is.
//
// Every secret becomes the same marker, so the length of a secret is not shown.
// The key stays, so the line still reads: `API_KEY=[hidden]`.

export const MASK = "[hidden]";
export const SECRET_FILE_NOTE = "Secret file, contents hidden";

// ---------------------------------------------------------------------------
// Escape codes and control characters
// ---------------------------------------------------------------------------

const ESCAPES = [
  // OSC (title, OSC 8 hyperlinks): ESC ] … BEL or ESC \ ; the 8-bit form too.
  "(?:\\u001b\\]|\\u009d)[^\\u0007\\u001b\\u009c]*(?:\\u0007|\\u001b\\\\|\\u009c)?",
  // DCS, SOS, PM, APC strings: ESC P / X / ^ / _ … ST
  "(?:\\u001b[PX^_]|[\\u0090\\u0098\\u009e\\u009f])[^\\u001b\\u009c]*(?:\\u001b\\\\|\\u009c)?",
  // CSI: ESC [ params intermediates final
  "(?:\\u001b\\[|\\u009b)[0-?]*[ -/]*[@-~]?",
  // Any other ESC sequence: ESC, intermediates, one final byte
  "\\u001b[ -/]*[0-~]?",
].join("|");
const ESCAPE_PATTERN = new RegExp(ESCAPES, "g");
// C0 except tab and newline, DEL, C1, and the bidirectional overrides that make
// code read in a different order than it runs.
const CONTROL_RANGES = ["\\u0000-\\u0008", "\\u000b-\\u001f", "\\u007f-\\u009f", "\\u202a-\\u202e", "\\u2066-\\u2069"].join("");
const CONTROL_PATTERN = new RegExp(`[${CONTROL_RANGES}]`, "g");

/**
 * Remove terminal escape sequences (CSI, OSC including OSC 8 hyperlinks, DCS and
 * other ESC sequences) and control characters other than tab and newline.
 * @param {unknown} text
 */
export function stripEscapes(text) {
  return String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(ESCAPE_PATTERN, "")
    .replace(CONTROL_PATTERN, "");
}

// ---------------------------------------------------------------------------
// Secret files
// ---------------------------------------------------------------------------

const ENV_TEMPLATE = /\.(?:example|sample|template|dist|defaults)$/i;
const KEY_FILES = /^id_(?:rsa|dsa|ecdsa|ed25519)$/i;

/**
 * Whether a path names a file whose contents are never shown.
 * `.env` and `.env.local` are; `.env.example`, `.env.sample` and `.env.template` are
 * templates with no values, so they are shown.
 * @param {unknown} file
 */
export function isSecretFile(file) {
  const name = String(file ?? "")
    .split(/[\\/]/)
    .pop()
    ?.trim();
  if (!name) return false;
  if (/^\.env(?:\..+)?$/i.test(name)) return !ENV_TEMPLATE.test(name);
  if (/\.env$/i.test(name)) return true;
  if (KEY_FILES.test(name) || /^\.(?:netrc|pgpass)$/i.test(name)) return true;
  return /\.(?:pem|key|p12|pfx|jks|keystore)$/i.test(name);
}

// ---------------------------------------------------------------------------
// Patterns
// ---------------------------------------------------------------------------

// Whole-token matches: the token is the secret, so all of it is hidden.
const TOKENS = [
  /(?<![A-Za-z0-9_])sk-ant-[A-Za-z0-9_-]{8,}/g,
  /(?<![A-Za-z0-9_])sk-[A-Za-z0-9_-]{16,}/g,
  /(?<![A-Za-z0-9_])gh[pousr]_[A-Za-z0-9]{20,}/g,
  /(?<![A-Za-z0-9_])github_pat_[A-Za-z0-9_]{20,}/g,
  /(?<![A-Za-z0-9_])xox[abprs]-[A-Za-z0-9-]{10,}/g,
  /(?<![A-Za-z0-9_])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])/g,
  /(?<![A-Za-z0-9_])AIza[0-9A-Za-z_-]{30,}/g,
  /(?<![A-Za-z0-9_])glpat-[A-Za-z0-9_-]{16,}/g,
  /(?<![A-Za-z0-9_])npm_[A-Za-z0-9]{30,}/g,
  /(?<![A-Za-z0-9_])[sr]k_(?:live|test)_[A-Za-z0-9]{16,}/g,
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
];

const SECRET_WORDS = new Set([
  "key",
  "token",
  "secret",
  "password",
  "passwd",
  "pwd",
  "credential",
  "credentials",
  "auth",
  "authorization",
  "private",
  "apikey",
]);

/** @param {string} key words of an identifier, split on case, digits-to-letters, `_`, `-` and `.` */
function words(key) {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((word) => word.toLowerCase());
}

/**
 * A key names a secret when its last word does (`API_KEY`, `accessToken`,
 * `db.password`), or when an ALL_CAPS key contains one (`SECRET_KEY_BASE`).
 * `tokenCount` and `secretFile` are not secrets: their last word says what they are.
 * @param {string} key
 */
function isSecretKey(key) {
  const parts = words(key);
  if (!parts.length) return false;
  if (SECRET_WORDS.has(parts.at(-1) ?? "")) return true;
  return (
    /^[A-Z0-9_]+$/.test(key) &&
    parts.some((word) => SECRET_WORDS.has(word)) &&
    !/_(?:COUNT|LENGTH|SIZE|FILE|PATH|NAME|ID|TYPE|URL|TTL|LIMIT|MAX|MIN)$/.test(key)
  );
}

const REFERENCE =
  /^(?:\$|\$\{|process\.env|import\.meta|os\.environ|os\.getenv|ENV\[|System\.getenv|env\.|getenv|config\.|settings\.|this\.|self\.|args\.|opts\.|options\.|params\.)/i;
const LITERALS = /^(?:true|false|null|nil|none|undefined|string|number|boolean|required|optional|\{\}|\[\])$/i;

/**
 * Whether an unquoted value after a secret-looking key is itself a secret and not
 * code that produces one.
 * @param {string} key @param {string} value
 */
function unquotedIsSecret(key, value) {
  if (!value || value.startsWith(MASK) || REFERENCE.test(value) || LITERALS.test(value)) return false;
  if (/[()<>]/.test(value)) return false; // a call or a type, not a value
  if (/^(?:\.{1,2}\/|~|\/[^/]+\/)/.test(value)) return false; // a path
  if (/^[A-Z0-9_]+$/.test(key)) return true; // .env style: whatever follows is the value
  if (value.length < 8 || /^[\w.@-]+(?:\/[\w.@-]+){2,}$/.test(value)) return false; // too short, or a path
  return /[0-9]/.test(value) || /[^A-Za-z0-9_.]/.test(value);
}

/** @param {string} key @param {string} value */
function quotedIsSecret(key, value) {
  if (!value || value.startsWith(MASK) || REFERENCE.test(value) || /^\$\{/.test(value) || /\$\{[^}]*\}/.test(value)) return false;
  if (/^[A-Z0-9_]+$/.test(key)) return true; // .env style: any value is the value
  const last = words(key).at(-1) ?? "";
  if (["password", "passwd", "pwd", "secret"].includes(last)) return true;
  return value.length >= 6;
}

// key, optional closing quote, separator, then a quoted or unquoted value. A
// quoted value that is still being typed has no closing quote yet.
const ASSIGNMENT =
  /(?<![A-Za-z0-9_$.])(["']?)([A-Za-z0-9_$.-]*[A-Za-z0-9_$])\1(\s*[:=](?![=>])\s*)(?:(")((?:[^"\\\n]|\\.)*)("?)|(')([^'\n]*)('?)|(`)([^`\n]*)(`?)|([^\s,;"'`)}]+))/g;

/** @param {string} text */
function maskAssignments(text) {
  return text.replace(ASSIGNMENT, (match, ...groups) => {
    const [, key, separator] = groups;
    if (!isSecretKey(key)) return match;
    const quote = groups[3] ?? groups[6] ?? groups[9];
    const bare = groups[12];
    const open = groups[0];
    const lead = open + key + open + separator;
    if (quote) {
      const value = groups[3] ? groups[4] : groups[6] ? groups[7] : groups[10];
      const close = groups[3] ? groups[5] : groups[6] ? groups[8] : groups[11];
      return quotedIsSecret(key, value) ? lead + quote + MASK + close : match;
    }
    return unquotedIsSecret(key, bare) ? lead + MASK : match;
  });
}

/** @param {string} text */
function maskPrivateKeys(text) {
  return text.replace(
    /(-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----)([\s\S]*?)(-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g,
    (/** @type {string} */ _, /** @type {string} */ begin, /** @type {string} */ body, /** @type {string} */ end, /** @type {number} */ offset) => {
      // In a diff or a quoted block each line starts with a marker (`+`, `> `); keep it, so the rows still parse.
      const prefix = text.slice(text.lastIndexOf("\n", offset - 1) + 1, offset);
      const carry = /^[+\- >#]{0,3}$/.test(prefix) ? prefix : "";
      // One marker per line, so the line count (and the line numbers beside it) stay true.
      const hidden = body
        .split("\n")
        // The first piece shares the BEGIN line, the last one shares the END line.
        .map((/** @type {string} */ line, /** @type {number} */ index, /** @type {string[]} */ all) =>
          index === all.length - 1 && /^[+\- >#]{0,3}$/.test(line) && end ? line : index === 0 && line === "" ? "" : (index === 0 ? "" : carry) + MASK,
        )
        .join("\n");
      return begin + hidden + end;
    },
  );
}

/** @param {string} text */
function maskBearer(text) {
  return text
    .replace(/(\bAuthorization\s*[:=]\s*["']?)(Bearer|Basic|Token|Digest)\s+[^\s"']+/gi, `$1$2 ${MASK}`)
    .replace(/(?<![A-Za-z0-9_])(Bearer)\s+(?!\[hidden\])[A-Za-z0-9._~+/=-]{16,}/g, `$1 ${MASK}`);
}

/** @param {string} text */
function maskUrlCredentials(text) {
  return text.replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@"'<>[\]]+):(?!\[hidden\]@)[^\s@/"'<>]+@/gi, `$1:${MASK}@`);
}

/** Shannon entropy in bits per character. @param {string} value */
export function entropy(value) {
  if (!value) return 0;
  const counts = new Map();
  for (const char of value) counts.set(char, (counts.get(char) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    bits -= p * Math.log2(p);
  }
  return bits;
}

/**
 * Looks like a generated secret: long, mixed classes and random enough. Hex
 * (git SHAs) and UUIDs are identifiers, not secrets.
 * @param {string} value
 */
function looksRandom(value) {
  if (value.length < 20 || value.startsWith(MASK)) return false;
  if (/^[0-9a-f]+$/i.test(value) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) return false;
  if ((value.match(/\//g)?.length ?? 0) >= 2) return false; // a path
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[+/_=-]/].filter((pattern) => pattern.test(value)).length;
  return classes >= 3 && entropy(value) >= 3.7;
}

// No `/`: a path is not one long random word.
const CANDIDATE = /(?<![A-Za-z0-9+_=-])[A-Za-z0-9+_=-]{20,}(?![A-Za-z0-9+_=-])/g;

/** Only a long random string within a few characters after a secret word. @param {string} text */
function maskNearSecretWords(text) {
  return text.replace(
    /\b(key|token|secret|password|passwd)\b([^\n]{0,40}?)(?<![A-Za-z0-9+/_=-])([A-Za-z0-9+/_=-]{20,})(?![A-Za-z0-9+/_=-])/gi,
    (match, word, between, value) => (looksRandom(value) ? word + between + MASK : match),
  );
}

/** Any long random string, anywhere. @param {string} text */
function maskAnyRandom(text) {
  return text.replace(CANDIDATE, (value) => (looksRandom(value) ? MASK : value));
}

// ---------------------------------------------------------------------------
// Presentation mode
// ---------------------------------------------------------------------------

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const EMAIL_NOTE = "[email hidden]";
const HOME_UNIX = /(?<![A-Za-z0-9_.~-])\/(?:Users|home)\/[^/\s"'`<>:]+((?:\/[^\s"'`<>:]*)?)/g;
const HOME_WINDOWS = /\b[A-Za-z]:\\Users\\[^\\\s"'`<>:]+((?:\\[^\s"'`<>:]*)?)/g;

/** @param {string} text @param {string[]} roots */
function shortenPaths(text, roots) {
  const relative = (/** @type {string} */ path) => {
    for (const root of roots) {
      const base = root.replace(/[/\\]+$/, "");
      if (base && path.startsWith(base + "/")) return path.slice(base.length + 1);
      if (base && path === base) return ".";
    }
    return null;
  };
  return text.replace(HOME_UNIX, (match, rest) => relative(match) ?? "~" + rest).replace(HOME_WINDOWS, (_, rest) => "~" + rest.replace(/\\/g, "/"));
}

/** @param {string} text */
function maskEmails(text) {
  return text.replace(EMAIL, EMAIL_NOTE);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Mask secrets in text for display, storage or speech. Escape sequences are
 * stripped first, so one cannot be used to split a secret and slip past the patterns.
 * @param {unknown} input
 * @param {{ presentation?: boolean, roots?: string[] }} [options]
 *   `presentation` also hides emails and any long random string, and shortens home paths to `~/…`
 *   (or to a path relative to one of `roots`).
 * @returns {string}
 */
export function maskSecrets(input, { presentation = false, roots = [] } = {}) {
  let text = stripEscapes(input);
  if (!text) return text;
  text = maskPrivateKeys(text);
  text = maskBearer(text);
  text = maskUrlCredentials(text);
  for (const pattern of TOKENS) text = text.replace(pattern, MASK);
  text = maskAssignments(text);
  text = maskNearSecretWords(text);
  if (presentation) {
    text = shortenPaths(text, roots);
    text = maskAnyRandom(text);
    text = maskEmails(text);
  }
  return text;
}

/**
 * Mask the rows of a file, keeping one row per line so line numbers stay true.
 * Masking the whole text (not row by row) is what catches a private key block.
 * @param {string[]} rows
 * @param {{ presentation?: boolean, roots?: string[] }} [options]
 */
export function maskRows(rows, options) {
  if (!Array.isArray(rows)) return [];
  return maskSecrets(rows.join("\n"), options).split("\n");
}

/**
 * A copy of any JSON-shaped value with every string masked.
 * @template T
 * @param {T} value
 * @param {{ presentation?: boolean, roots?: string[] }} [options]
 * @param {number} [depth]
 * @returns {T}
 */
export function maskDeep(value, options, depth = 0) {
  if (typeof value === "string") return /** @type {any} */ (maskSecrets(value, options));
  if (depth > 24 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return /** @type {any} */ (value.map((item) => maskDeep(item, options, depth + 1)));
  /** @type {Record<string, unknown>} */
  const copy = {};
  for (const [key, item] of Object.entries(value)) copy[key] = maskDeep(item, options, depth + 1);
  return /** @type {any} */ (copy);
}

/**
 * What the live edit stream may show of a snapshot: secret files lose their
 * lines and text, and every other string is masked.
 * @param {any} snapshot
 */
export function maskSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== "object") return snapshot;
  if (isSecretFile(snapshot.file)) {
    const { rows: _rows, text: _text, ...rest } = snapshot;
    return maskDeep({ ...rest, rows: [], text: "", secret: true });
  }
  return maskDeep({ ...snapshot, ...(Array.isArray(snapshot.rows) ? { rows: maskRows(snapshot.rows) } : {}) });
}
