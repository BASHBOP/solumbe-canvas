import assert from "node:assert/strict";
import test from "node:test";
import { changesInterface, isEvidencePath, taskScreens } from "../public/screens.js";

const run = (/** @type {string} */ id, /** @type {string[]} */ ...paths) => ({
  id,
  purpose: "execution",
  outcome: { evidence: paths.map((path, index) => ({ name: `0${index + 1}-worktree.png`, path })) },
});

test("the same file name before and after is one screen, and nothing is guessed when a side is missing", () => {
  const screens = taskScreens([
    run(
      "a",
      "evidence/before/home.png",
      "evidence/after/home.png",
      "evidence/after/cart-page.png",
      "evidence/before/old.png",
      "evidence/new/help.png",
      "shot.png",
    ),
  ]);
  assert.deepEqual(
    screens.map((screen) => [screen.title, screen.kind, Boolean(screen.before), Boolean(screen.after)]),
    [
      ["Home", "pair", true, true],
      ["Cart page", "missing", false, true],
      ["Old", "removed", true, false],
      ["Help", "new", false, true],
      ["shot.png", "single", false, true],
    ],
  );
});

test("a later attempt replaces the after picture and keeps the first before", () => {
  const [screen] = taskScreens([run("a", "evidence/before/home.png", "evidence/after/home.png"), run("b", "evidence/after/home.png")]);
  assert.deepEqual([screen.before?.runId, screen.before?.attempt], ["a", 1]);
  assert.deepEqual([screen.after?.runId, screen.after?.attempt], ["b", 2]);
});

test("a running attempt's pictures come from its recorded stages, and context runs have none", () => {
  const events = [{ id: "live", data: { step: { evidence: [{ name: "01-tool.png" }] } } }];
  assert.deepEqual(
    taskScreens([{ id: "live", purpose: "execution" }], events).map((screen) => screen.kind),
    ["single"],
  );
  assert.deepEqual(taskScreens([{ ...run("ctx", "evidence/after/home.png"), purpose: "context" }]), []);
});

test("an interface change is told from the files, not from the screenshots saved about it", () => {
  assert.equal(changesInterface(["public/app.css"]), true);
  assert.equal(changesInterface(["src/server.js", "evidence/after/public/home.png"]), false);
  assert.equal(isEvidencePath("evidence/after/home.png"), true);
  assert.equal(isEvidencePath("public/logo.png"), false);
});

test("-before and -after names pair only when both are there", () => {
  const screens = taskScreens([run("a", "evidence/list-before.png", "evidence/list-after.png", "evidence/menu-after.png")]);
  assert.deepEqual(
    screens.map((screen) => [screen.title, screen.kind]),
    [
      ["List", "pair"],
      ["menu-after.png", "single"],
    ],
  );
});
