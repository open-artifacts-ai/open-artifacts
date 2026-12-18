import { describe, expect, it } from "vitest";
import { parseAnswer } from "../src/parse-answer.ts";

describe("parseAnswer", () => {
  it("returns direct JSON as provided, regardless of ID", () => {
    const reply = { jsonrpc: "2.0", id: 7, result: { ok: true } };
    expect(parseAnswer(JSON.stringify(reply), false)).toStrictEqual(reply);
  });

  it("leaves malformed direct JSON for the caller to handle", () => {
    expect(() => parseAnswer("{", false)).toThrow(SyntaxError);
  });

  it.each(["\n", "\r\n"])(
    "joins multiline SSE data with %j line endings",
    (newline) => {
      const stream = [
        ": keepalive",
        "",
        "event: message",
        'data: {"id":1,',
        'data:"result":{"text":"ok"}}',
        "",
        "",
      ].join(newline);
      expect(parseAnswer(stream, true)).toStrictEqual({
        id: 1,
        result: { text: "ok" },
      });
    },
  );

  it("skips malformed events, unrelated IDs and notifications, returning the first answer", () => {
    const stream = [
      "data: {",
      'data: {"id":2,"result":"unrelated"}',
      'data: {"id":"1","result":"wrong type"}',
      'data: {"id":1,"method":"progress"}',
      'data: {"id":1,"error":{"code":-32000}}',
      'data: {"id":1,"result":"late"}',
    ].join("\n\n");
    expect(parseAnswer(stream, true)).toStrictEqual({
      id: 1,
      error: { code: -32000 },
    });
  });

  it("accepts a null SSE result even without a trailing blank line", () => {
    expect(parseAnswer('data: {"id":1,"result":null}', true)).toStrictEqual({
      id: 1,
      result: null,
    });
  });

  it("returns no answer for a comment-only stream", () => {
    expect(parseAnswer(": keepalive\n\n: ping\n\n", true)).toBeUndefined();
  });
});
