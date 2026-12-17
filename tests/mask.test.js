import assert from "node:assert/strict";
import test from "node:test";

import { MASK, entropy, isSecretFile, maskDeep, maskRows, maskSecrets, maskSnapshot, stripEscapes } from "../public/mask.js";

const FAKE = "sk-ant-FAKE0000111122223333444455556666";
const same = (/** @type {string} */ text) => assert.equal(maskSecrets(text), text, `must not change: ${text}`);
// Built at runtime so no literal key header sits in the repository (fixtures are fake).
const PK = ["PRIVATE", "KEY"].join(" ");

test("an .env assignment keeps its key and hides its value, whatever the value is", () => {
  assert.equal(maskSecrets(`API_KEY=${FAKE}`), `API_KEY=${MASK}`);
  assert.equal(maskSecrets("export DATABASE_PASSWORD=hunter2"), `export DATABASE_PASSWORD=${MASK}`);
  assert.equal(maskSecrets("SECRET_KEY_BASE=abc"), `SECRET_KEY_BASE=${MASK}`);
  assert.equal(maskSecrets("GITHUB_TOKEN='abc def'"), `GITHUB_TOKEN='${MASK}'`);
  assert.equal(maskSecrets('AUTH_TOKEN="abc"'), `AUTH_TOKEN="${MASK}"`);
  assert.equal(maskSecrets("PRIVATE_KEY=1234"), `PRIVATE_KEY=${MASK}`);
  assert.equal(maskSecrets("db_pwd=letmein99"), `db_pwd=${MASK}`);
});

test("quoted, YAML, JSON and code forms are masked, and the same length of marker is used every time", () => {
  assert.equal(maskSecrets(`const API_KEY = "${FAKE}";`), `const API_KEY = "${MASK}";`);
  assert.equal(maskSecrets('{"client_secret": "abcdef123456"}'), `{"client_secret": "${MASK}"}`);
  assert.equal(maskSecrets("api_key: abcd1234efgh5678"), `api_key: ${MASK}`);
  assert.equal(maskSecrets("password: 'x'"), `password: '${MASK}'`);
  assert.equal(maskSecrets("accessToken = 'abcdef12'"), `accessToken = '${MASK}'`);
  assert.equal(maskSecrets("A_KEY=a"), maskSecrets("A_KEY=" + "a".repeat(80)), "the marker does not show how long the secret was");
});

test("a value still being typed, with no closing quote, is already hidden", () => {
  assert.equal(maskSecrets('const API_KEY = "sk-an'), `const API_KEY = "${MASK}`);
});

test("PEM private key blocks are hidden line for line, including an unfinished block", () => {
  const pem = `-----BEGIN RSA ${PK}-----\nMIIEowIBAAKCAQEA\nabcdef==\n-----END RSA ${PK}-----`;
  const out = maskSecrets(`before\n${pem}\nafter`);
  assert.equal(out, `before\n-----BEGIN RSA ${PK}-----\n${MASK}\n${MASK}\n-----END RSA ${PK}-----\nafter`);
  assert.equal(out.split("\n").length, pem.split("\n").length + 2, "line numbers beside it stay true");
  assert.ok(!maskSecrets(`-----BEGIN ${PK}-----\nMIIEvQIBADANBg`).includes("MIIEvQ"));
  assert.ok(!maskSecrets(`-----BEGIN OPENSSH ${PK}-----\nb3BlbnNzaC1rZXk=\n-----END OPENSSH ${PK}-----`).includes("b3Blbn"));
  same("-----BEGIN CERTIFICATE-----\nMIIDdzCCAl+gAwIBAgIE\n-----END CERTIFICATE-----");
});

test("tokens with a known prefix are hidden whole", () => {
  const cases = [
    "sk-ant-api03-AbCdEf0123456789",
    "sk-proj-AbCdEf0123456789xyz",
    "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
    "gho_abcdefghijklmnopqrstuvwxyz0123456789",
    "ghs_abcdefghijklmnopqrstuvwxyz0123456789",
    "github_pat_11ABCDEFG0abcdefghijklmnop",
    "xoxb-123456789012-abcdefghij",
    "xoxp-123456789012-abcdefghij",
    "AKIAIOSFODNN7EXAMPLE",
    "AIzaSyA-1234567890abcdefghijklmnopqrstu",
    "glpat-abcdefghij0123456789",
    "npm_abcdefghijklmnopqrstuvwxyz0123456789",
    "sk_live_abcdefghij0123456789",
    "rk_live_abcdefghij0123456789",
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk",
  ];
  for (const token of cases) assert.equal(maskSecrets(`Token was ${token} in the log`), `Token was ${MASK} in the log`, token);
});

test("a long random string next to key, token, secret or password is hidden", () => {
  assert.equal(maskSecrets("The secret is Xk9PqL2mNv8RtYw4ZbCdE7"), `The secret is ${MASK}`);
  assert.equal(maskSecrets("password Xk9PqL2mNv8RtYw4ZbCdE7"), `password ${MASK}`);
  same("Xk9PqL2mNv8RtYw4ZbCdE7 on its own line is not near a secret word");
  same("the key is resolveSecretKeyFromEnvironment");
  same("the token is update-secret-handler-function");
  same("the secret handler lives in src/auth/secretStore/v2Handler/index");
  same("key: packages/Core2/src/utils/helperFunctions");
});

test("credentials in a URL, and an Authorization header", () => {
  assert.equal(maskSecrets("git clone https://alice:s3cr3tpass@github.com/a/b.git"), `git clone https://alice:${MASK}@github.com/a/b.git`);
  same("https://github.com/a/b.git");
  same("ssh://git@github.com/a/b.git");
  assert.equal(maskSecrets("Authorization: Bearer abc123.def456.ghi789"), `Authorization: Bearer ${MASK}`);
  assert.equal(maskSecrets("authorization: basic dXNlcjpwYXNz"), `authorization: basic ${MASK}`);
  assert.equal(maskSecrets('curl -H "Authorization: Bearer abc123def456ghi789"'), `curl -H "Authorization: Bearer ${MASK}"`);
  assert.equal(maskSecrets("Bearer abcdefghijklmnop1234"), `Bearer ${MASK}`);
});

test("ordinary code, ids and references are not masked", () => {
  same("const tokenCount = 3;");
  same("password: z.string()");
  same('if (key === "a") return;');
  same("const secretFile = path;");
  same("const key = process.env.API_KEY;");
  same("API_KEY=$OTHER_KEY");
  same("API_KEY=${OTHER_KEY}");
  same("const apiKey = process.env.API_KEY ?? '';");
  same("password: string;");
  same("{ key: 'id', label: 'Name' }");
  same("const token = getToken();");
  same("headers.authorization = req.headers.authorization");
  same("PWD=/Users/someone/project");
  same("tokenizer = new Tokenizer(options)");
  same("commit 5f2b3a9c7d1e4f6a8b0c2d4e6f8a0b1c2d3e4f5a");
  same("id 123e4567-e89b-12d3-a456-426614174000");
  same("key 5f2b3a9c7d1e4f6a8b0c2d4e6f8a0b1c2d3e4f5a");
  same("background: url(data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==)");
  same("const { password } = req.body;");
  same("export const MAX_TOKEN_COUNT = 4096;");
  same("api.example.com/v1/keys");
});

test("masking is idempotent and leaves ordinary text alone", () => {
  const text = `API_KEY=${FAKE}\nBearer abcdefghijklmnop1234\nconst x = 1;`;
  const once = maskSecrets(text);
  assert.equal(maskSecrets(once), once);
  assert.equal(maskSecrets(""), "");
  assert.equal(maskSecrets(undefined), "");
  assert.equal(maskSecrets("plain words"), "plain words");
});

test("stripEscapes removes CSI, OSC (with OSC 8 links), other ESC sequences and control characters", () => {
  assert.equal(stripEscapes("\u001b[31mred\u001b[0m and \u001b[1;32;40mgreen\u001b[K"), "red and green");
  assert.equal(stripEscapes("\u001b]0;window title\u0007text"), "text");
  assert.equal(stripEscapes("\u001b]8;;https://evil.example/\u001b\\click here\u001b]8;;\u001b\\"), "click here");
  assert.equal(stripEscapes("\u001b]8;;https://evil.example/\u0007link\u001b]8;;\u0007"), "link");
  assert.equal(stripEscapes("a\u001bcb\u001b(Bc\u001b=d"), "abcd");
  assert.equal(stripEscapes("\u001bPq#1\u001b\\x"), "x");
  assert.equal(stripEscapes("\u009b31mred\u009b0m"), "red");
  assert.equal(stripEscapes("a\u0000b\u0007c\u0008d\u007fe\u0085f"), "abcdef");
  assert.equal(stripEscapes("tab\there\nnew line\r\nwindows\rold mac"), "tab\there\nnew line\nwindows\nold mac");
  assert.equal(stripEscapes("safe\u202eexe.txt"), "safeexe.txt");
  assert.equal(stripEscapes("<img src=x onerror=alert(1)>"), "<img src=x onerror=alert(1)>", "markup is not touched: it is shown as text");
  assert.equal(stripEscapes("lone \u001b"), "lone ");
  assert.equal(stripEscapes(null), "");
});

test("an escape sequence inside a secret cannot split it past the patterns", () => {
  assert.equal(maskSecrets("API_KEY=\u001b[0m" + FAKE), `API_KEY=${MASK}`);
  assert.equal(maskSecrets("sk-ant-FAKE\u001b[31m0000111122223333"), MASK);
  assert.equal(maskSecrets("\u001b[32mAPI_KEY\u001b[0m=abc123"), `API_KEY=${MASK}`);
});

test("isSecretFile: .env files, keys and certificates, not templates", () => {
  for (const file of [
    ".env",
    ".env.local",
    ".env.production",
    "apps/web/.env",
    "config/prod.env",
    "tls/server.pem",
    "tls/server.key",
    "a/b.p12",
    "a/b.pfx",
    "~/.ssh/id_rsa",
    "id_ed25519",
    "id_ecdsa",
    "C:\\keys\\id_rsa",
  ])
    assert.equal(isSecretFile(file), true, file);
  for (const file of [
    ".env.example",
    ".env.sample",
    ".env.template",
    ".env.dist",
    "id_rsa.pub",
    "src/env.js",
    "README.md",
    "config/settings.js",
    "keyboard.js",
    "monkey.txt",
    "environment.ts",
    ".envrc.md",
    "",
    null,
  ])
    assert.equal(isSecretFile(file), false, String(file));
});

test("presentation mode also hides emails, long random strings and your home folder", () => {
  const presentation = (/** @type {string} */ text, /** @type {any} */ extra = {}) => maskSecrets(text, { presentation: true, ...extra });
  assert.equal(presentation("contact segun@example.com now"), "contact [email hidden] now");
  assert.equal(maskSecrets("contact segun@example.com now"), "contact segun@example.com now", "off by default");
  assert.equal(presentation("id Zk3Pq9Lm2Nv8Rt4Yw7Xb5Cd"), `id ${MASK}`);
  assert.equal(maskSecrets("id Zk3Pq9Lm2Nv8Rt4Yw7Xb5Cd"), "id Zk3Pq9Lm2Nv8Rt4Yw7Xb5Cd", "off by default");
  assert.equal(presentation("/Users/segzy/dev/solumbe-canvas/src/a.js"), "~/dev/solumbe-canvas/src/a.js");
  assert.equal(presentation("/home/ada/work/x.js: line 3"), "~/work/x.js: line 3");
  assert.equal(presentation("C:\\Users\\Ada\\work\\x.js"), "~/work/x.js");
  assert.equal(presentation("at /Users/segzy"), "at ~");
  assert.equal(presentation("/Users/segzy/dev/solumbe-canvas-mask/src/a.js", { roots: ["/Users/segzy/dev/solumbe-canvas-mask"] }), "src/a.js");
  assert.equal(presentation("see (/Users/segzy/dev/a.js)"), "see (~/dev/a.js)");
  assert.equal(presentation("API_KEY=abc"), `API_KEY=${MASK}`, "the normal patterns still apply");
  for (const text of [
    "public/live-edit-view.js",
    "5f2b3a9c7d1e4f6a8b0c2d4e6f8a0b1c2d3e4f5a",
    "123e4567-e89b-12d3-a456-426614174000",
    "resolveSecretKeyFromEnvironment",
    "@bashbop/solumbe-canvas",
  ])
    assert.equal(presentation(text), text, text);
});

test("maskRows keeps one row per line; maskDeep masks every string in a value; maskSnapshot hides secret files", () => {
  const rows = ["a", `-----BEGIN ${PK}-----`, "MIIEvQ", `-----END ${PK}-----`, `API_KEY=${FAKE}`];
  const out = maskRows(rows);
  assert.equal(out.length, rows.length);
  assert.equal(out[2], MASK);
  assert.equal(out[4], `API_KEY=${MASK}`);

  const event = { id: "run_1", data: { step: { label: `API_KEY=${FAKE}`, list: ["Bearer abcdefghijklmnop1234"] }, n: 3, flag: true, none: null } };
  assert.deepEqual(maskDeep(event), { id: "run_1", data: { step: { label: `API_KEY=${MASK}`, list: [`Bearer ${MASK}`] }, n: 3, flag: true, none: null } });
  assert.ok(event.data.step.label.includes(FAKE), "the original is not changed");

  const secret = maskSnapshot({ phase: "reading", file: ".env", line: 2, rows: ["A=1"], reason: "read it" });
  assert.deepEqual(secret, { phase: "reading", file: ".env", line: 2, reason: "read it", rows: [], text: "", secret: true });
  const plain = maskSnapshot({ id: "x", file: "config/settings.js", line: 1, text: `const API_KEY = "${FAKE}";`, rows: [`const API_KEY = "${FAKE}";`] });
  assert.equal(plain.text, `const API_KEY = "${MASK}";`);
  assert.deepEqual(plain.rows, [`const API_KEY = "${MASK}";`]);
  assert.equal(maskSnapshot(null), null);
});

test("entropy: random strings score above words", () => {
  assert.ok(entropy("Xk9PqL2mNv8RtYw4ZbCdE7") > 4);
  assert.ok(entropy("aaaaaaaaaaaaaaaaaaaa") < 1);
  assert.equal(entropy(""), 0);
});

test("a private key inside a diff keeps its + markers so the rows still parse", () => {
  const diff = `+-----BEGIN ${PK}-----\n+MIIEvQIBADANBg\n+kqhkiG9w0BAQEF\n+-----END ${PK}-----\n+const next = 1;`;
  assert.equal(maskSecrets(diff), `+-----BEGIN ${PK}-----\n+${MASK}\n+${MASK}\n+-----END ${PK}-----\n+const next = 1;`);
  const json = `{"key": "-----BEGIN ${PK}-----\\nMIIEvQ\\n-----END ${PK}-----\\n"}`;
  assert.ok(!maskSecrets(json).includes("MIIEvQ"));
});
