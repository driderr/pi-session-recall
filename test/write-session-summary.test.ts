import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";
import {
  ensureSchema,
  sqliteAppendUnmergedFreshContent,
  writeSessionSummary,
} from "../summarizer.js";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");

function createDb(): any {
  const db = new Database(":memory:");
  ensureSchema(db);
  return db;
}

const PATH = "/test/session.jsonl";
const FIRST = "[Session Goal]\n- Build API";
const SECOND = "[Session Goal]\n- Add auth";

function row(db: any, path: string = PATH): any {
  return db
    .prepare(
      "SELECT version, summary, merge_count, last_fresh_hash, unmerged_fresh_content, last_merged_hash FROM session_summaries WHERE session_path = ?",
    )
    .get(path);
}

describe("writeSessionSummary", () => {
  let db: any;

  beforeEach(() => {
    db = createDb();
  });

  afterEach(() => {
    db.close();
  });

  it("inserts the first turn and sets unmerged_fresh_content to it", () => {
    expect(writeSessionSummary(db, PATH, FIRST)).toBe(true);
    const r = row(db);
    expect(r.version).toBe(1);
    expect(r.merge_count).toBe(1);
    expect(r.summary).toContain("Build API");
    expect(r.unmerged_fresh_content).toBe(FIRST);
  });

  it("accumulates unmerged_fresh_content across turns instead of replacing it", () => {
    writeSessionSummary(db, PATH, FIRST);
    writeSessionSummary(db, PATH, SECOND);
    const r = row(db);
    expect(r.version).toBe(2);
    expect(r.merge_count).toBe(2);
    expect(r.summary).toContain("Build API");
    expect(r.summary).toContain("Add auth");
    expect(r.unmerged_fresh_content).toBe(`${FIRST}\n---\n${SECOND}`);
  });

  it("keeps a correction marker appended between two turns", () => {
    writeSessionSummary(db, PATH, FIRST);
    // The turn-end correction capture appends its marker after the summary
    // save; the next turn's save must not wipe it.
    sqliteAppendUnmergedFreshContent(
      db,
      PATH,
      "@@CORR 2026-12-21T02:35:22Z@@ don't do that, use the other approach",
    );
    writeSessionSummary(db, PATH, SECOND);
    const r = row(db);
    expect(r.unmerged_fresh_content).toContain(
      "@@CORR 2026-12-21T02:35:22Z@@ don't do that, use the other approach",
    );
    expect(r.unmerged_fresh_content).toContain(FIRST);
    expect(r.unmerged_fresh_content).toContain(SECOND);
  });

  it("does not reset last_merged_hash on a summary save", () => {
    writeSessionSummary(db, PATH, FIRST);
    db.prepare("UPDATE session_summaries SET last_merged_hash = ? WHERE session_path = ?").run(
      "merged-hash",
      PATH,
    );
    writeSessionSummary(db, PATH, SECOND);
    expect(row(db).last_merged_hash).toBe("merged-hash");
  });

  it("dedups an identical fresh summary without touching the row", () => {
    writeSessionSummary(db, PATH, FIRST);
    expect(writeSessionSummary(db, PATH, FIRST)).toBe(false);
    const r = row(db);
    expect(r.version).toBe(1);
    expect(r.merge_count).toBe(1);
    expect(r.unmerged_fresh_content).toBe(FIRST);
  });
});
