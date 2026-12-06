// #4005 Slice 2: Legal E-Signing host-chrome UI, data-oa-sign parser, and Certificate view.
import {
  createHandlers,
  fixtures,
  type MockSignatureRequest,
} from "@oa/shared/mocks";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";
import { DashboardMeSchema } from "../src/api/contract";
import { CertificateDialog } from "../src/viewer/esigning/CertificateDialog";
import { parseSignBlocks } from "../src/viewer/esigning/parseSignBlocks";
import { RequestSignaturesDialog } from "../src/viewer/esigning/RequestSignaturesDialog";
import { SignDocumentDialog } from "../src/viewer/esigning/SignDocumentDialog";
import { calls, events, installHarness, mount, server } from "./harness";
import { FIRST_LOAD_MS } from "./timeouts";

installHarness();

const LANDING = (() => {
  const found = fixtures.artifacts.find((a) => a.title === "Landing page");
  if (!found) throw new Error("Landing page fixture missing");
  return found;
})();
const ME = fixtures.me;

function makeQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
}

function makePendingRequest(
  overrides: Partial<MockSignatureRequest> = {},
): MockSignatureRequest {
  const id = overrides.id ?? "sreq_pending_1";
  const now = "2026-12-06T12:00:00.000Z";
  return {
    id,
    artifactId: LANDING.id,
    ownerId: ME.user.id,
    version: LANDING.currentVersion,
    contentHash: "a".repeat(64),
    status: "pending",
    supersedesId: null,
    title: LANDING.title,
    message: "Please review and sign.",
    consentTextVersion: "2026-12-06-v1",
    hasCertificate: false,
    certificateKid: null,
    createdAt: now,
    completedAt: null,
    updatedAt: now,
    parties: [
      {
        id: "sp_1",
        requestId: id,
        name: ME.user.name ?? "Alex Rivera",
        email: ME.user.email,
        role: "signer",
        org: "Open Artifacts",
        status: "pending",
        signedAt: null,
        signedUserId: null,
        authMethod: null,
        typedLegalName: null,
        consentAcceptedAt: null,
        createdAt: now,
      },
    ],
    ...overrides,
  };
}

function makeCompletedRequest(
  version: number,
  overrides: Partial<MockSignatureRequest> = {},
): MockSignatureRequest {
  const id = overrides.id ?? `sreq_done_v${version}`;
  const created = "2026-12-05T10:00:00.000Z";
  const signed = "2026-12-05T10:05:00.000Z";
  return {
    id,
    artifactId: LANDING.id,
    ownerId: ME.user.id,
    version,
    contentHash: "b".repeat(64),
    status: "completed",
    supersedesId: null,
    title: LANDING.title,
    message: null,
    consentTextVersion: "2026-12-06-v1",
    hasCertificate: true,
    certificateKid: "oa-sign-2026-01",
    createdAt: created,
    completedAt: signed,
    updatedAt: signed,
    parties: [
      {
        id: "sp_done_1",
        requestId: id,
        name: ME.user.name ?? "Alex Rivera",
        email: ME.user.email,
        role: "signer",
        org: "Open Artifacts",
        status: "signed",
        signedAt: signed,
        signedUserId: ME.user.id,
        authMethod: "magic_link",
        typedLegalName: "Alex Rivera",
        consentAcceptedAt: signed,
        createdAt: created,
      },
    ],
    ...overrides,
  };
}

describe("parseSignBlocks", () => {
  it("extracts valid parties, normalizes emails, deduplicates, and defaults role", () => {
    const html = `
      <div data-oa-sign data-sign-name="  Alice   Smith " data-sign-email="ALICE@Example.COM" data-sign-role="counsel" data-sign-org="Acme Legal"></div>
      <div data-oa-sign data-sign-name="Duplicate Alice" data-sign-email="alice@example.com"></div>
      <div data-oa-sign data-sign-name="Bob Jones" data-sign-email="bob@example.org"></div>
    `;
    expect(parseSignBlocks(html)).toEqual([
      {
        name: "Alice Smith",
        email: "alice@example.com",
        role: "counsel",
        org: "Acme Legal",
      },
      {
        name: "Bob Jones",
        email: "bob@example.org",
        role: "signer",
        org: null,
      },
    ]);
  });

  it("ignores malformed entries and rejects XSS/dangerous attributes safely", () => {
    const html = `
      <div data-oa-sign data-sign-name="<script>alert(1)</script>" data-sign-email="xss@example.com"></div>
      <div data-oa-sign data-sign-name="javascript:alert(1)" data-sign-email="js@example.com"></div>
      <div data-oa-sign data-sign-name="Bad Email" data-sign-email="not-an-email"></div>
      <div data-oa-sign data-sign-name="   " data-sign-email="emptyname@example.com"></div>
      <div data-oa-sign data-sign-name="Clean Signer" data-sign-email="clean@example.com" data-sign-org="<img src=x onerror=alert(1)>"></div>
    `;
    expect(parseSignBlocks(html)).toEqual([
      {
        name: "Clean Signer",
        email: "clean@example.com",
        role: "signer",
        org: null,
      },
    ]);
  });

  it("caps HTML size and inspected [data-oa-sign] nodes for pathological inputs", () => {
    // 105 invalid nodes followed by a valid node -> capped at 100 nodes inspected.
    const manyNodes = `${'<div data-oa-sign data-sign-email="bad"></div>'.repeat(105)}<div data-oa-sign data-sign-name="Late Signer" data-sign-email="late@example.com"></div>`;
    expect(parseSignBlocks(manyNodes)).toEqual([]);

    // Valid node placed beyond 512 KiB HTML cap is ignored.
    const oversized = `${" ".repeat(512 * 1024)}<div data-oa-sign data-sign-name="Beyond Cap" data-sign-email="cap@example.com"></div>`;
    expect(parseSignBlocks(oversized)).toEqual([]);
  });
});

describe("DashboardMeSchema strict boolean flags", () => {
  it("preserves boolean forward-compatible flags and rejects non-boolean flag values", () => {
    const ok = DashboardMeSchema.safeParse({
      ...ME,
      flags: { ...ME.flags, "artifacts.esigning": true },
    });
    expect(ok.success).toBe(true);
    if (ok.success) {
      expect(
        (ok.data.flags as Record<string, unknown>)["artifacts.esigning"],
      ).toBe(true);
    }

    const bad = DashboardMeSchema.safeParse({
      ...ME,
      flags: { ...ME.flags, "artifacts.esigning": "true" },
    });
    expect(bad.success).toBe(false);
  });
});

describe("E-Signing flag gating", () => {
  it("renders nothing and fires 0 signature API calls when artifacts.esigning is OFF", async () => {
    const gets = calls("GET");
    server.use(...createHandlers({ events }));
    mount(`/a/${LANDING.id}`);

    await screen.findByRole(
      "button",
      { name: "More actions" },
      { timeout: FIRST_LOAD_MS },
    );

    expect(gets.some((c) => c.path.includes("/signatures"))).toBe(false);
    expect(document.querySelector("[data-esign-pending-banner]")).toBeNull();
    expect(document.querySelector("[data-esign-completed-bar]")).toBeNull();
    expect(
      document.querySelector("[data-esign-unsigned-version-banner]"),
    ).toBeNull();
  });
});

describe("RequestSignaturesDialog", () => {
  it("submits pre-filled + custom party and blocks double-click via useSingleFlight", async () => {
    const posts = calls("POST");
    let resolvePost!: () => void;
    const gate = new Promise<void>((r) => {
      resolvePost = r;
    });

    server.use(
      http.post("*/api/v1/artifacts/:id/signatures", async ({ request }) => {
        const body = (await request.json()) as {
          parties: {
            name: string;
            email: string;
            role: string;
            org: string | null;
          }[];
        };
        await gate;
        return HttpResponse.json(
          {
            request: makePendingRequest({
              parties: body.parties.map((p, idx) => ({
                id: `sp_${idx}`,
                requestId: "sreq_new_1",
                name: p.name,
                email: p.email,
                role: p.role,
                org: p.org,
                status: "pending",
                signedAt: null,
                signedUserId: null,
                authMethod: null,
                typedLegalName: null,
                consentAcceptedAt: null,
                createdAt: "2026-12-06T12:00:00.000Z",
              })),
            }),
          },
          { status: 201 },
        );
      }),
    );

    const onCreated = vi.fn();
    const onClose = vi.fn();
    const qc = makeQueryClient();

    render(
      <QueryClientProvider client={qc}>
        <RequestSignaturesDialog
          open={true}
          onClose={onClose}
          artifactId={LANDING.id}
          artifactTitle={LANDING.title}
          version={LANDING.currentVersion}
          initialParties={[
            {
              name: "Alice Smith",
              email: "alice@example.com",
              role: "signer",
              org: "Acme",
            },
          ]}
          onCreated={onCreated}
        />
      </QueryClientProvider>,
    );

    expect(screen.getByDisplayValue("Alice Smith")).toBeInTheDocument();
    expect(screen.getByDisplayValue("alice@example.com")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Add signer/i }));
    const nameInputs = screen.getAllByLabelText("Full name");
    const emailInputs = screen.getAllByLabelText("Email");
    const secondName = nameInputs[1];
    const secondEmail = emailInputs[1];
    if (!secondName || !secondEmail)
      throw new Error("Second signer row missing");
    fireEvent.change(secondName, { target: { value: "Bob Jones" } });
    fireEvent.change(secondEmail, {
      target: { value: "bob@example.com" },
    });

    const submitBtn = screen.getByRole("button", {
      name: "Send signature request",
    });
    // Rapid double-click in the same tick before React re-renders isPending.
    fireEvent.click(submitBtn);
    fireEvent.click(submitBtn);

    await waitFor(() =>
      expect(posts.filter((c) => c.path.endsWith("/signatures")).length).toBe(
        1,
      ),
    );

    resolvePost();

    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    expect(onClose).toHaveBeenCalledTimes(1);
    const reqBody = posts.find((c) => c.path.endsWith("/signatures"))?.body as {
      parties: { email: string }[];
    };
    expect(reqBody.parties.map((p) => p.email)).toEqual([
      "alice@example.com",
      "bob@example.com",
    ]);
  });

  it("does not clobber user input or note when initialParties resolves asynchronously", () => {
    const qc = makeQueryClient();
    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <RequestSignaturesDialog
          open={true}
          onClose={() => {}}
          artifactId={LANDING.id}
          artifactTitle={LANDING.title}
          version={LANDING.currentVersion}
          initialParties={[]}
        />
      </QueryClientProvider>,
    );

    // User starts typing before async data-oa-sign fetch resolves.
    fireEvent.change(screen.getByLabelText("Full name"), {
      target: { value: "Manual Signer" },
    });
    fireEvent.change(screen.getByLabelText("Email"), {
      target: { value: "manual@example.com" },
    });
    fireEvent.change(screen.getByLabelText("Note to signers (optional)"), {
      target: { value: "Urgent NDA review" },
    });

    // Async initialParties arrives while the dialog is open.
    rerender(
      <QueryClientProvider client={qc}>
        <RequestSignaturesDialog
          open={true}
          onClose={() => {}}
          artifactId={LANDING.id}
          artifactTitle={LANDING.title}
          version={LANDING.currentVersion}
          initialParties={[
            {
              name: "Parsed Signer",
              email: "parsed@example.com",
              role: "counsel",
              org: "Parsed Corp",
            },
          ]}
        />
      </QueryClientProvider>,
    );

    expect(screen.getByLabelText("Full name")).toHaveValue("Manual Signer");
    expect(screen.getByLabelText("Email")).toHaveValue("manual@example.com");
    expect(screen.getByLabelText("Note to signers (optional)")).toHaveValue(
      "Urgent NDA review",
    );
  });

  it("hydrates untouched rows when initialParties arrives asynchronously without clearing note", () => {
    const qc = makeQueryClient();
    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <RequestSignaturesDialog
          open={true}
          onClose={() => {}}
          artifactId={LANDING.id}
          artifactTitle={LANDING.title}
          version={LANDING.currentVersion}
          initialParties={[]}
        />
      </QueryClientProvider>,
    );

    fireEvent.change(screen.getByLabelText("Note to signers (optional)"), {
      target: { value: "Keep this note" },
    });

    rerender(
      <QueryClientProvider client={qc}>
        <RequestSignaturesDialog
          open={true}
          onClose={() => {}}
          artifactId={LANDING.id}
          artifactTitle={LANDING.title}
          version={LANDING.currentVersion}
          initialParties={[
            {
              name: "Async Signer",
              email: "async@example.com",
              role: "counsel",
              org: "Async LLC",
            },
          ]}
        />
      </QueryClientProvider>,
    );

    expect(screen.getByLabelText("Full name")).toHaveValue("Async Signer");
    expect(screen.getByLabelText("Email")).toHaveValue("async@example.com");
    expect(screen.getByLabelText("Note to signers (optional)")).toHaveValue(
      "Keep this note",
    );
  });
});

describe("Host-chrome Sign & Decline flows", () => {
  it("requires consent, shows live legal name preview, and transitions pending banner to completed", async () => {
    server.use(
      ...createHandlers({
        events,
        esigning: { requests: [makePendingRequest()] },
      }),
    );

    mount(`/a/${LANDING.id}`);

    const reviewBtn = await screen.findByRole(
      "button",
      { name: "Review & Sign" },
      { timeout: FIRST_LOAD_MS },
    );
    fireEvent.click(reviewBtn);

    const dialog = await screen.findByRole("dialog", { name: "Sign document" });
    const signBtn = within(dialog).getByRole("button", {
      name: "Sign document",
    });
    expect(signBtn).toBeDisabled();

    const nameInput = within(dialog).getByLabelText("Full legal name");
    fireEvent.change(nameInput, { target: { value: "Alex Legal Rivera" } });
    expect(
      dialog.querySelector("[data-esign-signature-preview]"),
    ).toHaveTextContent("Alex Legal Rivera");
    expect(signBtn).toBeDisabled();

    const consent = within(dialog).getByRole("checkbox");
    fireEvent.click(consent);
    expect(signBtn).toBeEnabled();

    fireEvent.click(signBtn);

    await waitFor(() =>
      expect(
        document.querySelector("[data-esign-completed-bar]"),
      ).not.toBeNull(),
    );
    expect(
      screen.getByRole("button", { name: "View Certificate" }),
    ).toBeInTheDocument();
  });

  it("supports declining a pending request", async () => {
    const posts = calls("POST");
    server.use(
      ...createHandlers({
        events,
        esigning: { requests: [makePendingRequest()] },
      }),
    );

    mount(`/a/${LANDING.id}`);

    const declineCta = await screen.findByRole(
      "button",
      { name: "Decline" },
      { timeout: FIRST_LOAD_MS },
    );
    fireEvent.click(declineCta);

    const dialog = await screen.findByRole("dialog", {
      name: "Decline signature request",
    });
    fireEvent.change(
      within(dialog).getByLabelText("Reason for declining (optional)"),
      { target: { value: "Need updated payment terms" } },
    );
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Confirm decline" }),
    );

    await waitFor(() =>
      expect(posts.some((c) => c.path.endsWith("/decline"))).toBe(true),
    );
    await waitFor(() =>
      expect(document.querySelector("[data-esign-pending-banner]")).toBeNull(),
    );
  });

  it("displays a clear error alert on 403 human_session_required", async () => {
    server.use(
      ...createHandlers({
        events,
        esigning: {
          requests: [makePendingRequest()],
          humanSession: false,
        },
      }),
    );

    const qc = makeQueryClient();
    render(
      <QueryClientProvider client={qc}>
        <SignDocumentDialog
          open={true}
          onClose={() => {}}
          artifactId={LANDING.id}
          request={makePendingRequest()}
          signerEmail={ME.user.email}
          signerName={ME.user.name}
        />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.change(screen.getByLabelText("Full legal name"), {
      target: { value: "Alex Rivera" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Sign document" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/interactive human browser session/i);
  });
});

describe("Version isolation", () => {
  it("shows unsigned notice on newer version and NEVER shows an older version's Signed badge", async () => {
    const olderSignedVersion = Math.max(1, LANDING.currentVersion - 1);
    const currentVersion =
      olderSignedVersion === LANDING.currentVersion
        ? LANDING.currentVersion + 1
        : LANDING.currentVersion;
    const req = makeCompletedRequest(
      olderSignedVersion === currentVersion ? 1 : olderSignedVersion,
    );
    // Ensure req.version !== LANDING.currentVersion
    req.version = LANDING.currentVersion === 1 ? 2 : LANDING.currentVersion - 1;

    server.use(
      ...createHandlers({
        events,
        esigning: { requests: [req] },
      }),
    );

    mount(`/a/${LANDING.id}`);

    const notice = await waitFor(
      () => {
        const el = document.querySelector(
          "[data-esign-unsigned-version-banner]",
        );
        expect(el).not.toBeNull();
        return el as HTMLElement;
      },
      { timeout: FIRST_LOAD_MS },
    );

    expect(notice).toHaveTextContent(
      `v${LANDING.currentVersion} is unsigned (v${req.version} was signed)`,
    );
    expect(document.querySelector("[data-esign-completed-bar]")).toBeNull();
  });
});

describe("CertificateDialog", () => {
  it("renders Ed25519 certificate details and copies verification JSON", async () => {
    const completed = makeCompletedRequest(LANDING.currentVersion);
    server.use(
      ...createHandlers({
        events,
        esigning: { requests: [completed] },
      }),
    );

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const qc = makeQueryClient();
    render(
      <QueryClientProvider client={qc}>
        <CertificateDialog
          open={true}
          onClose={() => {}}
          artifactId={LANDING.id}
          requestId={completed.id}
        />
      </QueryClientProvider>,
    );

    const certEl = await waitFor(() => {
      const el = document.querySelector("[data-esign-certificate]");
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });

    expect(certEl).toHaveTextContent("oa-sign-2026-01");
    expect(certEl).toHaveTextContent("EdDSA");
    expect(certEl).toHaveTextContent("raw-file-v1");
    expect(certEl).toHaveTextContent(completed.contentHash);
    expect(certEl).toHaveTextContent("Alex Rivera");
    expect(certEl).toHaveTextContent(ME.user.email);
    expect(certEl).toHaveTextContent("Certificate sealed (Ed25519)");

    fireEvent.click(
      screen.getByRole("button", { name: /Copy verification JSON/i }),
    );
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const copied = JSON.parse(String(writeText.mock.calls[0]?.[0] ?? "")) as {
      alg: string;
      kid: string;
      contentHash: string;
      signature: string;
    };
    expect(copied.alg).toBe("EdDSA");
    expect(copied.kid).toBe("oa-sign-2026-01");
    expect(copied.contentHash).toBe(completed.contentHash);
    expect(copied.signature).toBeTruthy();
  });
});
