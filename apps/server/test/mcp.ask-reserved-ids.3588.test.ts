import { env } from "cloudflare:workers";
import type { Client } from "@modelcontextprotocol/client";
import type { Member } from "@oa/shared";
import { newId } from "@oa/shared";
import { afterAll, beforeAll, expect, it } from "vitest";
import { publish } from "../src/services/artifacts.js";
import { getUser } from "../src/services/users.js";
import { close, connect, oauthToken, textOf, tool } from "./mcp-helpers.js";

let owner: Member;
let client: Client;

beforeAll(async () => {
  const grant = await oauthToken(`owner-${newId().toLowerCase()}@example.com`);
  owner = (await getUser(env, grant.member.userId)) as Member;
  client = await connect(grant.accessToken);
});

afterAll(() => close(client));

it.each(["other", "__own"])(
  "add_comment refuses an ask with the reserved option id %s",
  async (reserved) => {
    const { id } = await publish(
      env,
      owner,
      {
        title: "Reserved ids",
        format: "html",
        content: "<p>Choose</p>",
        visibility: "private",
        comments: "everyone",
      },
      null,
      undefined,
      "create",
    );
    const result = await tool(client, "add_comment", {
      id,
      body: "Ship?",
      ask: {
        question: "Ship?",
        to: [{ key: "me" }],
        options: [
          { id: "yes", label: "Yes" },
          { id: reserved, label: "Mine" },
        ],
      },
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(`The option id "${reserved}" is reserved`);
  },
);
