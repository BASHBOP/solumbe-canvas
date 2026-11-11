import js from "@eslint/js";

// Mirrors solumbe's config, with one addition it does not need: the canvas ships
// a browser file, and `public/canvas.js` runs against DOM globals that node
// code must not be allowed to reference by accident.
const nodeGlobals = {
  AbortController: "readonly",
  Buffer: "readonly",
  URL: "readonly",
  clearInterval: "readonly",
  clearTimeout: "readonly",
  console: "readonly",
  fetch: "readonly",
  performance: "readonly",
  process: "readonly",
  queueMicrotask: "readonly",
  setImmediate: "readonly",
  setInterval: "readonly",
  setTimeout: "readonly",
  TextDecoder: "readonly",
};

const browserGlobals = {
  AbortController: "readonly",
  document: "readonly",
  EventSource: "readonly",
  fetch: "readonly",
  navigator: "readonly",
  URL: "readonly",
  URLSearchParams: "readonly",
  window: "readonly",
};

const rules = {
  ...js.configs.recommended.rules,
  "no-unused-vars": ["error", { argsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
};

export default [
  { ignores: [".solumbe/**", "coverage/**", "fixtures/**", "node_modules/**", "package-lock.json", "src-tauri/target/**", "src-tauri/gen/**"] },
  {
    files: ["src/**/*.js", "tests/**/*.js", "scripts/**/*.mjs"],
    languageOptions: { ecmaVersion: 2022, globals: nodeGlobals, sourceType: "module" },
    rules,
  },
  {
    files: ["public/**/*.js"],
    languageOptions: { ecmaVersion: 2022, globals: browserGlobals, sourceType: "module" },
    rules,
  },
];
