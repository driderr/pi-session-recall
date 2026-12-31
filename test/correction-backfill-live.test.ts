// correction-backfill-live.test.ts — one-shot backfill of @@CORR markers
// that the turn-end capture missed (rate-limit discard, the INSERT OR REPLACE
// wipe, or any turn that never reached the capture). Reconstructs markers
// from session JSONL history via correctionMarkersFromSessionEntries and
// feeds them through the real fold engine (mergeSignalsIntoRowStore), which
// sweeps them into the correction stream and writes corrected_at rows.
//
// Commands:
//   CORRECTION_BACKFILL_DRY=1 npx vitest run correction-backfill-live
//     DRY rehearsal against a fresh VACUUM INTO copy — zero production
//     impact; asserts production main sha256 + rowstore state unchanged.
//   CORRECTION_BACKFILL_LIVE=1 npx vitest run correction-backfill-live
//     LIVE — takes a VACUUM INTO backup first, then runs against the
//     production DB. One-shot: consumed markers are cleared by the fold.
//
// Scope: session files modified within config.correctionMaxWindowDays
// (the display window — older corrections could never show), turns
// timestamped after the same cutoff, main sessions with a session_summaries
// row only, subagent sessions excluded, markers already present in a
// session's pending notes not duplicated. Marker timestamps are the user
// messages' own entry timestamps, so corrected_at lands in the right window.
import { describe, it, expect, vi } from "vitest";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as logger from "../logger.js";
import { mergeSignalsIntoRowStore } from "../rowstore.js";
import { ensureEmbedServer } from "../embeddings.js";
import { sqliteAppendUnmergedFreshContent, sqliteReadUnmergedSessionSummaries, pruneMergeQuarantine, buildMergeModelPair, waitForLlmEndpointReady, loadModelConfig, captureSessionModel, type PiModelLike } from "../summarizer.js";
import { loadConfigOnce, type SessionRecallConfig } from "../config.js";
import { SQLITE_PATH, isSubagentSession } from "../discoverer.js";
import { correctionMarkersFromSessionEntries } from "../index.js";
import { mockCompleteReset, mockCompleteSetDefault } from "@earendil-works/pi-ai"; // the recording mock (via the vitest alias)
import * as realPiAi from "../node_modules/@earendil-works/pi-ai/dist/index.js"; // the real SDK PAST the alias

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DAY_MS = 24 * 60 * 60 * 1000;

const sha256File = (p: string): string | null =>
  existsSync(p) ? createHash("sha256").update(readFileSync(p)).digest("hex") : null;

function walkJsonl(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walkJsonl(p, out);
    else if (e.name.endsWith(".jsonl")) out.push(p);
  }
  return out;
}

interface AppendedMarker {
  sessionPath: string;
  timestamp: string;
  text: string;
  markerLine: string;
}

/** Scan session files and append reconstructed markers to the target DB.
 *  The only write this function makes is sqliteAppendUnmergedFreshContent
 *  on sessions that already have a session_summaries row. */
function collectMarkers(db: any, config: SessionRecallConfig, cutoffMs: number) {
  const known = new Map<string, string | null>(
    (db.prepare("SELECT session_path, unmerged_fresh_content FROM session_summaries").all() as Array<{ session_path: string; unmerged_fresh_content: string | null }>)
      .map((r) => [r.session_path, r.unmerged_fresh_content]),
  );
  const root = join(homedir(), ".pi", "agent", "sessions");
  const files = walkJsonl(root).filter((p) => {
    try { return statSync(p).mtimeMs >= cutoffMs; } catch { return false; }
  });
  const appended: AppendedMarker[] = [];
  let skippedExisting = 0;
  let skippedUnknown = 0;
  let skippedSubagent = 0;
  for (const p of files) {
    if (isSubagentSession(p)) { skippedSubagent++; continue; }
    if (!known.has(p)) { skippedUnknown++; continue; }
    let entries: any[] = [];
    try {
      entries = readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    } catch { continue; }
    const candidates = correctionMarkersFromSessionEntries(entries, config.correctionMarkerFormat, cutoffMs);
    if (candidates.length === 0) continue;
    const existing = new Set((known.get(p) ?? "").split("\n"));
    for (const c of candidates) {
      if (existing.has(c.markerLine)) { skippedExisting++; continue; }
      sqliteAppendUnmergedFreshContent(db, p, c.markerLine);
      existing.add(c.markerLine);
      appended.push({ sessionPath: p, ...c });
    }
  }
  return { filesScanned: files.length, appended, skippedExisting, skippedUnknown, skippedSubagent };
}

/** Drain the target DB's unmerged backlog through the production engine.
 *  Accumulates CORROW outcome lines across ALL runs (the caller clears the
 *  shared `lines` array per run for transcript purposes, so outcomes are
 *  harvested here, not re-derived from the last run). */
async function runFoldLoop(db: any, config: SessionRecallConfig, lines: string[]) {
  let runs = 0;
  let signals = 0;
  let marked = 0;
  const corrOutcomes: string[] = [];
  const MAX_RUNS = 50;
  while (runs < MAX_RUNS) {
    runs++;
    lines.length = 0;
    const unmerged = sqliteReadUnmergedSessionSummaries(db);
    const { excludedPaths } = pruneMergeQuarantine(db, unmerged, Date.now());
    if (unmerged.filter((s) => !excludedPaths.includes(s.session_path)).length === 0) break;
    const res = await mergeSignalsIntoRowStore(db, config, { excludedPaths });
    signals += res.signalsProcessed;
    marked += res.sessionsMarkedMerged;
    for (const l of lines) if (l.startsWith("CORROW OUTCOME")) corrOutcomes.push(l);
    if (res.signalsProcessed === 0 && res.sessionsMarkedMerged === 0) break;
  }
  return { runs, signals, marked, corrOutcomes };
}

/** Seed the session-model capture from PI_PROVIDER / PI_MODEL (the model
 *  the launching Pi session is running), resolved against models.json for
 *  its baseUrl/api. Without this, a standalone vitest run has no capture
 *  and buildMergeModelPair falls back to the FIRST provider in models.json
 *  — a server nobody may be running (the 2026-10-22 fix-1 lesson). No-op
 *  when the env vars are absent or the pair is not in models.json. */
async function seedSessionModelFromEnv() {
  const providerName = process.env.PI_PROVIDER;
  const modelId = process.env.PI_MODEL;
  if (!providerName || !modelId) return;
  const config = loadModelConfig();
  const provider = config?.providers?.[providerName];
  const model = provider?.models?.find((m) => m.id === modelId);
  if (!provider || !model) return;
  const piModel: PiModelLike = {
    provider: providerName,
    id: model.id,
    name: model.name,
    api: provider.api,
    baseUrl: provider.baseUrl,
    apiKey: provider.apiKey,
    reasoning: Boolean(model.reasoning),
    input: model.input || ["text"],
    maxTokens: model.maxTokens,
    contextWindow: model.contextWindow,
    cost: model.cost,
  };
  await captureSessionModel({ model: piModel });
}

/** Fail fast when the chat endpoint the fold's model pair resolves to is
 *  down — the session-start fold skips in this state; running anyway burns
 *  50 extract-failed runs and strikes quarantine sentinels for nothing. */
async function requireLlmEndpointReady() {
  const pair = buildMergeModelPair();
  if (!pair) return;
  const ready = await waitForLlmEndpointReady(pair.modelObj.baseUrl);
  expect(ready, `chat endpoint unready at ${pair.modelObj.baseUrl} — start the model server and re-run`).toBe(true);
}

function corrRowCount(db: any): number {
  return (db.prepare("SELECT COUNT(*) AS c FROM long_term_rows WHERE corrected_at IS NOT NULL").get() as { c: number }).c;
}

function corrRowSamples(db: any): Array<{ id: number; item: string; corrected_at: string }> {
  return db.prepare(
    "SELECT id, item, corrected_at FROM long_term_rows WHERE corrected_at IS NOT NULL ORDER BY corrected_at DESC, id DESC LIMIT 10",
  ).all() as Array<{ id: number; item: string; corrected_at: string }>;
}

function setupForwarding() {
  mockCompleteReset();
  mockCompleteSetDefault(async (call: any) =>
    realPiAi.complete(call.model, { messages: call.messages }, call.options as never),
  );
}

function buildReport(title: string, mode: string, stats: {
  cutoffIso: string;
  filesScanned: number;
  appended: AppendedMarker[];
  skippedExisting: number;
  skippedUnknown: number;
  skippedSubagent: number;
  fold: { runs: number; signals: number; marked: number };
  corrRowsBefore: number;
  corrRowsAfter: number;
  samples: Array<{ id: number; item: string; corrected_at: string }>;
  corrOutcomes: string[];
  integrity: string[];
}): string {
  const lines: string[] = [];
  lines.push(`## ${title}`);
  lines.push(`mode=${mode}`);
  lines.push(`cutoff=${stats.cutoffIso} (correctionMaxWindowDays)`);
  lines.push(`files_scanned=${stats.filesScanned} skipped_subagent=${stats.skippedSubagent} skipped_no_row=${stats.skippedUnknown} skipped_existing_marker=${stats.skippedExisting}`);
  lines.push(`markers_appended=${stats.appended.length}`);
  for (const a of stats.appended) lines.push(`  ${a.timestamp} ${a.sessionPath.split(/[\\/]/).pop()} :: ${a.text.slice(0, 120)}`);
  lines.push(`fold_runs=${stats.fold.runs} signals_processed=${stats.fold.signals} sessions_marked=${stats.fold.marked}`);
  lines.push(`corrected_at_rows before=${stats.corrRowsBefore} after=${stats.corrRowsAfter}`);
  lines.push("CORROW outcomes:");
  if (stats.corrOutcomes.length) lines.push(...stats.corrOutcomes.map((l) => `  ${l}`));
  else lines.push("  (none)");
  lines.push("newest corrected_at rows:");
  if (stats.samples.length) lines.push(...stats.samples.map((s) => `  id=${s.id} corrected_at=${s.corrected_at} item="${s.item.slice(0, 120)}"`));
  else lines.push("  (none)");
  lines.push("production integrity:");
  lines.push(...stats.integrity.map((l) => `  ${l}`));
  return lines.join("\n") + "\n";
}

describe.runIf(process.env.CORRECTION_BACKFILL_DRY === "1")("correction-backfill — DRY rehearsal against the VACUUM INTO copy", () => {
  it("reconstructs markers on the copy only; production byte-untouched", { timeout: 14_400_000 }, async () => {
    const lines: string[] = [];
    const logSpy = vi.spyOn(logger, "log").mockImplementation((m) => lines.push(m));
    const consoleSpy = vi.spyOn(console, "log");
    let copyDb: any;
    try {
      const config = loadConfigOnce(REPO_ROOT);
      const cutoffMs = Date.now() - config.correctionMaxWindowDays * DAY_MS;
      const cutoffIso = new Date(cutoffMs).toISOString();
      const mainBefore = sha256File(SQLITE_PATH);
      const walBefore = existsSync(SQLITE_PATH + "-wal");
      const ro = new Database(SQLITE_PATH, { readonly: true });
      const rowsBefore = (ro.prepare("SELECT COUNT(*) AS c FROM long_term_rows").get() as { c: number }).c;
      const unmergedBefore = (ro.prepare("SELECT COUNT(*) AS c FROM session_summaries WHERE unmerged_fresh_content IS NOT NULL AND length(unmerged_fresh_content) > 0").get() as { c: number }).c;
      const corrBefore = corrRowCount(ro);
      ro.close();

      const status = await ensureEmbedServer(config);
      expect(status.status, `embed server not ready: ${status.reason ?? "no reason"}`).toBe("ready");

      const tmp = mkdtempSync(join(tmpdir(), "correction-backfill-dry-"));
      const copyPath = join(tmp, "copy.db");
      const roSnap = new Database(SQLITE_PATH, { readonly: true });
      roSnap.exec(`VACUUM INTO '${copyPath}'`);
      roSnap.close();
      copyDb = new Database(copyPath);

      const collected = collectMarkers(copyDb, config, cutoffMs);
      await seedSessionModelFromEnv();
      await requireLlmEndpointReady();
      setupForwarding();
      const fold = await runFoldLoop(copyDb, config, lines);
      const corrOutcomes = fold.corrOutcomes;
      const samples = corrRowSamples(copyDb);
      const corrAfter = corrRowCount(copyDb);
      copyDb.close();
      copyDb = undefined;

      const mainAfter = sha256File(SQLITE_PATH);
      const walAfter = existsSync(SQLITE_PATH + "-wal");
      const ro2 = new Database(SQLITE_PATH, { readonly: true });
      const rowsAfter = (ro2.prepare("SELECT COUNT(*) AS c FROM long_term_rows").get() as { c: number }).c;
      const unmergedAfter = (ro2.prepare("SELECT COUNT(*) AS c FROM session_summaries WHERE unmerged_fresh_content IS NOT NULL AND length(unmerged_fresh_content) > 0").get() as { c: number }).c;
      ro2.close();

      const report = buildReport("CORRECTION BACKFILL DRY REPORT", "dry", {
        cutoffIso,
        filesScanned: collected.filesScanned,
        appended: collected.appended,
        skippedExisting: collected.skippedExisting,
        skippedUnknown: collected.skippedUnknown,
        skippedSubagent: collected.skippedSubagent,
        fold,
        corrRowsBefore: corrBefore,
        corrRowsAfter: corrAfter,
        samples,
        corrOutcomes,
        integrity: [
          `main sha256 before=${mainBefore} after=${mainAfter} ${mainBefore === mainAfter ? "UNCHANGED" : "CHANGED"}`,
          `wal present before=${walBefore} after=${walAfter} (reported, not asserted)`,
          `long_term_rows before=${rowsBefore} after=${rowsAfter}`,
          `unmerged sessions before=${unmergedBefore} after=${unmergedAfter}`,
        ],
      });
      console.log(report);
      const reportPath = join(tmpdir(), "correction-backfill-dry-report.md");
      writeFileSync(reportPath, report);
      console.log(`report_file=${reportPath}`);

      expect(mainBefore, "production main file must exist").toBeTruthy();
      expect(mainAfter, "production main sha256 must be byte-identical after DRY").toBe(mainBefore);
      expect(rowsAfter, "production long_term_rows count must be unchanged").toBe(rowsBefore);
      expect(unmergedAfter, "production unmerged count must not be reduced by DRY").toBe(unmergedBefore);
      if (collected.appended.length > 0) {
        expect(corrOutcomes.length, "appended markers must produce CORROW outcomes (forwarding broken?)").toBeGreaterThan(0);
      }
    } finally {
      if (copyDb) { try { copyDb.close(); } catch { /* already closed */ } }
      logSpy.mockRestore();
      consoleSpy.mockRestore();
    }
  });
});

describe.runIf(process.env.CORRECTION_BACKFILL_LIVE === "1")("correction-backfill — LIVE against production (backup first)", () => {
  it("backs up, appends reconstructed markers, and folds them into corrected_at rows", { timeout: 14_400_000 }, async () => {
    const lines: string[] = [];
    const logSpy = vi.spyOn(logger, "log").mockImplementation((m) => lines.push(m));
    const consoleSpy = vi.spyOn(console, "log");
    let prodDb: any;
    try {
      const config = loadConfigOnce(REPO_ROOT);
      const cutoffMs = Date.now() - config.correctionMaxWindowDays * DAY_MS;
      const cutoffIso = new Date(cutoffMs).toISOString();

      const tmp = mkdtempSync(join(tmpdir(), "correction-backfill-live-"));
      const backupPath = join(tmp, `correction-backfill-backup-${Date.now()}.db`);
      const roSnap = new Database(SQLITE_PATH, { readonly: true });
      roSnap.exec(`VACUUM INTO '${backupPath}'`);
      roSnap.close();
      expect(existsSync(backupPath), "backup must exist before any write").toBe(true);

      const status = await ensureEmbedServer(config);
      expect(status.status, `embed server not ready: ${status.reason ?? "no reason"}`).toBe("ready");

      prodDb = new Database(SQLITE_PATH);
      const corrBefore = corrRowCount(prodDb);
      const collected = collectMarkers(prodDb, config, cutoffMs);
      await seedSessionModelFromEnv();
      await requireLlmEndpointReady();
      setupForwarding();
      const fold = await runFoldLoop(prodDb, config, lines);
      const corrOutcomes = fold.corrOutcomes;
      const samples = corrRowSamples(prodDb);
      const corrAfter = corrRowCount(prodDb);
      prodDb.close();
      prodDb = undefined;

      const report = buildReport("CORRECTION BACKFILL LIVE REPORT", "live", {
        cutoffIso,
        filesScanned: collected.filesScanned,
        appended: collected.appended,
        skippedExisting: collected.skippedExisting,
        skippedUnknown: collected.skippedUnknown,
        skippedSubagent: collected.skippedSubagent,
        fold,
        corrRowsBefore: corrBefore,
        corrRowsAfter: corrAfter,
        samples,
        corrOutcomes,
        integrity: [`backup=${backupPath}`, `production main sha256 after=${sha256File(SQLITE_PATH)}`],
      });
      console.log(report);
      const reportPath = join(tmpdir(), "correction-backfill-live-report.md");
      writeFileSync(reportPath, report);
      console.log(`report_file=${reportPath}`);
      console.log(`backup=${backupPath}`);

      if (collected.appended.length > 0) {
        expect(corrOutcomes.length, "appended markers must produce CORROW outcomes (forwarding broken?)").toBeGreaterThan(0);
      }
    } finally {
      if (prodDb) { try { prodDb.close(); } catch { /* already closed */ } }
      logSpy.mockRestore();
      consoleSpy.mockRestore();
    }
  });
});
