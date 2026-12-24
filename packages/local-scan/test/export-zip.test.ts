import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  ExportArchiveError,
  parseConversationExportJson,
  parseExportZip,
} from "../src/index.ts";

type ZipFixtureEntry = {
  name: string;
  content: string | Uint8Array;
  method?: 0 | 8;
  flags?: number;
  versionMadeBy?: number;
  externalAttr?: number;
  corruptCrc?: boolean;
  fakeUncompressedSize?: number;
};

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = (CRC_TABLE[(c ^ b) & 0xff] as number) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Minimal valid ZIP32 builder for fixture testing. */
function makeZip(entries: ZipFixtureEntry[]): Uint8Array {
  const enc = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = enc.encode(entry.name);
    const raw =
      typeof entry.content === "string"
        ? enc.encode(entry.content)
        : entry.content;
    const method = entry.method ?? 8;
    const compressed = method === 0 ? raw : new Uint8Array(deflateRawSync(raw));
    const crc = entry.corruptCrc ? (crc32(raw) ^ 1) >>> 0 : crc32(raw);
    const flags = entry.flags ?? 0;
    const versionMadeBy = entry.versionMadeBy ?? (3 << 8) | 20;
    const externalAttr = entry.externalAttr ?? 0;
    const declaredSize = entry.fakeUncompressedSize ?? raw.byteLength;

    const lfh = new Uint8Array(30 + nameBytes.byteLength);
    const lv = new DataView(lfh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, flags, true);
    lv.setUint16(8, method, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, compressed.byteLength, true);
    lv.setUint32(22, declaredSize, true);
    lv.setUint16(26, nameBytes.byteLength, true);
    lfh.set(nameBytes, 30);

    const cd = new Uint8Array(46 + nameBytes.byteLength);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, versionMadeBy, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, flags, true);
    cv.setUint16(10, method, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, compressed.byteLength, true);
    cv.setUint32(24, declaredSize, true);
    cv.setUint16(28, nameBytes.byteLength, true);
    cv.setUint32(38, externalAttr, true);
    cv.setUint32(42, offset, true);
    cd.set(nameBytes, 46);

    localParts.push(lfh, compressed);
    cdParts.push(cd);
    offset += lfh.byteLength + compressed.byteLength;
  }

  const cdSize = cdParts.reduce((n, p) => n + p.byteLength, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);

  const total = offset + cdSize + eocd.byteLength;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const part of [...localParts, ...cdParts, eocd]) {
    out.set(part, pos);
    pos += part.byteLength;
  }
  return out;
}

const NOW = new Date("2026-12-23T00:00:00Z");
const RECENT_SEC = Math.floor(Date.parse("2026-12-10T12:00:00Z") / 1000);
const OLD_SEC = Math.floor(Date.parse("2026-01-01T12:00:00Z") / 1000);

describe("parseExportZip / parseConversationExportJson (#5643)", () => {
  it("parses ChatGPT conversations.json, ignores abandoned branches/tools/attachments, and redacts secrets", async () => {
    const convs = [
      {
        id: "conv-1",
        current_node: "n3",
        mapping: {
          n1: {
            id: "n1",
            parent: null,
            message: {
              author: { role: "user" },
              create_time: RECENT_SEC,
              content: {
                content_type: "text",
                parts: [
                  "Always use pnpm and never leak sk-ant-api03-1234567890abcdef1234567890.",
                ],
              },
            },
          },
          abandoned: {
            id: "abandoned",
            parent: "n1",
            message: {
              author: { role: "user" },
              create_time: RECENT_SEC,
              content: {
                content_type: "text",
                parts: ["Never include abandoned-branch text."],
              },
            },
          },
          n2: {
            id: "n2",
            parent: "n1",
            message: {
              author: { role: "assistant" },
              create_time: RECENT_SEC,
              content: {
                content_type: "text",
                parts: ["Never include assistant-reply text."],
              },
            },
          },
          n3: {
            id: "n3",
            parent: "n2",
            message: {
              author: { role: "tool" },
              create_time: RECENT_SEC,
              content: {
                content_type: "text",
                parts: ["Never include tool-output text."],
              },
            },
          },
          n4: {
            id: "n4",
            parent: "n1",
            message: {
              author: { role: "user" },
              create_time: OLD_SEC,
              content: {
                content_type: "text",
                parts: ["Never include too-old text."],
              },
            },
          },
        },
      },
    ];
    const zip = makeZip([
      { name: "conversations.json", content: JSON.stringify(convs) },
      { name: "chat.html", content: "<script>alert(1)</script>" },
      { name: "attachments/secret.txt", content: "Never read attachments." },
    ]);
    const res = await parseExportZip(zip, { now: NOW });
    expect(res.provider).toBe("chatgpt");
    expect(res.stats.entriesRead).toBe(1);
    expect(res.stats.entriesSkipped).toBe(2);
    expect(res.packet.redaction.applied).toBe(true);
    expect(res.packet.redaction.count).toBeGreaterThanOrEqual(1);
    const all = res.packet.signals.map((s) => s.text).join("\n");
    expect(all).toContain("Always use pnpm");
    expect(all).toContain("[REDACTED:anthropic_key]");
    expect(all).not.toContain("sk-ant-api03-1234567890");
    expect(all).not.toContain("abandoned-branch");
    expect(all).not.toContain("assistant-reply");
    expect(all).not.toContain("tool-output");
    expect(all).not.toContain("attachments");
    expect(all).not.toContain("too-old");
  });

  it("parses Claude conversations.json (human-only, skips tool results)", async () => {
    const convs = [
      {
        uuid: "c-1",
        created_at: "2026-12-15T10:00:00.000Z",
        chat_messages: [
          {
            sender: "human",
            created_at: "2026-12-15T10:00:00.000Z",
            content: [
              { type: "text", text: "I prefer concise TypeScript answers." },
              { type: "tool_result", text: "Never leak tool-result-claude." },
            ],
          },
          {
            sender: "assistant",
            created_at: "2026-12-15T10:01:00.000Z",
            text: "Never leak assistant-claude.",
          },
        ],
      },
    ];
    const zip = makeZip([
      { name: "export/conversations.json", content: JSON.stringify(convs) },
    ]);
    const res = await parseExportZip(zip, { now: NOW });
    expect(res.provider).toBe("claude");
    const all = res.packet.signals.map((s) => s.text).join("\n");
    expect(all).toContain("concise TypeScript answers");
    expect(all).not.toContain("tool-result-claude");
    expect(all).not.toContain("assistant-claude");
  });

  it("parses Gemini Takeout MyActivity.json and ignores safeHtmlItem", async () => {
    const activity = [
      {
        header: "Gemini Apps",
        title: "Prompted Prefiero respuestas cortas en español.",
        time: "2026-12-18T08:00:00.000Z",
        safeHtmlItem: [{ html: "<p>Never read html body.</p>" }],
      },
    ];
    const zip = makeZip([
      {
        name: "Takeout/My Activity/Gemini Apps/MyActivity.json",
        content: JSON.stringify(activity),
      },
    ]);
    const res = await parseExportZip(zip, { now: NOW });
    expect(res.provider).toBe("gemini");
    const all = res.packet.signals.map((s) => s.text).join("\n");
    expect(all).toContain("Prefiero respuestas cortas en español.");
    expect(all).not.toContain("Prompted ");
    expect(all).not.toContain("html body");
  });

  it("supports standalone JSON parsing", () => {
    const res = parseConversationExportJson(
      JSON.stringify([
        {
          uuid: "c-2",
          chat_messages: [
            {
              sender: "human",
              created_at: "2026-12-15T10:00:00.000Z",
              text: "Never commit .env files to git.",
            },
          ],
        },
      ]),
      { now: NOW },
    );
    expect(res.provider).toBe("claude");
    expect(res.packet.signals[0]?.text).toContain("Never commit .env files");
  });

  it("enforces <= 64 KiB and <= 200 signal caps", async () => {
    const messages = Array.from({ length: 400 }, (_, i) => ({
      sender: "human",
      created_at: "2026-12-15T10:00:00.000Z",
      text: `Always follow distinct architectural rule variant_${String.fromCharCode(65 + (i % 26))}_${String.fromCharCode(65 + Math.floor(i / 26))} ${"details ".repeat(25)}.`,
    }));
    const zip = makeZip([
      {
        name: "conversations.json",
        content: JSON.stringify([{ uuid: "big", chat_messages: messages }]),
      },
    ]);
    const res = await parseExportZip(zip, { now: NOW });
    expect(
      new TextEncoder().encode(JSON.stringify(res.packet)).length,
    ).toBeLessThanOrEqual(64 * 1024);
    expect(res.packet.signals.length).toBeLessThanOrEqual(200);
  });

  it.each<[string, ZipFixtureEntry[], string]>([
    [
      "path traversal",
      [{ name: "../evil/conversations.json", content: "[]" }],
      "path_traversal",
    ],
    [
      "absolute path",
      [{ name: "/etc/conversations.json", content: "[]" }],
      "path_traversal",
    ],
    [
      "symlink entry",
      [
        {
          name: "conversations.json",
          content: "[]",
          externalAttr: (0o120777 << 16) >>> 0,
        },
      ],
      "symlink_entry",
    ],
    [
      "encrypted entry",
      [{ name: "conversations.json", content: "[]", flags: 0x0001 }],
      "encrypted_entry",
    ],
    [
      "nested archive",
      [{ name: "inner.zip", content: "fake" }],
      "nested_archive",
    ],
    [
      "crc mismatch",
      [{ name: "conversations.json", content: "[]", corruptCrc: true }],
      "crc_mismatch",
    ],
    [
      "HTML-only archive",
      [{ name: "chat.html", content: "<h1>hi</h1>" }],
      "unsupported_format",
    ],
  ])("rejects %s (%s)", async (_, entries, expectedCode) => {
    const zip = makeZip(entries);
    await expect(parseExportZip(zip, { now: NOW })).rejects.toMatchObject({
      name: "ExportArchiveError",
      code: expectedCode,
    });
  });

  it("rejects ZIP bombs via compression ratio guard (even with forged header size)", async () => {
    const bomb = new Uint8Array(200 * 1024); // all zeros -> compresses to < 300 bytes
    const zip = makeZip([
      {
        name: "conversations.json",
        content: bomb,
        fakeUncompressedSize: 100, // lie in header
      },
    ]);
    await expect(
      parseExportZip(zip, { now: NOW, maxCompressionRatio: 20 }),
    ).rejects.toMatchObject({
      name: "ExportArchiveError",
      code: "compression_ratio",
    });
  });

  it("rejects deeply nested JSON", async () => {
    const deep = `${"[".repeat(80)}1${"]".repeat(80)}`;
    const zip = makeZip([{ name: "conversations.json", content: deep }]);
    await expect(
      parseExportZip(zip, { now: NOW, maxJsonDepth: 32 }),
    ).rejects.toBeInstanceOf(ExportArchiveError);
    await expect(
      parseExportZip(zip, { now: NOW, maxJsonDepth: 32 }),
    ).rejects.toMatchObject({ code: "json_too_deep" });
  });

  it("rejects archives over maxEntries", async () => {
    const zip = makeZip(
      Array.from({ length: 10 }, (_, i) => ({
        name: `file-${i}.txt`,
        content: "x",
      })),
    );
    await expect(
      parseExportZip(zip, { now: NOW, maxEntries: 5 }),
    ).rejects.toMatchObject({ code: "too_many_entries" });
  });

  it("rejects macOS (host OS 19) symlink entries", async () => {
    const zip = makeZip([
      {
        name: "conversations.json",
        content: "[]",
        versionMadeBy: (19 << 8) | 20,
        externalAttr: (0o120777 << 16) >>> 0,
      },
    ]);
    await expect(parseExportZip(zip, { now: NOW })).rejects.toMatchObject({
      code: "symlink_entry",
    });
  });

  it("skips non-Gemini MyActivity.json in multi-service Takeout ZIPs", async () => {
    const zip = makeZip([
      {
        name: "Takeout/My Activity/YouTube/MyActivity.json",
        content: JSON.stringify([
          {
            header: "YouTube",
            title: "Watched video",
            time: "2026-12-18T08:00:00Z",
          },
        ]),
      },
      {
        name: "Takeout/My Activity/Gemini Apps/MyActivity.json",
        content: JSON.stringify([
          {
            header: "Gemini Apps",
            title: "Prompted Always use strict TypeScript.",
            time: "2026-12-18T08:00:00Z",
          },
        ]),
      },
    ]);
    const res = await parseExportZip(zip, { now: NOW });
    expect(res.provider).toBe("gemini");
    expect(res.stats.entriesRead).toBe(1);
    expect(res.stats.entriesSkipped).toBe(1);
    expect(res.packet.signals[0]?.text).toContain(
      "Always use strict TypeScript",
    );
  });

  it("ignores oversized non-conversation chat.html entries", async () => {
    const bigHtml = "<p>hello</p>".repeat(5000);
    const zip = makeZip([
      { name: "chat.html", content: bigHtml },
      {
        name: "conversations.json",
        content: JSON.stringify([
          {
            uuid: "c-1",
            chat_messages: [
              {
                sender: "human",
                created_at: "2026-12-15T10:00:00.000Z",
                text: "Always prefer small diffs.",
              },
            ],
          },
        ]),
      },
    ]);
    const res = await parseExportZip(zip, {
      now: NOW,
      maxEntryBytes: 1024,
      maxCompressionRatio: 5,
    });
    expect(res.provider).toBe("claude");
    expect(res.packet.signals[0]?.text).toContain("Always prefer small diffs");
  });

  it("enforces maxEntryBytes on standalone JSON and ignores braces inside strings during depth scan", () => {
    expect(() =>
      parseConversationExportJson("x".repeat(200), { maxEntryBytes: 50 }),
    ).toThrow(/exceeds 50 bytes/);
    const ok = parseConversationExportJson(
      JSON.stringify([
        {
          uuid: "c-3",
          name: "{[".repeat(50),
          chat_messages: [
            {
              sender: "human",
              created_at: "2026-12-15T10:00:00.000Z",
              text: "Always format JSON cleanly with braces inside string fields.",
            },
          ],
        },
      ]),
      { now: NOW, maxJsonDepth: 16 },
    );
    expect(ok.packet.signals).toHaveLength(1);
  });

  it("rejects ZIP archives with trailing bytes past EOCD comment length", async () => {
    const zip = makeZip([{ name: "conversations.json", content: "[]" }]);
    const tampered = new Uint8Array(zip.byteLength + 1);
    tampered.set(zip, 0);
    tampered[zip.byteLength] = 0x41;
    await expect(parseExportZip(tampered, { now: NOW })).rejects.toMatchObject({
      code: "corrupt_archive",
    });
  });
});
