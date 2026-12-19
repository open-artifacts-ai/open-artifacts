import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { logs } from "../src/commands/logs.ts";
import { fakeCtx } from "./fake.ts";

describe("oa-bus logs secret redaction (M-9)", () => {
  it("redacts tokens, headers, JWTs, signed /c/ & /p/ URLs, and confirm fragments from daemon.log and events.log", async () => {
    const ctx = fakeCtx();
    const logDir = join(ctx.home, "logs");
    mkdirSync(logDir, { recursive: true });
    chmodSync(logDir, 0o700);

    const secretLines = [
      "Authorization: Bearer secret_bearer_val",
      "X-OA-Agent-Link-Proof: secret_link_proof",
      "send=oa_send_secret_send_val",
      "sk=oa_sk_secret_sk_val",
      "gw=oagw_u_secret_gw_val",
      "prov=oat_secret_oat_val",
      "oidc=__Host-oa_oidc_secret1234=secret_oidc_val",
      "oidc2=oa_oidc_secret5678=secret_oidc2_val",
      '{"__Host-oa_oidc_AbCdEf1234": "secret_json_oidc_val"}',
      "jwt=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJzZWNyZXQifQ.secret_jwt_sig",
      "url=https://content.example.com/c/secret_c_sig/art1/v1/index.html",
      "url=https://content.example.com/p/secret_p_sig/art1/v1/index.html?k=secret",
      "GET /c/secret_rel_c/art1/v1/index.html HTTP/1.1",
      "GET /p/secret_rel_p/art1/v1/index.html HTTP/1.1",
      "link=https://hq.open-artifacts.app/bus/links/confirm#secret_link_frag",
      "linkq=https://hq.open-artifacts.app/bus/links/confirm?x=1#secret_query_frag",
      "role=https://hq.open-artifacts.app/bus/roles/confirm#secret_role_frag",
      "reach=https://hq.open-artifacts.app/bus/reach/confirm#secret_reach_frag",
    ];
    const benignLines = [
      "2026-12-19T02:00:00.000Z hub_close code=1006 reason=normal",
      '{"event":"ws_close","code": 1006}',
      "{'code': 1006}",
      "code='1006'",
      "loaded /home/leo/p/workspace/c/file.ts",
      "boat_name=float_val",
      "https://hq.open-artifacts.app/a/abc123#heading",
    ];

    writeFileSync(
      join(logDir, "daemon.log"),
      `${[...secretLines, ...benignLines].join("\n")}\n`,
    );
    writeFileSync(
      join(logDir, "events.log"),
      "2026-12-19T02:00:01.000Z err detail=oa_send_secret_event_tok\n",
    );

    expect(await logs(ctx)).toBe(0);
    const output = ctx.out().join("\n");

    expect(output).toContain("[redacted]");
    expect(output).not.toMatch(/secret/i);
    expect(output).not.toContain("eyJhbGci");
    expect(output).not.toMatch(/x-oa-agent-link-proof/i);
    for (const line of benignLines) {
      expect(output).toContain(line);
    }
  });
});
