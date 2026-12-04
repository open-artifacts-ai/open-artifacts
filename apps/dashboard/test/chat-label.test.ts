import { expect, test } from "vitest";
import { chatLabel } from "../src/viewer/comments/chatLabel";

// #3831: the agent is named only on a wide screen and only while it answers.
test("chatLabel names the agent only while it answers and off a phone", () => {
  const live = { chatAgent: "Coach", chatLive: true };
  expect(chatLabel(live, false)).toBe("Chat with Coach");
  expect(chatLabel(live, true)).toBe("Chat");
  expect(chatLabel({ chatAgent: "Coach", chatLive: false }, false)).toBe(
    "Chat",
  );
  expect(chatLabel({ chatAgent: null, chatLive: false }, false)).toBe("Chat");
  expect(chatLabel({}, false)).toBe("Chat");
});
