import { describe, it, expect } from "vitest";
import { correctionMarkersFromSessionEntries } from "../index.js";

const FORMAT = "@@CORR ${timestamp}@@";
const CUTOFF = Date.parse("2026-12-01T00:00:00Z");

function msg(role: string, text: string, ts: string, arrayContent = false) {
  return {
    type: "message",
    timestamp: ts,
    message: {
      role,
      content: arrayContent ? [{ type: "text", text }] : text,
    },
  };
}

describe("correctionMarkersFromSessionEntries", () => {
  it("stamps a strong fire verbatim with the message timestamp normalized", () => {
    const out = correctionMarkersFromSessionEntries(
      [
        msg("user", "I told you, use the other approach", "2026-12-10T10:00:00.123Z"),
        msg("assistant", "Understood.", "2026-12-10T10:00:05Z"),
      ],
      FORMAT,
    );
    expect(out).toEqual([
      {
        timestamp: "2026-12-10T10:00:00Z",
        text: "I told you, use the other approach",
        markerLine: "@@CORR 2026-12-10T10:00:00Z@@ I told you, use the other approach",
      },
    ]);
  });

  it("strips the opener on a weak fire", () => {
    const out = correctionMarkersFromSessionEntries(
      [
        msg("user", "no, use pwsh", "2026-12-10T10:00:00Z"),
        msg("assistant", "OK.", "2026-12-10T10:00:05Z"),
      ],
      FORMAT,
    );
    expect(out).toHaveLength(1);
    expect(out[0].text).toBe("use pwsh");
    expect(out[0].markerLine).toBe("@@CORR 2026-12-10T10:00:00Z@@ use pwsh");
  });

  it("flattens newlines and whitespace runs in the marker text", () => {
    const out = correctionMarkersFromSessionEntries(
      [
        msg("user", "don't do that,\n  it's broken", "2026-12-10T10:00:00Z"),
        msg("assistant", "OK.", "2026-12-10T10:00:05Z"),
      ],
      FORMAT,
    );
    expect(out[0].text).toBe("don't do that, it's broken");
  });

  it("joins array content text parts", () => {
    const out = correctionMarkersFromSessionEntries(
      [
        msg("user", "no, use pwsh", "2026-12-10T10:00:00Z", true),
        msg("assistant", "OK.", "2026-12-10T10:00:05Z"),
      ],
      FORMAT,
    );
    expect(out).toHaveLength(1);
    expect(out[0].text).toBe("use pwsh");
  });

  it("negative patterns suppress a fire", () => {
    const out = correctionMarkersFromSessionEntries(
      [
        msg("user", "actually that looks good, use the plan", "2026-12-10T10:00:00Z"),
        msg("assistant", "OK.", "2026-12-10T10:00:05Z"),
      ],
      FORMAT,
    );
    expect(out).toEqual([]);
  });

  it("only the last user message before an assistant reply is evaluated", () => {
    const out = correctionMarkersFromSessionEntries(
      [
        msg("user", "no, use pwsh", "2026-12-10T10:00:00Z"),
        msg("user", "never mind, proceed as planned", "2026-12-10T10:00:01Z"),
        msg("assistant", "OK.", "2026-12-10T10:00:05Z"),
      ],
      FORMAT,
    );
    expect(out).toEqual([]);
  });

  it("evaluates a trailing user message with no assistant reply", () => {
    const out = correctionMarkersFromSessionEntries(
      [
        msg("user", "no, use pwsh", "2026-12-10T10:00:00Z"),
        msg("assistant", "OK.", "2026-12-10T10:00:05Z"),
        msg("user", "wrong, use the other one", "2026-12-10T10:01:00Z"),
      ],
      FORMAT,
    );
    expect(out).toHaveLength(2);
    expect(out[1].text).toBe("use the other one");
  });

  it("skips turns at or before the cutoff", () => {
    const out = correctionMarkersFromSessionEntries(
      [
        msg("user", "no, use pwsh", "2026-11-30T23:59:59Z"),
        msg("assistant", "OK.", "2026-11-30T23:59:59Z"),
        msg("user", "no, use pwsh", "2026-12-02T10:00:00Z"),
        msg("assistant", "OK.", "2026-12-02T10:00:05Z"),
      ],
      FORMAT,
      CUTOFF,
    );
    expect(out).toHaveLength(1);
    expect(out[0].timestamp).toBe("2026-12-02T10:00:00Z");
  });

  it("non-firing messages produce no markers", () => {
    const out = correctionMarkersFromSessionEntries(
      [
        msg("user", "please build the thing", "2026-12-10T10:00:00Z"),
        msg("assistant", "Building.", "2026-12-10T10:00:05Z"),
      ],
      FORMAT,
    );
    expect(out).toEqual([]);
  });

  it("uses the configured marker format", () => {
    const out = correctionMarkersFromSessionEntries(
      [
        msg("user", "no, use pwsh", "2026-12-10T10:00:00Z"),
        msg("assistant", "OK.", "2026-12-10T10:00:05Z"),
      ],
      "<<CORR ${timestamp}>>",
    );
    expect(out[0].markerLine).toBe("<<CORR 2026-12-10T10:00:00Z>> use pwsh");
  });
});
