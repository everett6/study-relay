import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  extractDriveFolderId,
  buildTrackDriveSeed,
  fetchWorksheets,
  createOrUpdateWorksheet,
  assignWorksheetAsTask,
  downloadWorksheetFile,
  relayHeaders,
  type WorksheetItem,
  type WorksheetsResponse,
} from "../src/app/worksheetsApi";
import type { Track } from "../src/core/tracks";

// Mock fetch globally
const mockFetch = vi.fn();
global.fetch = mockFetch;

// Mock localStorage
const mockLocalStorage = {
  getItem: vi.fn(),
  setItem: vi.fn(),
  removeItem: vi.fn(),
  clear: vi.fn(),
};
Object.defineProperty(global, "localStorage", {
  value: mockLocalStorage,
  writable: true,
  configurable: true, // lets tests hide it (Node 22 has no built-in localStorage)
});

// Mock document for downloadWorksheetFile
const mockAnchor = {
  href: "",
  download: "",
  click: vi.fn(),
};
const mockDocument = {
  createElement: vi.fn(() => mockAnchor),
  body: {
    appendChild: vi.fn(),
    removeChild: vi.fn(),
  },
};
Object.defineProperty(global, "document", {
  value: mockDocument,
  writable: true,
});

// Mock URL.createObjectURL and revokeObjectURL
const mockCreateObjectURL = vi.fn(() => "blob:mock-url");
const mockRevokeObjectURL = vi.fn();
Object.defineProperty(global, "URL", {
  value: {
    createObjectURL: mockCreateObjectURL,
    revokeObjectURL: mockRevokeObjectURL,
  },
  writable: true,
});

// Mock Response and Blob
class MockBlob {
  public content: any[];
  public type: string;
  constructor(content: any[], options?: { type?: string }) {
    this.content = content;
    this.type = options?.type || "application/octet-stream";
  }
}
global.Blob = MockBlob as any;

global.Response = vi.fn((body, init) => ({
  ok: init?.status ? init.status >= 200 && init.status < 300 : true,
  status: init?.status || 200,
  statusText: init?.statusText || "OK",
  json: async () => body,
  text: async () => JSON.stringify(body),
  blob: async () => new MockBlob([JSON.stringify(body)]),
})) as any;

describe("worksheetsApi", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLocalStorage.getItem.mockReturnValue(null);
  });

  describe("relayHeaders", () => {
    it("returns Content-Type header by default", () => {
      const headers = relayHeaders();
      expect(headers["Content-Type"]).toBe("application/json");
    });

    it("includes X-Relay-Token when localStorage has relay_token", () => {
      mockLocalStorage.getItem.mockReturnValue("test-token-123");
      const headers = relayHeaders();
      expect(headers["X-Relay-Token"]).toBe("test-token-123");
    });

    it("merges extra headers", () => {
      const headers = relayHeaders({ "X-Custom": "value" });
      expect(headers["X-Custom"]).toBe("value");
    });

    it("does not include token when localStorage is undefined (SSR)", () => {
      // Simulate SSR by temporarily removing localStorage
      vi.stubGlobal("localStorage", undefined);
      try {
        expect(relayHeaders()["X-Relay-Token"]).toBeUndefined();
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  describe("extractDriveFolderId", () => {
    it("returns bare ID when it matches the pattern", () => {
      const id = "1ABCdefGHIjklMNOpqrsTUVwxyz";
      expect(extractDriveFolderId(id)).toBe(id);
    });

    it("returns null for short bare strings", () => {
      expect(extractDriveFolderId("short")).toBeNull();
      expect(extractDriveFolderId("")).toBeNull();
    });

    it("extracts ID from /folders/<id> URL", () => {
      const id = "1ABCdefGHIjklMNOpqrsTUVwxyz";
      expect(extractDriveFolderId(`https://drive.google.com/drive/folders/${id}`)).toBe(id);
      expect(extractDriveFolderId(`/folders/${id}`)).toBe(id);
    });

    it("extracts ID from ?id=<id> query param", () => {
      const id = "1ABCdefGHIjklMNOpqrsTUVwxyz";
      expect(extractDriveFolderId(`https://drive.google.com/drive/folders?id=${id}`)).toBe(id);
    });

    it("extracts ID from &id=<id> query param", () => {
      const id = "1ABCdefGHIjklMNOpqrsTUVwxyz";
      expect(extractDriveFolderId(`https://drive.google.com/drive/folders?foo=bar&id=${id}`)).toBe(id);
    });

    it("returns null for invalid URLs", () => {
      expect(extractDriveFolderId("https://example.com/folders/abc")).toBeNull();
      expect(extractDriveFolderId("https://drive.google.com/file/d/abc/view")).toBeNull();
    });
  });

  describe("buildTrackDriveSeed", () => {
    const mockTracks: Track[] = [
      {
        key: "TRACK1",
        name: "Track 1",
        unit: "Day",
        title: "Track 1 Title",
        folder: "folder1",
        files: { roadmap: "file1", workbook: "file2" },
        labels: { math: "Math", lab: "Lab" },
        phases: [{ days: [1, 3], name: "Phase 1", goal: "Goal" }],
        days: [
          { day: 1, theme: "Day 1", math: "M1", lab: "L1", file: "day1file" },
          { day: 2, theme: "Day 2", math: "M2", lab: "L2" },
          { day: 3, theme: "Day 3", math: "M3", lab: "L3", file: "day3file" },
        ],
        defaultDone: [],
        color: "blue",
      },
      {
        key: "TRACK2",
        name: "Track 2",
        unit: "Session",
        title: "Track 2 Title",
        folder: "",
        files: {},
        labels: { math: "Math", lab: "Lab" },
        phases: [],
        days: [],
        defaultDone: [],
        color: "red",
      },
      {
        key: "TRACK3",
        name: "Track 3",
        unit: "Day",
        title: "Track 3 Title",
        folder: "folder3",
        files: { notes: "file3" },
        labels: { math: "Math", lab: "Lab" },
        phases: [{ days: [1, 1], name: "Phase 1", goal: "Goal" }],
        days: [{ day: 1, theme: "Day 1", math: "M1", lab: "L1" }],
        defaultDone: [],
        color: "green",
      },
    ];

    it("builds seed only for tracks with folders", () => {
      const seed = buildTrackDriveSeed(mockTracks);
      expect(seed.tracks).toHaveProperty("TRACK1");
      expect(seed.tracks).toHaveProperty("TRACK3");
      expect(seed.tracks).not.toHaveProperty("TRACK2");
    });

    it("includes folder, files, and days with file entries", () => {
      const seed = buildTrackDriveSeed(mockTracks);
      expect(seed.tracks.TRACK1.folder).toBe("folder1");
      expect(seed.tracks.TRACK1.files).toEqual({ roadmap: "file1", workbook: "file2" });
      expect(seed.tracks.TRACK1.days).toEqual({ "1": "day1file", "3": "day3file" });
    });

    it("includes days only when file exists", () => {
      const seed = buildTrackDriveSeed(mockTracks);
      expect(seed.tracks.TRACK3.days).toEqual({});
    });

    it("returns empty tracks object for empty input", () => {
      const seed = buildTrackDriveSeed([]);
      expect(seed.tracks).toEqual({});
    });
  });

  describe("fetchWorksheets", () => {
    it("calls fetch with correct URL and headers", async () => {
      const mockResponse: WorksheetsResponse = {
        worksheets: [],
        folders: [],
        status: { read: true, write: true, mode: "full" },
      };
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => mockResponse,
      });

      const result = await fetchWorksheets({ course: "CS101", track: "TRACK1", sync: true });

      expect(mockFetch).toHaveBeenCalledWith(
        "/api/worksheets?course=CS101&track=TRACK1&sync=true",
        expect.objectContaining({ headers: expect.objectContaining({ "Content-Type": "application/json" }) })
      );
      expect(result).toEqual(mockResponse);
    });

    it("throws descriptive error on non-OK response", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 404,
        statusText: "Not Found",
        json: async () => ({ error: "Not found" }),
      });

      await expect(fetchWorksheets()).rejects.toThrow("404 Not Found: Not found");
    });

    it("throws error with text body when JSON parse fails", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 500,
        statusText: "Internal Server Error",
        json: async () => { throw new Error("not json"); },
        text: async () => "Server error details",
      });

      await expect(fetchWorksheets()).rejects.toThrow("500 Internal Server Error: Server error details");
    });
  });

  describe("createOrUpdateWorksheet", () => {
    it("POSTs to /api/worksheets with input and returns worksheet", async () => {
      const input = { title: "Test Worksheet", course: "CS101", content: "Content" };
      const mockWorksheet: WorksheetItem = { id: "ws1", title: "Test Worksheet", course: "CS101", content: "Content" };
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => mockWorksheet,
      });

      const result = await createOrUpdateWorksheet(input);

      expect(mockFetch).toHaveBeenCalledWith(
        "/api/worksheets",
        expect.objectContaining({
          method: "POST",
          headers: expect.objectContaining({ "Content-Type": "application/json" }),
          body: JSON.stringify(input),
        })
      );
      expect(result).toEqual(mockWorksheet);
    });

    it("throws on error response", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 400,
        statusText: "Bad Request",
        json: async () => ({ error: "Invalid input" }),
      });

      await expect(createOrUpdateWorksheet({ title: "Test" })).rejects.toThrow("400 Bad Request: Invalid input");
    });
  });

  describe("assignWorksheetAsTask", () => {
    it("POSTs to /api/worksheets/:id/assign with input", async () => {
      const mockResult = { task_id: "task1", worksheet_id: "ws1" };
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => mockResult,
      });

      const result = await assignWorksheetAsTask("ws1", { title: "Task Title", due_at: "2025-01-01" });

      expect(mockFetch).toHaveBeenCalledWith(
        "/api/worksheets/ws1/assign",
        expect.objectContaining({
          method: "POST",
          headers: expect.objectContaining({ "Content-Type": "application/json" }),
          body: JSON.stringify({ title: "Task Title", due_at: "2025-01-01" }),
        })
      );
      expect(result).toEqual(mockResult);
    });

    it("throws on error response", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 404,
        statusText: "Not Found",
        json: async () => ({ error: "Worksheet not found" }),
      });

      await expect(assignWorksheetAsTask("ws1", {})).rejects.toThrow("404 Not Found: Worksheet not found");
    });
  });

  describe("downloadWorksheetFile", () => {
    it("fetches, creates blob, triggers download, and revokes URL after a delay", async () => {
      vi.useFakeTimers();
      try {
        const mockBlob = new Blob(["test content"], { type: "application/pdf" });
        mockFetch.mockResolvedValueOnce({
          ok: true,
          status: 200,
          headers: new Headers(),
          blob: async () => mockBlob,
        });

        await downloadWorksheetFile("ws1", "pdf", "my-worksheet");

        expect(mockFetch).toHaveBeenCalledWith(
          "/api/worksheets/ws1/download?format=pdf",
          expect.objectContaining({ headers: expect.objectContaining({ "Content-Type": "application/json" }) })
        );
        expect(mockCreateObjectURL).toHaveBeenCalledWith(mockBlob);
        expect(mockDocument.createElement).toHaveBeenCalledWith("a");
        expect(mockAnchor.href).toBe("blob:mock-url");
        expect(mockAnchor.download).toBe("my-worksheet.pdf");
        expect(mockDocument.body.appendChild).toHaveBeenCalledWith(mockAnchor);
        expect(mockAnchor.click).toHaveBeenCalled();
        expect(mockDocument.body.removeChild).toHaveBeenCalledWith(mockAnchor);
        expect(mockRevokeObjectURL).not.toHaveBeenCalled();
        vi.advanceTimersByTime(4000);
        expect(mockRevokeObjectURL).toHaveBeenCalledWith("blob:mock-url");
      } finally {
        vi.useRealTimers();
      }
    });

    it("throws on error response", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 404,
        statusText: "Not Found",
        json: async () => ({ error: "File not found" }),
      });

      await expect(downloadWorksheetFile("ws1", "pdf")).rejects.toThrow("404 Not Found: File not found");
    });

    it("uses default format and fallback name", async () => {
      const mockBlob = new Blob(["test"], { type: "application/pdf" });
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers(),
        blob: async () => mockBlob,
      });

      await downloadWorksheetFile("ws1");

      expect(mockFetch).toHaveBeenCalledWith(
        "/api/worksheets/ws1/download?format=pdf",
        expect.any(Object)
      );
      expect(mockAnchor.download).toBe("worksheet.pdf");
    });

    it("keeps the server's file name for an original Word file", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers({ "Content-Disposition": 'attachment; filename="Unit 3.docx"' }),
        blob: async () => new Blob(["PK"]),
      });

      await downloadWorksheetFile("ws1", "orig", "Unit 3");

      expect(mockFetch).toHaveBeenCalledWith("/api/worksheets/ws1/download?format=orig", expect.any(Object));
      expect(mockAnchor.download).toBe("Unit 3.docx");
    });
  });
});