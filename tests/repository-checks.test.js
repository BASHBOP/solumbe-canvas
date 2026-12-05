import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createCanvasServer } from "../src/server/index.js";

test("repository scans use the connected checkout, report actual findings, and recover on rerun", async () => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), "canvas-checks-"));
  const server = createCanvasServer({ repo, dataDir: null });
  try {
    await fs.writeFile(
      path.join(repo, "booking.ts"),
      `import OpenAI from "openai";
      const client = new OpenAI();
      export async function book(req) {
        const result = await client.chat.completions.create({ messages: req.messages });
        await prisma.booking.create({data: JSON.parse(result.choices[0].message.content)});
      }`,
    );
    const { url } = await server.listen({ port: 0 });
    const endpoint = url + "/repository-checks";
    assert.equal((await fetch(endpoint + "?root=../other")).status, 404);
    const start = (body) => fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const finished = async () => {
      for (let i = 0; i < 150; i++) {
        const { checks } = await (await fetch(endpoint)).json();
        if (checks.every((c) => c.state !== "Running")) return Object.fromEntries(checks.map((c) => [c.tool, c]));
        await delay(100);
      }
      assert.fail("scans timed out");
    };
    assert.equal((await fetch(endpoint, { headers: { origin: "https://another.example" } })).status, 403);
    assert.equal((await start({ tool: "other" })).status, 400);
    const response = await start({ action: "connect", repo: "/ignored" });
    assert.equal(response.status, 202);
    assert.ok((await response.json()).checks.every((c) => c.state === "Running"));
    const { bouncer, aiglare } = await finished();
    assert.match(bouncer.scope, /Default packs/);
    assert.equal(aiglare.state, "Gate blocked");
    assert.equal(aiglare.severity, "critical");
    assert.equal(aiglare.findings[0].title, "booking.ts");
    assert.match(aiglare.findings[0].note, /Human review/);
    assert.ok(aiglare.findings[0].evidence.some((source) => source.path === "booking.ts" && Number(source.line) > 0));
    await start({ action: "connect" });
    assert.equal((await finished()).aiglare.checkedAt, aiglare.checkedAt);
    const booking = path.join(repo, "booking.ts");
    await fs.writeFile(
      booking,
      (await fs.readFile(booking, "utf8"))
        .replace("await prisma", "if (req.approve) await prisma")
        .replace("JSON.parse(result.choices[0].message.content)", "result"),
    );
    const rerun = await (await start({ tool: "aiglare" })).json();
    assert.equal(rerun.checks.find((check) => check.tool === "aiglare").severity, "critical");
    assert.equal((await finished()).aiglare.severity, "high");
    await fs.unlink(booking);
    await start({ tool: "aiglare" });
    assert.equal((await finished()).aiglare.severity, undefined);
    const config = path.join(repo, "bouncer.config.json");
    await fs.writeFile(config, '{"target":{"repo":".."}}');
    await start({ tool: "bouncer" });
    assert.equal((await finished()).bouncer.state, "Scan error");
    await fs.writeFile(config, '{"packs":["uk-aadc"]}');
    await start({ tool: "bouncer" });
    assert.match((await finished()).bouncer.scope, /Configured packs · uk-aadc/);
  } finally {
    await server.close();
    await fs.rm(repo, { recursive: true, force: true });
  }
});
