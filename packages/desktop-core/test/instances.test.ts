import { describe, expect, it } from "vitest";
import {
  addInstanceToRegistry,
  assertOAuthCallbackOriginMatch,
  createEmptyRegistryState,
  DuplicateInstanceOriginError,
  describeInstanceIsolation,
  getConnectorInstanceGrants,
  hasConnectorGrant,
  InstanceNotFoundError,
  IpcValidationError,
  isServerPartition,
  listDuplicateLabels,
  migrateLegacySingleInstanceState,
  originTokenKey,
  PARTITION_SERVERS,
  PendingChangesError,
  partitionForInstanceOrigin,
  removeInstanceFromRegistry,
  setConnectorInstanceGrants,
  signOutInstanceInRegistry,
  switchActiveInstance,
  updateInstanceSavedTabs,
  updateInstanceStatus,
  validateCanonicalInstanceOrigin,
  validateInstanceRegistryState,
  validateIpcRequest,
  webPreferencesForZone,
} from "../src/index.ts";

const VALID_SENDER = {
  url: "app://desktop/index.html",
  isMainFrame: true,
} as const;

describe("multi-instance core isolation (#4283)", () => {
  describe("canonical origin validation", () => {
    it("normalizes valid HTTPS origins and optional bare hostnames", () => {
      expect(
        validateCanonicalInstanceOrigin("HTTPS://HQ.Open-Artifacts.App:443/"),
      ).toBe("https://hq.open-artifacts.app");
      expect(
        validateCanonicalInstanceOrigin("team.example.com", {
          allowBareHost: true,
        }),
      ).toBe("https://team.example.com");
      expect(
        validateCanonicalInstanceOrigin("https://oa.example.org:8443"),
      ).toBe("https://oa.example.org:8443");
    });

    it("rejects malformed, non-HTTPS, path/query/hash, credentialed, and bare single-label hosts", () => {
      for (const bad of [
        "",
        "   ",
        "not a url",
        "http://hq.open-artifacts.app",
        "http://localhost:8787",
        "https://intranet",
        "https://user:pass@hq.example.com",
        "https://user@hq.example.com",
        "https://hq.example.com/subpath",
        "https://hq.example.com/?a=1",
        "https://hq.example.com/#frag",
        "https://bad-.example.com",
        "https://-bad.example.com",
        "https://bad..example.com",
        "https://0",
        "https://2130706433",
        "https://0x7f000001",
        "https://0177.0.0.1",
        "javascript:alert(1)",
        "file:///etc/passwd",
        "https://hq.example.com\n",
      ]) {
        expect(() => validateCanonicalInstanceOrigin(bad)).toThrow();
      }
      expect(() =>
        validateCanonicalInstanceOrigin("http://2130706433:8787", {
          allowDevHttp: true,
        }),
      ).toThrow();
    });

    it("permits loopback HTTP only when allowDevHttp is true", () => {
      expect(
        validateCanonicalInstanceOrigin("http://localhost:8787", {
          allowDevHttp: true,
        }),
      ).toBe("http://localhost:8787");
      expect(
        validateCanonicalInstanceOrigin("http://127.0.0.1:8787/", {
          allowDevHttp: true,
        }),
      ).toBe("http://127.0.0.1:8787");
      expect(() =>
        validateCanonicalInstanceOrigin("http://example.com", {
          allowDevHttp: true,
        }),
      ).toThrow();
      expect(() =>
        validateCanonicalInstanceOrigin("http://localhost:8787/path", {
          allowDevHttp: true,
        }),
      ).toThrow();
    });
  });

  describe("partition, keychain & OAuth origin isolation", () => {
    it("produces distinct deterministic Electron partitions per canonical origin", () => {
      const hqA = partitionForInstanceOrigin("https://hq.open-artifacts.app");
      const hqB = partitionForInstanceOrigin(
        "HTTPS://HQ.OPEN-ARTIFACTS.APP:443/",
      );
      const personal = partitionForInstanceOrigin(
        "https://personal.example.org",
      );

      expect(hqA).toBe(hqB);
      expect(hqA).toMatch(/^persist:oa-[a-f0-9]{24}$/);
      expect(hqA).not.toBe(personal);
      expect(hqA).not.toBe(PARTITION_SERVERS);
      expect(isServerPartition(hqA)).toBe(true);
      expect(isServerPartition(PARTITION_SERVERS)).toBe(true);
      expect(isServerPartition("persist:oa-local-pages")).toBe(false);
    });

    it("wires per-instance partitions into webPreferencesForZone while preserving default", () => {
      const defaultPrefs = webPreferencesForZone("server");
      expect(defaultPrefs.partition).toBe(PARTITION_SERVERS);

      const hqPrefs = webPreferencesForZone("server", {
        instanceOrigin: "https://hq.open-artifacts.app",
      });
      const studioPrefs = webPreferencesForZone("server", {
        instanceOrigin: "https://studio.example.org",
      });
      expect(hqPrefs.partition).not.toBe(studioPrefs.partition);
      expect(hqPrefs.partition).not.toBe(PARTITION_SERVERS);
      expect(hqPrefs.sandbox).toBe(true);
      expect(hqPrefs.contextIsolation).toBe(true);
      expect(hqPrefs.nodeIntegration).toBe(false);
      expect(hqPrefs.preload).toBeUndefined();
    });

    it("scopes OS keychain token keys strictly by opaque instanceId", () => {
      expect(originTokenKey("inst_abc123")).toBe(
        "instance_inst_abc123_session_token",
      );
      expect(originTokenKey("inst_a")).not.toBe(originTokenKey("inst_b"));
      expect(() => originTokenKey("../evil")).toThrow();
      expect(() => originTokenKey("")).toThrow();
    });

    it("rejects OAuth callback origin mismatches", () => {
      expect(
        assertOAuthCallbackOriginMatch(
          "https://hq.open-artifacts.app",
          "HTTPS://HQ.OPEN-ARTIFACTS.APP:443",
        ),
      ).toBe("https://hq.open-artifacts.app");
      expect(() =>
        assertOAuthCallbackOriginMatch(
          "https://hq.open-artifacts.app",
          "https://evil.example.org",
        ),
      ).toThrow(/mismatch/i);
    });
  });

  describe("registry migration, grants, switching, sign-out & removal", () => {
    it("migrates legacy single-instance state preserving existing AI app grants", () => {
      const empty = migrateLegacySingleInstanceState({
        instanceOrigin: null,
        connectedConnectorIds: ["vscode"],
      });
      expect(empty.instances).toHaveLength(0);
      expect(empty.activeInstanceId).toBeNull();

      const migrated = migrateLegacySingleInstanceState({
        instanceOrigin: "https://hq.open-artifacts.app",
        connectedConnectorIds: ["claude-code", "vscode", "unknown-id"],
        now: 1000,
      });
      expect(migrated.instances).toHaveLength(1);
      const [hq] = migrated.instances;
      if (!hq) throw new Error("Expected migrated instance");
      expect(migrated.activeInstanceId).toBe(hq.instanceId);
      expect(hasConnectorGrant(migrated, "claude-code", hq.instanceId)).toBe(
        true,
      );
      expect(hasConnectorGrant(migrated, "vscode", hq.instanceId)).toBe(true);
      expect(Object.keys(migrated.connectorGrants)).toEqual([
        "claude-code",
        "vscode",
      ]);

      // Adding a second instance MUST start unchecked (no inherited grants).
      const added = addInstanceToRegistry(migrated, {
        origin: "https://personal.example.org",
        status: "connected",
        now: 2000,
      });
      const personal = added.instance;
      expect(
        hasConnectorGrant(added.state, "claude-code", personal.instanceId),
      ).toBe(false);
      expect(
        hasConnectorGrant(added.state, "vscode", personal.instanceId),
      ).toBe(false);
      expect(hasConnectorGrant(added.state, "claude-code", hq.instanceId)).toBe(
        true,
      );
    });

    it("rejects duplicate canonical origins", () => {
      const base = createEmptyRegistryState();
      const first = addInstanceToRegistry(base, {
        origin: "https://hq.open-artifacts.app",
      });
      expect(() =>
        addInstanceToRegistry(first.state, {
          origin: "HTTPS://hq.open-artifacts.app:443/",
        }),
      ).toThrow(DuplicateInstanceOriginError);
    });

    it("switching active instance never alters AI grants or background status", () => {
      let state = migrateLegacySingleInstanceState({
        instanceOrigin: "https://hq.open-artifacts.app",
        connectedConnectorIds: ["vscode"],
      });
      const [hq] = state.instances;
      if (!hq) throw new Error("Expected HQ instance");
      const second = addInstanceToRegistry(state, {
        origin: "https://studio.example.org",
        status: "connected",
      });
      state = second.state;
      const studio = second.instance;

      const switched = switchActiveInstance(state, studio.instanceId);
      expect(switched.activeInstanceId).toBe(studio.instanceId);
      expect(switched.connectorGrants).toEqual(state.connectorGrants);
      expect(
        switched.instances.find((i) => i.instanceId === hq.instanceId)?.status,
      ).toBe("connected");
      expect(hasConnectorGrant(switched, "vscode", hq.instanceId)).toBe(true);
      expect(hasConnectorGrant(switched, "vscode", studio.instanceId)).toBe(
        false,
      );
    });

    it("blocks both sign-out and removal when pending changes exist", () => {
      const first = addInstanceToRegistry(createEmptyRegistryState(), {
        origin: "https://hq.open-artifacts.app",
        status: "connected",
      });
      const hq = first.instance;
      const withGrants = setConnectorInstanceGrants(first.state, "cursor", [
        hq.instanceId,
      ]);

      expect(() =>
        signOutInstanceInRegistry(withGrants, hq.instanceId, 3),
      ).toThrow(PendingChangesError);
      expect(() =>
        removeInstanceFromRegistry(withGrants, hq.instanceId, 1),
      ).toThrow(PendingChangesError);

      try {
        removeInstanceFromRegistry(withGrants, hq.instanceId, 2);
      } catch (err) {
        expect(err).toBeInstanceOf(PendingChangesError);
        const pending = err as PendingChangesError;
        expect(pending.code).toBe("PENDING_LOCAL_CHANGES");
        expect(pending.pendingCount).toBe(2);
        expect(pending.origin).toBe("https://hq.open-artifacts.app");
      }

      const signedOut = signOutInstanceInRegistry(withGrants, hq.instanceId, 0);
      expect(signedOut.instances[0]?.status).toBe("paused");
      expect(
        hasConnectorGrant(signedOut, "cursor", hq.instanceId, {
          requireConnected: true,
        }),
      ).toBe(false);

      const removed = removeInstanceFromRegistry(signedOut, hq.instanceId, 0);
      expect(removed.instances).toHaveLength(0);
      expect(removed.activeInstanceId).toBeNull();
      expect(getConnectorInstanceGrants(removed, "cursor")).toEqual([]);
    });

    it("isolates saved tabs strictly to each instance origin and flags duplicate labels", () => {
      let state = addInstanceToRegistry(createEmptyRegistryState(), {
        origin: "https://hq.open-artifacts.app",
        label: "Work",
        status: "connected",
      }).state;
      const [hq] = state.instances;
      if (!hq) throw new Error("Expected HQ instance");
      const other = addInstanceToRegistry(state, {
        origin: "https://work.example.org",
        label: "work",
        status: "connected",
      });
      state = other.state;
      expect(listDuplicateLabels(state)).toEqual(["work"]);

      const updated = updateInstanceSavedTabs(state, hq.instanceId, {
        urls: [
          "https://work.example.org/a/leaked",
          "https://hq.open-artifacts.app/auth/login",
          "https://hq.open-artifacts.app/a/doc1?token=secret",
          "https://hq.open-artifacts.app/a/doc2",
          "https://hq.open-artifacts.app/inbox",
        ],
        activeIndex: 4,
      });
      const saved = updated.instances.find(
        (i) => i.instanceId === hq.instanceId,
      )?.savedTabs;
      expect(saved).toEqual({
        urls: [
          "https://hq.open-artifacts.app/a/doc2",
          "https://hq.open-artifacts.app/inbox",
        ],
        activeIndex: 1,
      });
      expect(() =>
        setConnectorInstanceGrants(updated, "not-a-connector" as "vscode", [
          hq.instanceId,
        ]),
      ).toThrow();

      const reloaded = validateInstanceRegistryState(updated);
      expect(reloaded.instances).toHaveLength(2);
      expect(describeInstanceIsolation(hq).host).toBe("hq.open-artifacts.app");

      expect(() => switchActiveInstance(reloaded, "inst_missing")).toThrow(
        InstanceNotFoundError,
      );
      expect(() =>
        updateInstanceStatus(reloaded, "inst_missing", "paused"),
      ).toThrow(InstanceNotFoundError);
    });
  });

  describe("multi-instance IPC contract validation", () => {
    it("validates sender and strict schemas on all instances:* channels", () => {
      expect(
        validateIpcRequest("instances:list", {}, { sender: VALID_SENDER }),
      ).toEqual({});
      expect(
        validateIpcRequest(
          "instances:add",
          { origin: "team.example.com", label: "Team", setActive: true },
          { sender: VALID_SENDER },
        ),
      ).toEqual({
        origin: "https://team.example.com",
        label: "Team",
        setActive: true,
      });
      expect(
        validateIpcRequest(
          "instances:set-connector-grants",
          { connectorId: "vscode", instanceIds: ["inst_1", "inst_2"] },
          { sender: VALID_SENDER },
        ),
      ).toEqual({ connectorId: "vscode", instanceIds: ["inst_1", "inst_2"] });
      expect(
        validateIpcRequest(
          "instances:remove-folder",
          { instanceId: "inst_1", folderId: "fld_1" },
          { sender: VALID_SENDER },
        ),
      ).toEqual({ instanceId: "inst_1", folderId: "fld_1" });

      // Untrusted sender rejected on every multi-instance command.
      expect(() =>
        validateIpcRequest(
          "instances:switch",
          { instanceId: "inst_1" },
          {
            sender: { url: "https://hq.open-artifacts.app", isMainFrame: true },
          },
        ),
      ).toThrow(IpcValidationError);
      expect(() =>
        validateIpcRequest(
          "instances:list",
          {},
          { sender: { url: "app://desktop/index.html", isMainFrame: false } },
        ),
      ).toThrow(IpcValidationError);

      // Path traversal / extra properties / bad origins rejected.
      expect(() =>
        validateIpcRequest(
          "instances:add",
          { origin: "https://hq.example.com/sub" },
          { sender: VALID_SENDER },
        ),
      ).toThrow(IpcValidationError);
      expect(() =>
        validateIpcRequest(
          "instances:remove",
          { instanceId: "../etc/passwd" },
          { sender: VALID_SENDER },
        ),
      ).toThrow(IpcValidationError);
      expect(() =>
        validateIpcRequest(
          "instances:pick-and-add-folder",
          { instanceId: "inst_1", path: "/Users/leo/secret" },
          { sender: VALID_SENDER },
        ),
      ).toThrow(IpcValidationError);
      expect(() =>
        validateIpcRequest(
          "instances:set-connector-grants",
          { connectorId: "chatgpt", instanceIds: ["inst_1"] },
          { sender: VALID_SENDER },
        ),
      ).toThrow(IpcValidationError);
      expect(() =>
        validateIpcRequest(
          "instances:set-connector-grants",
          { connectorId: "gemini", instanceIds: ["inst_1"] },
          { sender: VALID_SENDER },
        ),
      ).toThrow(IpcValidationError);
    });
  });
});
