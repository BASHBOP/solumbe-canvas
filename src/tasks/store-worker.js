import { requestsDraftPr } from "../../public/pr-criterion.js";
import { verifiedCheck } from "../../public/check-provenance.js";
import { validateAttachments } from "./attachments.js";
import { maskSecrets } from "../../public/mask.js";
import { PENDING_CHARS_MAX, PENDING_MAX, STEERING_REPLY_MAX, STEERING_TEXT_MAX, validateAnchor } from "./steering.js";
import { fileLimit } from "../../public/attachment-formats.js";
import { PLAN_ONLY_QUESTION } from "../plan-only.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";

const { filename, repository, owner, pid } = workerData;
const existingDatabase = filename !== ":memory:" && fs.existsSync(filename) && fs.statSync(filename).size > 0;
const db = new DatabaseSync(filename, { timeout: 2000 });
const now = () => new Date().toISOString();
const uuid = () => crypto.randomUUID();
/** @type {ReturnType<typeof setInterval>|undefined} */
let heartbeat;
let initialized = false;
let heartbeatFailed = false;

/** @param {string} message @param {number} [status] */
function fail(message, status = 400) {
  throw Object.assign(new Error(message), { status });
}

/** @param {string} value @param {number} max @param {string} label */
function text(value, max, label) {
  if (typeof value !== "string" || !value.trim() || value.length > max) fail(`${label} must contain 1–${max} characters`);
  return value.trim();
}

/** @param {unknown} value @returns {string[]} */
function criteriaList(value) {
  if (!Array.isArray(value) || value.length > 30 || value.some((/** @type {unknown} */ item) => typeof item !== "string" || !item.trim() || item.length > 500))
    fail("criteria must contain up to 30 descriptions of at most 500 characters each");
  return /** @type {string[]} */ (value).map((item) => item.trim());
}

/** @template T @param {() => T} action @returns {T} */
function transaction(action) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = action();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** @param {any} input @param {() => any} action */
function mutation(input, action) {
  const key = text(input.mutationId, 100, "mutationId");
  const hash = crypto.createHash("sha256").update(JSON.stringify(input)).digest("hex");
  return transaction(() => {
    const previous = db.prepare("SELECT digest, result FROM mutations WHERE repository_id = ? AND id = ?").get(repository.id, key);
    if (previous) {
      if (previous.digest !== hash) fail("This mutationId was already used for a different request", 409);
      const saved = JSON.parse(String(previous.result));
      if (saved.removed) fail("This task has been deleted", 410);
      return { ...saved, replayed: true };
    }
    const result = action();
    db.prepare("INSERT INTO mutations (repository_id, id, digest, result) VALUES (?, ?, ?, ?)").run(repository.id, key, hash, JSON.stringify(result));
    return result;
  });
}

/** @param {string} id @returns {any} */
function taskRow(id) {
  const row = db.prepare("SELECT * FROM tasks WHERE id = ? AND repository_id = ?").get(id, repository.id);
  if (!row) fail("Task not found in this repository", 404);
  return row;
}

/** @param {any} input @returns {any} */
function editable(input) {
  const row = taskRow(input.taskId);
  if (!Number.isSafeInteger(input.version) || row.version !== input.version) fail("The task changed. Refresh it before trying again.", 409);
  return row;
}

/** @param {any} row */
function taskView(row) {
  return {
    id: row.id,
    repositoryId: row.repository_id,
    title: row.title,
    request: row.request,
    criteria: JSON.parse(row.criteria),
    state: row.state,
    blockedReason: row.blocked_reason,
    version: row.version,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archivedAt: row.archived_at,
  };
}

/** @param {string|null} taskId @param {string|null} runId @param {string} type @param {any} data @param {string} [eventId] */
function event(taskId, runId, type, data, eventId = uuid()) {
  const result = db
    .prepare("INSERT INTO events (id, repository_id, task_id, run_id, type, schema_version, created_at, payload) VALUES (?, ?, ?, ?, ?, 1, ?, ?)")
    .run(eventId, repository.id, taskId, runId, type, now(), JSON.stringify(data));
  return Number(result.lastInsertRowid);
}

/** @param {string} taskId @param {string} state @param {string|null} [reason] */
function changeState(taskId, state, reason = null) {
  db.prepare("UPDATE tasks SET state = ?, blocked_reason = ?, version = version + 1, updated_at = ? WHERE id = ? AND repository_id = ?").run(
    state,
    reason,
    now(),
    taskId,
    repository.id,
  );
}

/** The attempt number the page shows counts coding attempts only, not the context runs between them. @param {string} taskId @param {number} attempt */
function attemptNumber(taskId, attempt) {
  return Number(db.prepare("SELECT COUNT(*) AS n FROM runs WHERE task_id=? AND purpose='execution' AND attempt<=?").get(taskId, attempt)?.n);
}

/** @param {string} taskId */
function steeringFor(taskId) {
  return db
    .prepare(
      "SELECT id, run_id AS runId, created_at AS createdAt, author, body, anchor, state, sent_run_id AS sentRunId, sent_attempt AS sentAttempt, delivered_run_id AS deliveredRunId, delivered_attempt AS deliveredAttempt, delivered_at AS deliveredAt, answered_at AS answeredAt, reply, untaken_at AS untakenAt FROM steering_messages WHERE task_id=? ORDER BY sequence",
    )
    .all(taskId)
    .map((row) => ({ ...row, anchor: row.anchor ? JSON.parse(String(row.anchor)) : null }));
}

/** @param {string} taskId */
function detail(taskId) {
  const task = taskView(taskRow(taskId));
  const messages = db.prepare("SELECT id, role, body, run_id AS runId, created_at AS createdAt FROM messages WHERE task_id = ? ORDER BY sequence").all(taskId);
  const runs = db
    .prepare("SELECT * FROM runs WHERE task_id = ? ORDER BY attempt")
    .all(taskId)
    .map((row) => ({
      id: row.id,
      taskId: row.task_id,
      attempt: row.attempt,
      purpose: row.purpose,
      status: row.status,
      input: JSON.parse(String(row.input)),
      context: JSON.parse(String(row.context)),
      outcome: JSON.parse(String(row.outcome)),
      createdAt: row.created_at,
      endedAt: row.ended_at,
    }));
  const stages = db
    .prepare(
      "SELECT payload FROM (SELECT sequence, payload FROM events WHERE task_id = ? AND type = 'stage' ORDER BY sequence DESC LIMIT 500) ORDER BY sequence",
    )
    .all(taskId)
    .map((row) => JSON.parse(String(row.payload)));
  const checks = db
    .prepare("SELECT * FROM checks WHERE task_id=? ORDER BY rowid")
    .all(taskId)
    .map((row) => ({ ...row, evidence: JSON.parse(String(row.evidence)) }));
  const attachments = db
    .prepare(
      "SELECT id, message_id AS messageId, name, media_type AS type, bytes, note, length(reference)>0 AS readable FROM task_images WHERE task_id=? ORDER BY rowid",
    )
    .all(taskId);
  // Read accounting records across all attempts, independent of the activity window.
  const usage = db
    .prepare(
      `
    SELECT json_extract(payload,'$.tokens') AS tokens, json_extract(payload,'$.costUsd') AS costUsd,
      COALESCE(json_extract(payload,'$.data.usage.inputTokens'), json_extract(payload,'$.data.output.usage.inputTokens')) AS inputTokens,
      COALESCE(json_extract(payload,'$.data.usage.outputTokens'), json_extract(payload,'$.data.output.usage.outputTokens')) AS outputTokens,
      json_extract(payload,'$.data.reportedCostUsd') AS estimate,
      json_extract(payload,'$.data.reportedCostIncludesSession') AS includesSession
    FROM events WHERE task_id=? AND type='stage' AND json_extract(payload,'$.kind')='model'
      AND (json_extract(payload,'$.stage') IN ('route','execute') OR
        (json_extract(payload,'$.stage')='agent' AND json_extract(payload,'$.data.phase') IN ('done','failed','cancelled')))
  `,
    )
    .all(taskId);
  const handoff = db
    .prepare("SELECT payload FROM events WHERE task_id=? AND run_id=? AND type='draft-pr-opened' ORDER BY sequence DESC LIMIT 1")
    .get(taskId, runs.at(-1)?.id ?? null);
  const gate = db
    .prepare("SELECT payload FROM events WHERE task_id=? AND run_id=? AND type='solumbe-gate' ORDER BY sequence DESC LIMIT 1")
    .get(taskId, runs.at(-1)?.id ?? null);
  const draftPr = handoff ? JSON.parse(String(handoff.payload)) : null;
  const linked = db.prepare("SELECT payload FROM events WHERE task_id=? AND type='draft-pr-opened' ORDER BY sequence DESC LIMIT 1").get(taskId);
  const linkedPr = linked ? JSON.parse(String(linked.payload)) : null;
  if (linkedPr) {
    const status = db
      .prepare("SELECT payload FROM events WHERE task_id=? AND type='pr-status' AND json_extract(payload,'$.url')=? ORDER BY sequence DESC LIMIT 1")
      .get(taskId, linkedPr.url);
    Object.assign(linkedPr, status ? JSON.parse(String(status.payload)) : {});
    if (!linkedPr.state) {
      // Older histories recorded GitHub's merge timestamp in PR usage receipts.
      const receipt = db
        .prepare(
          `
        SELECT created_at AS checkedAt, json_extract(payload,'$.pr.mergedAt') AS mergedAt
        FROM events WHERE task_id=? AND type='merged-pr-usage'
        AND json_extract(payload,'$.pr.url')=? AND json_extract(payload,'$.pr.mergedAt') IS NOT NULL
        ORDER BY sequence DESC LIMIT 1
      `,
        )
        .get(taskId, linkedPr.url);
      if (receipt) Object.assign(linkedPr, receipt, { state: "MERGED" });
    }
  }
  const latest = runs.at(-1);
  const recoverable =
    task.state === "blocked" &&
    latest?.status === "failed" &&
    latest.input?.context?.snapshot?.digest &&
    runs.some((prior) => prior.purpose === "execution" && prior.status === "succeeded" && prior.outcome?.worktree === latest.outcome?.worktree);
  const canOpenDraft =
    !task.archivedAt &&
    latest?.purpose === "execution" &&
    Boolean(latest.outcome?.worktree) &&
    (Boolean(recoverable) || (["review", "done"].includes(task.state) && latest.status === "succeeded"));
  return {
    base: JSON.parse(
      String(db.prepare("SELECT payload FROM events WHERE task_id=? AND type='task-base' ORDER BY sequence LIMIT 1").get(taskId)?.payload ?? "null"),
    ),
    gate: gate ? JSON.parse(String(gate.payload)) : null,
    criterionLinks: JSON.parse(
      String(
        db
          .prepare("SELECT payload FROM events WHERE task_id=? AND run_id=? AND type='criterion-links' ORDER BY sequence DESC LIMIT 1")
          .get(taskId, latest?.id ?? null)?.payload ?? "{}",
      ),
    ),
    draftError: JSON.parse(
      String(
        db
          .prepare("SELECT payload FROM events WHERE task_id=? AND run_id=? AND type IN ('draft-pr-failed','draft-pr-opened') ORDER BY sequence DESC LIMIT 1")
          .get(taskId, latest?.id ?? null)?.payload ?? "{}",
      ),
    ).error,
    canOpenDraft,
    draftPr,
    linkedPr,
    task,
    messages,
    steering: steeringFor(taskId),
    attachments,
    runs,
    stages,
    checks,
    usage,
    cursor: cursor(),
  };
}

function cursor() {
  return Number(db.prepare("SELECT COALESCE(MAX(sequence), 0) AS value FROM events").get()?.value ?? 0);
}

function initialize() {
  if (initialized) return { sqlite: version(), journal: journal(), repository, durable: filename !== ":memory:" };
  const schema = Number(db.prepare("PRAGMA user_version").get()?.user_version);
  if (schema > 6) fail("This task database was created by a newer Canvas version. Update the app before opening it.", 503);
  db.exec("PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;");
  const parts = version().split(".").map(Number);
  const patched = parts[0] > 3 || (parts[0] === 3 && (parts[1] > 51 || (parts[1] === 51 && parts[2] >= 3)));
  db.exec(patched ? "PRAGMA journal_mode=WAL" : "PRAGMA journal_mode=DELETE");
  if (schema < 1) {
    if (existingDatabase) {
      db.prepare("VACUUM INTO ?").run(`${filename}.before-v1-${Date.now()}.sqlite`);
    }
    transaction(() => {
      db.exec(`
        CREATE TABLE repositories (id TEXT PRIMARY KEY, identity TEXT NOT NULL UNIQUE, name TEXT NOT NULL, root TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT;
        CREATE TABLE tasks (
          id TEXT PRIMARY KEY, repository_id TEXT NOT NULL REFERENCES repositories(id), title TEXT NOT NULL, request TEXT NOT NULL,
          criteria TEXT NOT NULL DEFAULT '[]', state TEXT NOT NULL CHECK(state IN ('draft','ready','running','blocked','review','done','cancelled')),
          blocked_reason TEXT, version INTEGER NOT NULL DEFAULT 1, revision INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT
        ) STRICT;
        CREATE INDEX tasks_repository_state ON tasks(repository_id, archived_at, state, updated_at);
        CREATE TABLE runs (
          id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), attempt INTEGER NOT NULL, purpose TEXT NOT NULL CHECK(purpose IN ('context','execution')),
          status TEXT NOT NULL CHECK(status IN ('queued','running','succeeded','failed','cancelled','interrupted')),
          owner TEXT NOT NULL, input TEXT NOT NULL, context TEXT NOT NULL DEFAULT '{}', outcome TEXT NOT NULL DEFAULT '{}',
          created_at TEXT NOT NULL, ended_at TEXT, UNIQUE(task_id, attempt)
        ) STRICT;
        CREATE TABLE messages (
          sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, task_id TEXT NOT NULL REFERENCES tasks(id),
          role TEXT NOT NULL CHECK(role IN ('user','assistant','system')), body TEXT NOT NULL, run_id TEXT REFERENCES runs(id), created_at TEXT NOT NULL
        ) STRICT;
        CREATE INDEX messages_task ON messages(task_id, sequence);
        CREATE TABLE events (
          sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, repository_id TEXT NOT NULL REFERENCES repositories(id),
          task_id TEXT REFERENCES tasks(id), run_id TEXT REFERENCES runs(id), type TEXT NOT NULL, schema_version INTEGER NOT NULL, created_at TEXT NOT NULL, payload TEXT NOT NULL
        ) STRICT;
        CREATE INDEX events_task ON events(task_id, sequence);
        CREATE INDEX events_repository ON events(repository_id, sequence);
        CREATE TABLE checks (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), run_id TEXT REFERENCES runs(id), type TEXT NOT NULL, verdict TEXT NOT NULL, fingerprint TEXT NOT NULL, evidence TEXT NOT NULL, created_at TEXT NOT NULL) STRICT;
        CREATE TABLE artifacts (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), run_id TEXT REFERENCES runs(id), path TEXT NOT NULL, media_type TEXT NOT NULL, bytes INTEGER NOT NULL, digest TEXT NOT NULL, created_at TEXT NOT NULL) STRICT;
        CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1) STRICT;
        CREATE TABLE mutations (repository_id TEXT NOT NULL REFERENCES repositories(id), id TEXT NOT NULL, digest TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY(repository_id, id)) STRICT;
        CREATE TABLE leases (repository_id TEXT PRIMARY KEY REFERENCES repositories(id), owner TEXT NOT NULL, pid INTEGER NOT NULL, heartbeat INTEGER NOT NULL) STRICT;
        CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL) STRICT;
        PRAGMA user_version=1;
      `);
      db.prepare("INSERT INTO schema_migrations VALUES (1, ?)").run(now());
    });
  }
  if (schema < 2) {
    transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS task_images (
          id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), message_id TEXT NOT NULL REFERENCES messages(id),
          name TEXT NOT NULL, media_type TEXT NOT NULL, bytes INTEGER NOT NULL, data TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS task_images_task ON task_images(task_id);
        PRAGMA user_version=2;
      `);
      db.prepare("INSERT OR IGNORE INTO schema_migrations VALUES (2, ?)").run(now());
    });
  }
  if (schema < 3)
    transaction(() => {
      db.exec(
        "ALTER TABLE task_images ADD COLUMN reference TEXT NOT NULL DEFAULT ''; ALTER TABLE task_images ADD COLUMN note TEXT NOT NULL DEFAULT ''; PRAGMA user_version=3",
      );
      db.prepare("INSERT INTO schema_migrations VALUES (3, ?)").run(now());
    });
  if (schema < 4)
    transaction(() => {
      db.exec("CREATE TABLE attempt_diffs (run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE, data TEXT NOT NULL) STRICT; PRAGMA user_version=4");
      db.prepare("INSERT INTO schema_migrations VALUES (4, ?)").run(now());
    });
  if (schema < 5)
    transaction(() => {
      // Messages from the user to the agent, each about an anchor. Append-only: the app never updates a body or deletes a row
      // (only `state`, `sent_run_id` and `sent_attempt` change, once, when an attempt takes the message).
      db.exec(`
        CREATE TABLE steering_messages (
          sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, task_id TEXT NOT NULL REFERENCES tasks(id),
          run_id TEXT REFERENCES runs(id), created_at TEXT NOT NULL, author TEXT NOT NULL CHECK(author IN ('user')),
          body TEXT NOT NULL, anchor TEXT, state TEXT NOT NULL CHECK(state IN ('next_attempt','sent')),
          sent_run_id TEXT REFERENCES runs(id), sent_attempt INTEGER
        ) STRICT;
        CREATE INDEX steering_messages_task ON steering_messages(task_id, sequence);
        PRAGMA user_version=5;
      `);
      db.prepare("INSERT INTO schema_migrations VALUES (5, ?)").run(now());
    });
  if (schema < 6)
    transaction(() => {
      // Live delivery: a message can now be written to the running agent (`delivered`) and can be answered by it (`answered`).
      // SQLite cannot change a CHECK in place, so the table is rebuilt with the same rows. The body and anchor are copied
      // as they were and never updated; only the state and the delivery columns change, once each, as the message moves on.
      db.exec(`
        CREATE TABLE steering_messages_v6 (
          sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, task_id TEXT NOT NULL REFERENCES tasks(id),
          run_id TEXT REFERENCES runs(id), created_at TEXT NOT NULL, author TEXT NOT NULL CHECK(author IN ('user')),
          body TEXT NOT NULL, anchor TEXT, state TEXT NOT NULL CHECK(state IN ('next_attempt','delivered','answered','sent')),
          sent_run_id TEXT REFERENCES runs(id), sent_attempt INTEGER,
          delivered_run_id TEXT REFERENCES runs(id), delivered_attempt INTEGER, delivered_at TEXT,
          answered_at TEXT, reply TEXT, untaken_at TEXT
        ) STRICT;
        INSERT INTO steering_messages_v6 (sequence, id, task_id, run_id, created_at, author, body, anchor, state, sent_run_id, sent_attempt)
          SELECT sequence, id, task_id, run_id, created_at, author, body, anchor, state, sent_run_id, sent_attempt FROM steering_messages;
        DROP TABLE steering_messages;
        ALTER TABLE steering_messages_v6 RENAME TO steering_messages;
        CREATE INDEX steering_messages_task ON steering_messages(task_id, sequence);
        PRAGMA user_version=6;
      `);
      db.prepare("INSERT INTO schema_migrations VALUES (6, ?)").run(now());
    });
  transaction(() => {
    db.prepare(
      "INSERT INTO repositories VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, root=excluded.root, updated_at=excluded.updated_at",
    ).run(repository.id, repository.identity, repository.name, repository.root, now());
    const lease = db.prepare("SELECT * FROM leases WHERE repository_id = ?").get(repository.id);
    if (lease) {
      let alive = true;
      try {
        process.kill(Number(lease.pid), 0);
      } catch (error) {
        alive = /** @type {NodeJS.ErrnoException} */ (error).code !== "ESRCH";
      }
      if (alive) fail("This repository already has a task service using this data directory. Reuse that server or choose another data directory.", 409);
    }
    db.prepare(
      "INSERT INTO leases VALUES (?, ?, ?, ?) ON CONFLICT(repository_id) DO UPDATE SET owner=excluded.owner, pid=excluded.pid, heartbeat=excluded.heartbeat",
    ).run(repository.id, owner, pid, Date.now());
    const interrupted = db
      .prepare("SELECT runs.id, runs.task_id FROM runs JOIN tasks ON tasks.id=runs.task_id WHERE tasks.repository_id=? AND runs.status IN ('queued','running')")
      .all(repository.id);
    for (const run of interrupted) {
      db.prepare("UPDATE runs SET status='interrupted', ended_at=? WHERE id=?").run(now(), run.id);
      changeState(String(run.task_id), "blocked", "The previous attempt was interrupted. Inspect its worktree before starting another attempt.");
      event(String(run.task_id), String(run.id), "interrupted", { reason: "Task service restarted; no process was relaunched." });
    }
  });
  heartbeat = setInterval(() => {
    try {
      db.prepare("UPDATE leases SET heartbeat=? WHERE repository_id=? AND owner=?").run(Date.now(), repository.id, owner);
      heartbeatFailed = false;
    } catch {
      heartbeatFailed = true;
    }
  }, 5000);
  heartbeat.unref();
  initialized = true;
  return { sqlite: version(), journal: journal(), repository, durable: filename !== ":memory:" };
}

function version() {
  return String(db.prepare("SELECT sqlite_version() AS version").get()?.version);
}
function journal() {
  return String(db.prepare("PRAGMA journal_mode").get()?.journal_mode);
}

/** @param {string} taskId @param {string} body @param {unknown} attachments */
function saveUserMessage(taskId, body, attachments, runId = /** @type {string|null} */ (null)) {
  const images = validateAttachments(attachments);
  const count = Number(db.prepare("SELECT COUNT(*) AS count FROM task_images WHERE task_id=?").get(taskId)?.count);
  if (count + images.length > fileLimit) fail("Attach up to four files per task.");
  const messageId = uuid();
  db.prepare("INSERT INTO messages (id, task_id, role, body, created_at, run_id) VALUES (?, ?, 'user', ?, ?, ?)").run(messageId, taskId, body, now(), runId);
  if (!images.length) return;
  const insert = db.prepare(
    "INSERT INTO task_images (id, task_id, message_id, name, media_type, bytes, data, reference, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  for (const image of images) insert.run(uuid(), taskId, messageId, image.name, image.type, image.bytes, image.data, image.text, image.note);
}

/** @param {string} request */
function defaultTaskTitle(request) {
  const firstLine = request.split("\n")[0].trim();
  const sentence = firstLine.split(/[.!?](?:\s|$)/, 1)[0] || firstLine;
  const purpose = sentence.match(
    /^(?:update|change|modify) .+? to ((?:add|allow|display|format|handle|include|remove|return|show|support|use|validate) .+)$/i,
  )?.[1];
  const title = purpose ? purpose[0].toUpperCase() + purpose.slice(1) : sentence;
  if (title.length <= 54) return title;
  const prefix = title.slice(0, 53);
  return (prefix.replace(/\s+\S*$/, "") || prefix) + "…";
}

/** @type {Record<string, (input: any) => any>} */
const methods = {
  initialize,
  createTask(input) {
    return mutation({ ...input, operation: "createTask" }, () => {
      const request = text(input.request, 16000, "request");
      const title = text(input.title ?? defaultTaskTitle(request), 160, "title");
      const criteria = input.criteria === undefined ? [] : criteriaList(input.criteria);
      const id = `task_${uuid()}`;
      const at = now();
      db.prepare("INSERT INTO tasks (id, repository_id, title, request, criteria, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'draft', ?, ?)").run(
        id,
        repository.id,
        title,
        request,
        JSON.stringify(criteria),
        at,
        at,
      );
      saveUserMessage(id, request, input.attachments);
      event(id, null, "task-created", criteria.length ? { title, criteria } : { title });
      return detail(id);
    });
  },
  projectActivity(input) {
    const query = db.prepare(`SELECT t.title, t.state, l.heartbeat, r.purpose,
      CASE WHEN t.state='review' AND json_extract(c.evidence,'$.revision')=t.revision
        THEN CASE WHEN c.verdict='unknown' AND r.owner=l.owner THEN 1
                  WHEN c.verdict!='passed' THEN -1 ELSE 0 END ELSE 0 END AS checking
      FROM tasks t LEFT JOIN leases l ON l.repository_id=t.repository_id
      LEFT JOIN runs r ON r.id=(SELECT id FROM runs WHERE task_id=t.id ORDER BY attempt DESC LIMIT 1)
      LEFT JOIN checks c ON c.id=(SELECT id FROM checks WHERE run_id=r.id ORDER BY rowid DESC LIMIT 1)
      WHERE t.repository_id=? AND t.archived_at IS NULL
      ORDER BY (checking=1) DESC, t.state='running' DESC, t.updated_at DESC LIMIT 1`);
    return input.ids.map((/** @type {string} */ id) => {
      const row = query.get(id);
      if (!row) return null;
      const phase =
        row.checking === 1 ? "checking" : row.checking === -1 ? "blocked" : row.state === "running" && row.purpose === "context" ? "preparing" : row.state;
      const interrupted = ["running", "preparing", "checking"].includes(String(phase)) && Date.now() - Number(row.heartbeat) > 30000;
      return { title: maskSecrets(String(row.title)), state: interrupted ? "blocked" : phase };
    });
  },
  listTasks(input) {
    const limit = Math.min(200, Math.max(1, Number(input.limit) || 100));
    const offset = Number(input.offset ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0) fail("offset must be a non-negative integer");
    const rows = db
      .prepare("SELECT * FROM tasks WHERE repository_id=? AND (archived_at IS NULL OR ?=1) ORDER BY updated_at DESC, id LIMIT ? OFFSET ?")
      .all(repository.id, input.archived ? 1 : 0, limit + 1, offset);
    return { tasks: rows.slice(0, limit).map(taskView), nextOffset: rows.length > limit ? offset + limit : null, cursor: cursor() };
  },
  approveHandoff(input) {
    return mutation({ ...input, operation: "approveHandoff" }, () => {
      const task = editable(input);
      if (task.archived_at || !["review", "done"].includes(task.state)) fail("Review the task before approving a PR handoff.", 409);
      saveUserMessage(task.id, text(input.body, 100, "approval"), []);
      event(task.id, null, "draft-pr-approved", { revision: task.revision });
      db.prepare("UPDATE tasks SET version=version+1, updated_at=? WHERE id=?").run(now(), task.id);
      return detail(task.id);
    });
  },
  recordPrStatus(input) {
    const saved = detail(input.taskId);
    if (saved.linkedPr?.url === input.url && !(saved.linkedPr.attemptedAt > input.status.attemptedAt)) {
      const prior = saved.linkedPr;
      event(input.taskId, null, "pr-status", {
        url: input.url,
        repository: prior.repository,
        number: prior.number,
        state: prior.state,
        isDraft: prior.isDraft,
        mergedAt: prior.mergedAt,
        checkedAt: prior.checkedAt,
        headRefOid: prior.headRefOid,
        publishedAtRefresh: prior.publishedAtRefresh,
        error: null,
        ...input.status,
      });
    }
    return detail(input.taskId);
  },
  recordBase(input) {
    event(input.taskId, input.runId, "task-base", input.base);
  },
  recordDraftFailure(input) {
    event(input.taskId, input.runId, "draft-pr-failed", { error: input.error });
  },
  recordGate(input) {
    const saved = detail(input.taskId);
    if (saved.task.version !== input.version || saved.runs.at(-1)?.id !== input.runId) fail("The task changed during gate evaluation.", 409);
    const id = input.eventId;
    if (!db.prepare("SELECT 1 FROM events WHERE id=?").get(id)) event(input.taskId, input.runId, "solumbe-gate", input.evidence, id);
  },
  recordDraft(input) {
    return transaction(() => {
      const saved = detail(input.taskId);
      if (
        saved.draftPr?.url === input.draft.url &&
        saved.draftPr?.commit === input.draft.commit &&
        saved.draftPr?.fingerprint === input.draft.fingerprint &&
        !saved.draftError
      )
        return saved;
      event(input.taskId, input.runId, "draft-pr-opened", input.draft);
      return detail(input.taskId);
    });
  },
  getTask(input) {
    const taskId = input.taskId;
    const saved = detail(taskId);
    // The desktop handoff writes the receiving task's identity in its creation receipt.
    const dependencies = db
      .prepare(
        `
    SELECT DISTINCT t.id, t.title, t.state, t.request, t.criteria, repo.name AS project
    FROM runs r JOIN mutations m ON m.id = 'handoff-' || r.id
    JOIN tasks t ON t.id = json_extract(m.result, '$.task.id') AND t.repository_id = m.repository_id
    JOIN repositories repo ON repo.id = t.repository_id
    WHERE r.task_id = ? AND t.repository_id != ?
  `,
      )
      .all(taskId, repository.id)
      .map((row) => ({ ...row, criteria: JSON.parse(String(row.criteria)) }));
    return {
      ...saved,
      dependencies,
      prState: saved.linkedPr?.state ?? null,
      mergedAt: saved.linkedPr?.mergedAt ?? null,
    };
  },
  taskFile(input) {
    const task = taskRow(input.taskId);
    const image = db
      .prepare("SELECT media_type AS type, reference, length(reference)>0 AS readable, data FROM task_images WHERE task_id=? AND id=?")
      .get(task.id, input.fileId);
    if (!image) fail("File not found", 404);
    return image;
  },
  taskFiles(input) {
    const task = taskRow(input.taskId);
    return db
      .prepare("SELECT id, name, media_type AS type, reference, length(reference)>0 AS readable, data FROM task_images WHERE task_id=? ORDER BY rowid")
      .all(task.id)
      .filter((image) => input.fileIds.includes(image.id));
  },
  removeFromActive(input) {
    return mutation({ ...input, operation: "removeFromActive" }, () => {
      const task = editable(input);
      if (task.state === "running") fail("Stop the agent or wait for context preparation to finish first.", 409);
      if (input.action === "end") {
        if (task.archived_at) fail("This task is already archived.", 409);
        if (!["Dead end", "Duplicate", "Abandoned"].includes(input.reason)) fail("Choose a reason to end this task.");
        const at = now();
        db.prepare("UPDATE tasks SET archived_at=?, updated_at=?, version=version+1 WHERE id=?").run(at, at, task.id);
        db.prepare("INSERT INTO messages (id, task_id, role, body, created_at) VALUES (?, ?, 'system', ?, ?)").run(
          uuid(),
          task.id,
          `Task ended: ${input.reason}.`,
          at,
        );
        event(task.id, null, "task-ended", { reason: input.reason });
        return detail(task.id);
      }
      if (input.action !== "delete") fail("Unknown task action");
      for (const table of ["task_images", "artifacts", "checks", "events", "steering_messages", "messages", "runs"]) {
        db.prepare(`DELETE FROM ${table} WHERE task_id=?`).run(task.id);
      }
      db.prepare("UPDATE mutations SET result=? WHERE repository_id=? AND json_extract(result,'$.task.id')=?").run(
        JSON.stringify({ removed: true }),
        repository.id,
        task.id,
      );
      db.prepare("DELETE FROM tasks WHERE id=? AND repository_id=?").run(task.id, repository.id);
      event(null, null, "task-deleted", { taskId: task.id });
      return { deletedId: task.id };
    });
  },
  updateTask(input) {
    return mutation({ ...input, operation: "updateTask" }, () => {
      const task = editable(input);
      if (input.state !== undefined) fail("Task state is managed by workflow actions, not direct updates");
      if (input.title !== undefined) db.prepare("UPDATE tasks SET title=? WHERE id=?").run(text(input.title, 160, "title"), task.id);
      if (input.archived !== undefined) {
        if (typeof input.archived !== "boolean") fail("archived must be true or false");
        if (task.state === "running") fail("Stop the active attempt before archiving the task", 409);
        db.prepare("UPDATE tasks SET archived_at=? WHERE id=?").run(input.archived ? now() : null, task.id);
      }
      if (input.criteria !== undefined) {
        const criteria = criteriaList(input.criteria);
        if (task.blocked_reason?.startsWith("Decision needed: ")) fail("Answer the pending decision before changing criteria", 409);
        if (task.state === "running") fail("Wait for the active attempt before changing its acceptance criteria", 409);
        db.prepare("UPDATE tasks SET criteria=?, revision=revision+1, state='draft', blocked_reason=NULL WHERE id=?").run(JSON.stringify(criteria), task.id);
      }
      db.prepare("UPDATE tasks SET version=version+1, updated_at=? WHERE id=?").run(now(), task.id);
      event(task.id, null, "task-updated", { title: input.title, archived: input.archived, criteria: input.criteria });
      return detail(task.id);
    });
  },
  addMessage(input) {
    return mutation({ ...input, operation: "addMessage" }, () => {
      const task = editable(input);
      if (task.archived_at) fail("Restore the task before adding instructions", 409);
      const body = text(input.body, 16000, "message");
      const pending =
        task.blocked_reason?.startsWith("Decision needed: ") &&
        db.prepare("SELECT id,input FROM runs WHERE task_id=? ORDER BY attempt DESC LIMIT 1").get(task.id);
      if (input.decisionRunId && input.decisionRunId !== pending?.id) fail("This decision is no longer pending", 409);
      if (pending && JSON.parse(String(pending.input)).decisionMode === "decision-first" && input.decisionRunId !== pending.id)
        fail("Submit an explicit answer to the pending decision", 409);
      saveUserMessage(task.id, body, input.attachments, pending ? String(pending.id) : null);
      db.prepare(
        "UPDATE tasks SET revision=revision+1, version=version+1, updated_at=?, state=CASE WHEN state='running' THEN 'running' ELSE 'draft' END, blocked_reason=NULL WHERE id=?",
      ).run(now(), task.id);
      event(task.id, null, "message-added", { role: "user", body, queued: task.state === "running" });
      return detail(task.id);
    });
  },
  steering(input) {
    taskRow(input.taskId);
    return { steering: steeringFor(input.taskId) };
  },
  addSteering(input) {
    return transaction(() => {
      const task = taskRow(input.taskId);
      if (task.archived_at) fail("Restore the task before sending the agent a message", 409);
      const body = text(input.body, STEERING_TEXT_MAX, "message");
      const anchor = validateAnchor(input.anchor);
      const pending = db
        .prepare("SELECT COUNT(*) AS count, COALESCE(SUM(length(body)),0) AS chars FROM steering_messages WHERE task_id=? AND state='next_attempt'")
        .get(task.id);
      if (Number(pending?.count) >= PENDING_MAX || Number(pending?.chars) + body.length > PENDING_CHARS_MAX)
        fail("Too many messages are waiting for the next attempt. Start the attempt, or combine them into one message.", 409);
      const active = db.prepare("SELECT id FROM runs WHERE task_id=? AND status IN ('queued','running') ORDER BY attempt DESC LIMIT 1").get(task.id);
      const id = uuid();
      db.prepare(
        "INSERT INTO steering_messages (id, task_id, run_id, created_at, author, body, anchor, state) VALUES (?, ?, ?, ?, 'user', ?, ?, 'next_attempt')",
      ).run(id, task.id, active ? String(active.id) : null, now(), body, anchor ? JSON.stringify(anchor) : null);
      // The stage log keeps every message with who sent it and when.
      event(task.id, active ? String(active.id) : null, "steering-message", { id, author: "user", body, anchor });
      return { message: steeringFor(task.id).find((/** @type {any} */ message) => message.id === id), steering: steeringFor(task.id) };
    });
  },
  markSteeringDelivered(input) {
    return transaction(() => {
      const found = db.prepare("SELECT id, attempt FROM runs WHERE id=? AND task_id=?").get(input.runId, input.taskId);
      if (!found) fail("Attempt not found", 404);
      const attempt = attemptNumber(input.taskId, Number(/** @type {any} */ (found).attempt));
      const changed = db
        .prepare(
          "UPDATE steering_messages SET state='delivered', delivered_run_id=?, delivered_attempt=?, delivered_at=? WHERE id=? AND task_id=? AND state='next_attempt'",
        )
        .run(input.runId, attempt, now(), input.id, input.taskId).changes;
      // The stage log records every change of state, beside the agent's own events.
      if (changed) event(input.taskId, String(input.runId), "steering-delivered", { id: input.id, attempt });
      return { delivered: Number(changed), steering: steeringFor(input.taskId) };
    });
  },
  markSteeringUntaken(input) {
    return transaction(() => {
      // The agent ended before it read the message, so it was not delivered after all: it goes into the next attempt.
      const changed = db
        .prepare(
          "UPDATE steering_messages SET state='next_attempt', delivered_run_id=NULL, delivered_attempt=NULL, delivered_at=NULL, untaken_at=? WHERE id=? AND task_id=? AND state='delivered'",
        )
        .run(now(), input.id, input.taskId).changes;
      if (changed) event(input.taskId, input.runId ? String(input.runId) : null, "steering-untaken", { id: input.id });
      return { untaken: Number(changed), steering: steeringFor(input.taskId) };
    });
  },
  markSteeringAnswered(input) {
    return transaction(() => {
      const reply = typeof input.reply === "string" ? maskSecrets(input.reply).slice(0, STEERING_REPLY_MAX) : "";
      const changed = db
        .prepare("UPDATE steering_messages SET state='answered', answered_at=?, reply=? WHERE id=? AND task_id=? AND state='delivered'")
        .run(now(), reply, input.id, input.taskId).changes;
      if (changed) event(input.taskId, input.runId ? String(input.runId) : null, "steering-answered", { id: input.id, reply });
      return { answered: Number(changed), steering: steeringFor(input.taskId) };
    });
  },
  markSteeringSent(input) {
    return transaction(() => {
      const found = db.prepare("SELECT id, attempt FROM runs WHERE id=? AND task_id=?").get(input.runId, input.taskId);
      if (!found) fail("Attempt not found", 404);
      const ordinal = attemptNumber(input.taskId, Number(/** @type {any} */ (found).attempt));
      const run = /** @type {any} */ ({ ...found, attempt: ordinal });
      if (!Array.isArray(input.ids) || input.ids.some((/** @type {unknown} */ id) => typeof id !== "string")) fail("ids must be message ids");
      const mark = db.prepare("UPDATE steering_messages SET state='sent', sent_run_id=?, sent_attempt=? WHERE id=? AND task_id=? AND state='next_attempt'");
      let sent = 0;
      for (const id of input.ids) sent += Number(mark.run(run.id, run.attempt, id, input.taskId).changes);
      if (sent) event(input.taskId, String(run.id), "steering-sent", { ids: input.ids, attempt: run.attempt });
      return { sent, attempt: run.attempt };
    });
  },
  beginRun(input) {
    return mutation({ ...input, operation: "beginRun" }, () => {
      const task = editable(input);
      if (task.archived_at || task.state === "running") fail("This task cannot start another attempt yet", 409);
      if (task.state === "blocked" && task.blocked_reason?.startsWith("Decision needed: ")) fail("Answer the pending decision in task instructions first", 409);
      if (!["context", "execution"].includes(input.purpose)) fail("Unknown attempt purpose");
      if (input.purpose === "execution" && !input.input?.fromComposer && !JSON.parse(task.criteria).length)
        fail("Define acceptance criteria before starting an agent", 409);
      if (input.purpose === "execution" && task.state !== "ready") fail("Prepare current context before starting an agent", 409);
      const attempt = Number(db.prepare("SELECT COALESCE(MAX(attempt), 0)+1 AS next FROM runs WHERE task_id=?").get(task.id)?.next);
      db.prepare("INSERT INTO runs (id, task_id, attempt, purpose, status, owner, input, created_at) VALUES (?, ?, ?, ?, 'queued', ?, ?, ?)").run(
        input.runId,
        task.id,
        attempt,
        input.purpose,
        owner,
        JSON.stringify({ ...input.input, revision: task.revision }),
        now(),
      );
      changeState(task.id, "running");
      event(task.id, input.runId, "attempt-queued", { attempt, purpose: input.purpose });
      return detail(task.id);
    });
  },
  attemptDiff(input) {
    const task = taskRow(input.taskId);
    const row = db.prepare("SELECT d.data FROM attempt_diffs d JOIN runs r ON r.id=d.run_id WHERE r.task_id=? AND d.run_id=?").get(task.id, input.runId);
    return row ? JSON.parse(String(row.data)) : { files: [], unavailable: true };
  },
  recordStage(input) {
    return transaction(() => {
      const previous = db.prepare("SELECT sequence FROM events WHERE id=?").get(input.eventId);
      if (previous) return { cursor: Number(previous.sequence), duplicate: true };
      const run = /** @type {any} */ (
        db
          .prepare("SELECT runs.*, tasks.repository_id FROM runs JOIN tasks ON tasks.id=runs.task_id WHERE runs.id=? AND tasks.repository_id=?")
          .get(input.stage.id, repository.id)
      );
      if (!run || run.owner !== owner) fail("Attempt is not owned by this task service", 409);
      const stage = input.stage;
      if (stage.stage === "agent") {
        const phase = stage.data.phase;
        if (["done", "failed", "cancelled"].includes(phase)) {
          const status = phase === "done" ? "succeeded" : phase;
          const task = taskRow(run.task_id);
          const attemptInput = JSON.parse(run.input);
          const changed = task.revision !== attemptInput.revision;
          const decision =
            phase === "done" && attemptInput.decisionMode && String(stage.data.result ?? "").match(/(?:^|\n)(Decision needed: [^\n]+)\s*$/i)?.[1];
          // The user asked for a plan and no edits: the plan is ready, and nothing more happens until they say so.
          const planned = phase === "done" && (attemptInput.planOnly || stage.data.planOnly);
          const question = planned
            ? PLAN_ONLY_QUESTION
            : decision
              ? decision.slice("Decision needed: ".length)
              : // A Pair-mode run that stopped because nobody answered its decision: the same "Decision needed" state, so the user's
                // answer starts a new attempt that carries it.
                typeof stage.data.waitingDecision === "string" && stage.data.waitingDecision
                ? stage.data.waitingDecision.slice(0, 1000)
                : phase === "done" && attemptInput.decisionMode === "decision-first"
                  ? "Which behaviour should the implementation use?"
                  : null;
          if (input.attemptDiff) db.prepare("INSERT INTO attempt_diffs VALUES (?, ?)").run(run.id, JSON.stringify(input.attemptDiff));
          const outcome = question ? { ...stage.data, decisionQuestion: question } : stage.data;
          db.prepare("UPDATE runs SET status=?, outcome=?, ended_at=? WHERE id=?").run(status, JSON.stringify(outcome), now(), run.id);
          changeState(
            run.task_id,
            question ? "blocked" : changed ? "draft" : phase === "done" ? "review" : phase === "cancelled" ? "cancelled" : "blocked",
            question ? "Decision needed: " + question : phase === "failed" ? (stage.data.error ?? "Agent failed") : null,
          );
          if (stage.data.result)
            db.prepare("INSERT INTO messages (id, task_id, role, body, run_id, created_at) VALUES (?, ?, 'assistant', ?, ?, ?)").run(
              uuid(),
              run.task_id,
              String(stage.data.result).slice(0, 100000),
              run.id,
              now(),
            );
        } else db.prepare("UPDATE runs SET status='running', outcome=? WHERE id=?").run(JSON.stringify(stage.data), run.id);
      } else if (stage.stage === "received") db.prepare("UPDATE runs SET status='running' WHERE id=?").run(run.id);
      const position = event(run.task_id, run.id, "stage", stage, input.eventId);
      return { cursor: position, reviewTaskId: stage.stage === "agent" && stage.data.phase === "done" ? run.task_id : null };
    });
  },
  finishContext(input) {
    return transaction(() => {
      const task = taskRow(input.taskId);
      const run = /** @type {any} */ (db.prepare("SELECT * FROM runs WHERE id=? AND task_id=? AND owner=?").get(input.runId, task.id, owner));
      if (!run) fail("Attempt not found", 404);
      const changed = task.revision !== JSON.parse(run.input).revision;
      db.prepare("UPDATE runs SET status=?, context=?, outcome=?, ended_at=? WHERE id=?").run(
        input.error ? "failed" : "succeeded",
        JSON.stringify(input.context ?? {}),
        JSON.stringify({ error: input.error ?? null }),
        now(),
        run.id,
      );
      const state = changed ? "draft" : input.error ? "blocked" : "ready";
      changeState(task.id, state, input.error ?? null);
      event(task.id, run.id, "context-finished", { ready: state === "ready", error: input.error ?? null });
      return detail(task.id);
    });
  },
  composerLaunchFailed(input) {
    return transaction(() => {
      const task = taskRow(input.taskId);
      if (task.version !== input.version || task.state !== "ready") return;
      changeState(task.id, "blocked", input.error);
      event(task.id, null, "launch-failed", { error: input.error });
    });
  },
  failRun(input) {
    return transaction(() => {
      const task = taskRow(input.taskId);
      db.prepare("UPDATE runs SET status='failed', outcome=?, ended_at=? WHERE id=? AND task_id=? AND owner=?").run(
        JSON.stringify({ error: input.error }),
        now(),
        input.runId,
        task.id,
        owner,
      );
      changeState(task.id, "blocked", String(input.error));
      event(task.id, input.runId, "attempt-failed", { error: input.error });
      return detail(task.id);
    });
  },
  linkCriterion(input) {
    return mutation({ ...input, operation: "linkCriterion" }, () => {
      const task = editable(input);
      const saved = detail(task.id);
      const run = saved.runs.at(-1);
      if (task.archived_at || task.state !== "review" || run?.purpose !== "execution" || input.runId !== run.id)
        return fail("Refresh the current review before linking evidence.", 409);
      const { criterion, commandIndex } = input;
      if (!Number.isInteger(criterion) || criterion < 0 || criterion >= saved.task.criteria.length) fail("Unknown acceptance criterion.");
      const commands = run.input.context?.commands ?? [];
      if (commandIndex !== null && (!Number.isInteger(commandIndex) || commandIndex < 0 || commandIndex >= commands.length))
        fail("Choose a captured project check.");
      const links = saved.criterionLinks;
      if (commandIndex === null) delete links[criterion];
      else links[criterion] = commandIndex;
      event(task.id, input.runId, "criterion-links", links);
      changeState(task.id, task.state);
      return detail(task.id);
    });
  },
  beginChecks(input) {
    return mutation({ ...input, operation: "beginChecks" }, () => {
      const task = editable(input);
      if (task.archived_at || task.state !== "review") fail("Review the finished attempt before running checks", 409);
      const run = detail(task.id).runs.at(-1);
      if (!run || run.id !== input.runId || run.purpose !== "execution") fail("Check attempt is no longer current", 409);
      if (JSON.stringify(input.commands) !== JSON.stringify(run?.input.context?.commands)) fail("Check commands do not match the attempt", 409);
      const provenance = input.provenance
        ? { ...input.provenance, taskId: task.id, runId: run?.id, attempt: run?.attempt, revision: task.revision, snapshot: input.digest }
        : null;
      db.prepare("INSERT INTO checks VALUES (?,?,?,?,?,?,?,?)").run(
        input.id,
        task.id,
        input.runId,
        "project",
        "unknown",
        input.digest,
        JSON.stringify({ commands: input.commands, revision: task.revision, provenance }),
        now(),
      );
      changeState(task.id, "review");
      event(task.id, input.runId, "checks-started", { id: input.id, commands: input.commands });
      return detail(task.id);
    });
  },
  finishChecks(input) {
    return transaction(() => {
      const task = taskRow(input.taskId);
      const saved = detail(task.id);
      const check = db.prepare("SELECT * FROM checks WHERE id=? AND task_id=?").get(input.id, task.id);
      if (!check || check.run_id !== input.runId) fail("Check attempt does not match", 409);
      if (!check) return;
      const previous = JSON.parse(String(check.evidence));
      if (check.verdict !== "unknown" || previous.results || previous.provenance?.endedAt) fail("Check is already finished", 409);
      const evidence = {
        ...previous,
        results: input.evidence.results,
        snapshotAfter: input.evidence.snapshotAfter,
        provenance: previous.provenance ? { ...previous.provenance, endedAt: now() } : null,
      };
      let verdict = input.verdict;
      if (saved.runs.at(-1)?.id !== check.run_id || previous.revision !== task.revision || task.state !== "review") verdict = "stale";
      else if (verdict === "passed" && !verifiedCheck({ ...check, evidence })) verdict = "unverified";
      if (!["passed", "failed", "blocked", "incomplete", "stale", "unverified"].includes(verdict)) verdict = "unverified";
      const updated = db
        .prepare("UPDATE checks SET verdict=?, evidence=? WHERE id=? AND task_id=? AND verdict='unknown'")
        .run(verdict, JSON.stringify(evidence), input.id, task.id);
      if (!updated.changes) fail("Check is already finished", 409);
      changeState(task.id, task.state, task.blocked_reason);
      event(task.id, input.runId, "checks-finished", { id: input.id, verdict });
      return detail(task.id);
    });
  },
  decide(input) {
    return mutation({ ...input, operation: "decide" }, () => {
      const task = editable(input);
      if (task.archived_at) fail("Restore the task first", 409);
      if (input.action === "reopen" && task.state === "done") changeState(task.id, "draft");
      else if (input.action === "accept-analysis" && task.state === "ready") {
        const context = db.prepare("SELECT * FROM runs WHERE id=? AND task_id=? AND purpose='context' AND status='succeeded'").get(input.runId, task.id);
        if (
          !context ||
          JSON.parse(String(context.context)).snapshot?.digest !== input.digest ||
          db.prepare("SELECT 1 FROM runs WHERE task_id=? AND purpose='execution'").get(task.id)
        )
          fail("Prepare current analysis before accepting", 409);
        changeState(task.id, "done");
      } else if (input.action === "accept" && task.state === "review") {
        if (JSON.parse(task.criteria).some(requestsDraftPr) && detail(task.id).draftPr?.fingerprint !== input.digest)
          fail("Publish the current changes to the task’s draft PR before accepting.", 409);
        const check = db.prepare("SELECT * FROM checks WHERE task_id=? ORDER BY rowid DESC LIMIT 1").get(task.id);
        if (
          !check ||
          check.verdict !== "passed" ||
          !verifiedCheck({ ...check, evidence: JSON.parse(String(check.evidence)) }) ||
          check.fingerprint !== input.digest ||
          JSON.parse(String(check.evidence)).revision !== task.revision ||
          check.run_id !== input.runId
        )
          fail("Run passing project checks on the current changes before accepting", 409);
        changeState(task.id, "done");
      } else fail("This task is not ready for that decision", 409);
      event(task.id, input.runId ?? null, input.action === "reopen" ? "task-reopened" : "human-accepted", {
        criteria: JSON.parse(task.criteria),
        decision: input.action,
        fingerprint: input.digest,
      });
      return detail(task.id);
    });
  },
  events(input) {
    const after = Number(input.after ?? 0);
    const limit = Math.min(500, Math.max(1, Number(input.limit) || 100));
    if (!Number.isSafeInteger(after) || after < 0) fail("after must be a non-negative event cursor");
    if (input.taskId) taskRow(input.taskId);
    const rows = db
      .prepare("SELECT * FROM events WHERE repository_id=? AND sequence>? AND (? IS NULL OR task_id=?) ORDER BY sequence LIMIT ?")
      .all(repository.id, after, input.taskId ?? null, input.taskId ?? null, limit);
    return {
      events: rows.map((row) => ({
        id: row.id,
        sequence: row.sequence,
        taskId: row.task_id,
        runId: row.run_id,
        type: row.type,
        version: row.schema_version,
        createdAt: row.created_at,
        data: JSON.parse(String(row.payload)),
      })),
      cursor: rows.length ? Number(rows.at(-1)?.sequence) : after,
      latest: cursor(),
      reset: after > cursor(),
    };
  },
  settings(input) {
    if (input.values)
      transaction(() => {
        for (const [key, value] of Object.entries(input.values)) {
          if (key === "appearance" && !["system", "light", "dark"].includes(String(value))) fail("Unknown appearance");
          if (key === "online" && typeof value !== "boolean") fail("online must be true or false");
          if (!["appearance", "online"].includes(key)) fail("Unknown setting");
          db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, version=settings.version+1").run(
            key,
            JSON.stringify(value),
          );
        }
      });
    return Object.fromEntries(
      db
        .prepare("SELECT key, value FROM settings")
        .all()
        .map((row) => [String(row.key), JSON.parse(String(row.value))]),
    );
  },
  info() {
    return {
      ...initialize(),
      heartbeatFailed,
      cursor: cursor(),
      bytes:
        filename === ":memory:"
          ? 0
          : [filename, `${filename}-wal`, `${filename}-shm`].reduce((total, file) => total + (fs.existsSync(file) ? fs.statSync(file).size : 0), 0),
    };
  },
  backup(input) {
    if (filename === ":memory:") fail("This task store is in memory", 409);
    const backup = path.join(path.dirname(filename), `backup-${Date.now()}-${uuid()}.sqlite`);
    db.prepare("VACUUM INTO ?").run(backup);
    return { name: path.basename(backup), bytes: fs.statSync(backup).size, mutationId: input.mutationId ?? null };
  },
  importStages(input) {
    return transaction(() => {
      let imported = 0;
      for (const stage of input.events) {
        const key = crypto
          .createHash("sha256")
          .update(JSON.stringify([repository.id, stage]))
          .digest("hex");
        if (db.prepare("SELECT id FROM events WHERE id=?").get(key)) continue;
        event(null, null, "legacy-observation", stage, key);
        imported++;
      }
      return { imported, duplicates: input.events.length - imported };
    });
  },
  exportHistory() {
    if (filename === ":memory:") fail("History export requires a data directory", 409);
    const file = path.join(path.dirname(filename), `history-${uuid()}.jsonl`);
    const handle = fs.openSync(file, "wx", 0o600);
    const write = (/** @type {unknown} */ record) => fs.writeFileSync(handle, JSON.stringify(record) + "\n");
    try {
      db.exec("BEGIN");
      write({ format: "solumbe-canvas-history", version: 1, repository, cursor: cursor() });
      for (const table of ["tasks", "runs", "messages", "steering_messages", "task_images", "checks", "artifacts", "events"]) {
        const filter = ["tasks", "events"].includes(table) ? "repository_id=?" : "task_id IN (SELECT id FROM tasks WHERE repository_id=?)";
        for (const row of db.prepare(`SELECT * FROM ${table} WHERE ${filter} ORDER BY rowid`).iterate(repository.id)) write({ table, row });
      }
      for (const row of db
        .prepare("SELECT d.* FROM attempt_diffs d JOIN runs r ON r.id=d.run_id JOIN tasks t ON t.id=r.task_id WHERE t.repository_id=? ORDER BY d.rowid")
        .iterate(repository.id))
        write({ table: "attempt_diffs", row });
      fs.fsyncSync(handle);
      db.exec("COMMIT");
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      fs.closeSync(handle);
      fs.unlinkSync(file);
      throw error;
    }
    fs.closeSync(handle);
    return { file, bytes: fs.statSync(file).size };
  },
  close() {
    clearInterval(heartbeat);
    if (initialized) db.prepare("DELETE FROM leases WHERE repository_id=? AND owner=?").run(repository.id, owner);
    db.close();
    return { closed: true };
  },
};

parentPort?.on("message", ({ id, method, input }) => {
  try {
    if (method !== "initialize" && method !== "close") {
      if (!initialized) fail("Task store is not initialized", 503);
      const lease = db.prepare("SELECT owner FROM leases WHERE repository_id=?").get(repository.id);
      if (lease?.owner !== owner) fail("Task service lost its repository lease. Restart it before making changes.", 503);
    }
    const action = methods[method];
    if (!action) fail("Unknown storage operation");
    parentPort?.postMessage({ id, result: action(input) });
  } catch (error) {
    const problem = /** @type {any} */ (error);
    parentPort?.postMessage({ id, error: { message: String(problem.message ?? problem), status: problem.status ?? 503 } });
  }
});
