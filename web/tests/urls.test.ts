import { describe, expect, it } from "vitest";
import { isValidDriveUrl, safeHref } from "../src/core/urls";

describe("safeHref (shared parser-based allowlist)", () => {
  it("allows relative /api/ and /extensions/ paths", () => {
    expect(safeHref("/api/sync")).toBe("/api/sync");
    expect(safeHref("/extensions/focus/blocklist")).toBe("/extensions/focus/blocklist");
  });

  it("rejects relative traversal and protocol-relative smuggling", () => {
    expect(safeHref("/api/../admin")).toBeNull();
    expect(safeHref("/api/%2e%2e/admin")).toBeNull();
    expect(safeHref("/api/..%2fadmin")).toBeNull();
    expect(safeHref("/api/%252e%252e/admin")).toBeNull(); // doubly encoded
    expect(safeHref("/extensions/..\\/evil")).toBeNull();
    expect(safeHref("//evil.example/api")).toBeNull();
    expect(safeHref("/api/redirect?to=https://evil.example")).toBe("/api/redirect?to=https://evil.example"); // query is opaque, path is clean
  });

  it("allows only Drive/Docs https URLs without userinfo", () => {
    expect(safeHref("https://drive.google.com/file/d/abc/view")).toBe("https://drive.google.com/file/d/abc/view");
    expect(safeHref("https://docs.google.com/document/d/abc/edit")).toBe("https://docs.google.com/document/d/abc/edit");
    expect(safeHref("https://user:pass@drive.google.com/file/d/abc")).toBeNull();
    expect(safeHref("https://evil.drive.google.com.example.com/")).toBeNull();
    expect(safeHref("http://drive.google.com/")).toBeNull(); // not https
    expect(safeHref("https://evil.example/")).toBeNull();
  });

  it("rejects dangerous schemes, non-strings and control characters", () => {
    expect(safeHref("javascript:alert(1)")).toBeNull();
    expect(safeHref("data:text/html,<script>")).toBeNull();
    expect(safeHref("vbscript:x")).toBeNull();
    expect(safeHref(42)).toBeNull();
    expect(safeHref(null)).toBeNull();
    expect(safeHref(undefined)).toBeNull();
    expect(safeHref("")).toBeNull();
    // whitespace/control chars are stripped, not treated as scheme breaks
    expect(safeHref("  https://drive.google.com/a\n")).toBe("https://drive.google.com/a");
    expect(safeHref("java\nscript:alert(1)")).toBeNull();
  });
});

describe("isValidDriveUrl (same parser, no duplicated regex)", () => {
  it("accepts only https Drive/Docs hosts", () => {
    expect(isValidDriveUrl("https://drive.google.com/drive/folders/x")).toBe(true);
    expect(isValidDriveUrl("https://docs.google.com/spreadsheets/d/x")).toBe(true);
    expect(isValidDriveUrl("http://drive.google.com/x")).toBe(false);
    expect(isValidDriveUrl("https://drive.google.com.evil.io/x")).toBe(false);
    expect(isValidDriveUrl("https://example.com/")).toBe(false);
    expect(isValidDriveUrl("not a url")).toBe(false);
    expect(isValidDriveUrl(null)).toBe(false);
    expect(isValidDriveUrl(undefined)).toBe(false);
    expect(isValidDriveUrl(123)).toBe(false);
  });
});
