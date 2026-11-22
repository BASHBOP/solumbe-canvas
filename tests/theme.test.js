import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = fs.readFileSync(new URL("../public/theme.js", import.meta.url), "utf8");

function boot({ stored = null, dark = false, storageUnavailable = false } = {}) {
  const listeners = new Map();
  const media = { matches: dark, addEventListener: (_name, callback) => listeners.set("system", callback) };
  const dataset = {};
  vm.runInNewContext(source, {
    document: { documentElement: { dataset } },
    window: {
      matchMedia: () => media,
      localStorage: {
        getItem() {
          if (storageUnavailable) throw new Error("Storage unavailable");
          return stored;
        },
      },
      addEventListener: (name, callback) => listeners.set(name, callback),
    },
  });
  return { dataset, media, listeners };
}

test("system theme resolves before paint and follows OS changes", () => {
  const { dataset, media, listeners } = boot({ dark: true });
  assert.equal(dataset.appearance, "system");
  assert.equal(dataset.theme, "dark");
  media.matches = false;
  listeners.get("system")();
  assert.equal(dataset.theme, "light");
});

test("explicit appearance survives initialization and overrides OS changes", () => {
  const { dataset, media, listeners } = boot({ stored: "light", dark: true });
  assert.equal(dataset.theme, "light");
  media.matches = false;
  listeners.get("system")();
  listeners.get("canvas:appearance")({ detail: "dark" });
  assert.equal(dataset.appearance, "dark");
  listeners.get("system")();
  assert.equal(dataset.theme, "dark");
  listeners.get("canvas:appearance")({ detail: "system" });
  assert.equal(dataset.theme, "light");
});

test("invalid settings and denied storage preserve usable appearance controls", () => {
  const invalid = boot({ stored: "invalid", dark: false });
  assert.equal(invalid.dataset.theme, "light");
  const { dataset, listeners } = boot({ storageUnavailable: true });
  listeners.get("canvas:appearance")({ detail: "dark" });
  assert.equal(dataset.theme, "dark");
});
