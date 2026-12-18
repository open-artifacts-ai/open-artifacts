import type { TenantConfig } from "../../src/multitenant/env.js";

export function tenant(installId: string): TenantConfig {
  return {
    installId,
    vars: {
      APP_HOST: `${installId}.example.com`,
      CONTENT_HOST: `${installId}.example.net`,
      OWNER_EMAIL: `${installId}@example.org`,
      SESSION_SECRET: `session-test-only-01234567890123456789-${installId}`,
      CONTENT_SIGNING_KEY: `content-test-only-01234567890123456789-${installId}`,
      ACCESS_CLIENT_SECRET: "test-only",
      PLAN: "paid",
    },
  };
}
