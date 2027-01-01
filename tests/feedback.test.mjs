// node --test tests/
import { test } from "node:test";
import assert from "node:assert/strict";
import { clean, onRequestPost, onRequestGet } from "../functions/api/feedback.js";

// a stand-in for the D1 binding that records what was written
function fakeDB(rows = []) {
  return {
    rows,
    prepare(sql) {
      const db = this;
      return {
        bind(...args) { this.args = args; return this; },
        async run() { db.rows.push(this.args); return { success: true }; },
        async all() { return { results: db.rows.map(a => ({ heard: a[1], correct: a[2] })) }; },
      };
    },
  };
}
const post = (body, origin = "https://pandan-hams.pages.dev") =>
  new Request("https://pandan-hams.pages.dev/api/feedback", {
    method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify(body),
  });

test("clean keeps the fields, trims and caps them", () => {
  const f = clean({ heard: "  واش ", correct: "وش", note: "x".repeat(5000), dialect: "ar-Gulf", extra: 1 });
  assert.equal(f.heard, "واش");
  assert.equal(f.correct, "وش");
  assert.equal(f.note.length, 1000);
  assert.equal(f.extra, undefined);
});

test("clean rejects feedback with neither a correction nor a note", () => {
  assert.equal(clean({ heard: "واش" }), null);
  assert.equal(clean({ heard: "واش", correct: "   " }), null);
});

test("POST stores one row", async () => {
  const DB = fakeDB();
  const res = await onRequestPost({ request: post({ heard: "واش", correct: "وش", dialect: "ar-Gulf" }), env: { DB } });
  assert.equal(res.status, 201);
  assert.equal(DB.rows.length, 1);
  assert.ok(DB.rows[0].includes("وش"));
});

test("POST from another site is refused", async () => {
  const DB = fakeDB();
  const res = await onRequestPost({ request: post({ correct: "وش" }, "https://evil.example"), env: { DB } });
  assert.equal(res.status, 403);
  assert.equal(DB.rows.length, 0);
});

test("POST with nothing useful is a 400", async () => {
  const res = await onRequestPost({ request: post({ heard: "واش" }), env: { DB: fakeDB() } });
  assert.equal(res.status, 400);
});

test("GET needs the reader key", async () => {
  const env = { DB: fakeDB([[0, "واش", "وش"]]), FEEDBACK_KEY: "k".repeat(32) };
  const no = await onRequestGet({ request: new Request("https://x/api/feedback?key=wrong"), env });
  assert.equal(no.status, 401);
  const yes = await onRequestGet({ request: new Request("https://x/api/feedback?key=" + "k".repeat(32)), env });
  assert.equal(yes.status, 200);
  assert.match(await yes.text(), /وش/);
});

test("GET is closed when no key is configured", async () => {
  const res = await onRequestGet({ request: new Request("https://x/api/feedback?key="), env: { DB: fakeDB() } });
  assert.equal(res.status, 401);
});

test("POST stores the engine", async () => {
  const db = fakeDB();
  const r = await onRequestPost({ request: post({ correct: "وش", engine: "tinydam 4t" }), env: { DB: db } });
  assert.equal(r.status, 201);
  assert.equal(db.rows[0][9], "tinydam 4t");
});
