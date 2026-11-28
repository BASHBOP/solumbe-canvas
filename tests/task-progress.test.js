import assert from "node:assert/strict";
import test from "node:test";
import { describeStage } from "../public/task-progress.js";

test("command progress summarizes shell wrappers and paired tool results", () => {
  const start = {
    id: "run",
    stage: "agent",
    data: { label: "Codex", step: { stepId: "cmd", type: "command", label: '$ /bin/zsh -lc "git status --short --branch"', status: "running" } },
  };
  const finish = { ...start, data: { ...start.data, step: { type: "command", stepId: "cmd", label: "", status: "ok" } } };
  assert.equal(describeStage(start, [start]), "Codex is checking repository status.");
  assert.equal(describeStage(finish, [start, finish]), "Codex checked repository status.");
  finish.data.step.status = "error";
  assert.equal(describeStage(finish, [start, finish]), "Codex encountered a command error.");
});
