import {
  type LocalStdioConnectorRecord,
  LocalStdioConnectorStore,
  LocalStdioRelaySupervisor,
  type LocalStdioRelaySupervisorOptions,
  type LocalStdioRequestFrame,
  type LocalStdioResponsePayload,
  toAdvertisedLocalStdioConnector,
} from "@oa/bus-ipc";
import {
  type DesktopLocalStdioConnectorInput,
  DesktopLocalStdioConnectorInputSchema,
  normalizeLocalStdioWorkspaceOrigin,
  resolveLocalStdioRegistryPath,
} from "@oa/desktop-core";

export interface DesktopLocalStdioRelayOptions
  extends LocalStdioRelaySupervisorOptions {
  readonly allowDevHttp?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly nowDate?: () => Date;
}

export interface DesktopLocalStdioRelay {
  readonly registryPath: string;
  listForInstance(instanceOrigin: string): readonly LocalStdioConnectorRecord[];
  listAdvertisedForInstance(
    instanceOrigin: string,
  ): ReturnType<typeof toAdvertisedLocalStdioConnector>[];
  upsertForInstance(
    instanceOrigin: string,
    input: DesktopLocalStdioConnectorInput,
  ): Promise<LocalStdioConnectorRecord>;
  removeForInstance(
    instanceOrigin: string,
    connectorId: string,
  ): Promise<boolean>;
  removeAllForInstance(instanceOrigin: string): Promise<number>;
  handleRequest(
    instanceOrigin: string,
    req: Pick<
      LocalStdioRequestFrame,
      "op" | "connector_id" | "tool" | "arguments_json" | "timeout_ms"
    >,
  ): Promise<LocalStdioResponsePayload>;
  readonly activeProcessCount: number;
  shutdownInstance(instanceOrigin: string): Promise<void>;
  shutdownAll(): Promise<void>;
}

/**
 * #5309: Desktop main-process service managing the per-workspace local stdio
 * MCP connector registry (shared with bundled `oa-bus` in `busHome`) and clean
 * child-process lifecycle/teardown on sign-out, workspace removal, and quit.
 */
export function createDesktopLocalStdioRelay(
  busHome: string,
  opts: DesktopLocalStdioRelayOptions = {},
): DesktopLocalStdioRelay {
  const platform = opts.platform ?? process.platform;
  const allowDevHttp = opts.allowDevHttp === true;
  const registryPath = resolveLocalStdioRegistryPath(busHome, platform);
  const store = new LocalStdioConnectorStore(busHome, {
    platform,
    allowDevHttp,
    now: opts.nowDate,
  });
  const supervisor = new LocalStdioRelaySupervisor(store, {
    ...opts,
    platform,
    allowDevHttp,
  });

  const canonical = (origin: string) =>
    normalizeLocalStdioWorkspaceOrigin(origin, { allowDevHttp });

  return {
    registryPath,
    get activeProcessCount() {
      return supervisor.activeProcessCount;
    },
    listForInstance(instanceOrigin: string) {
      return store.listForInstance(canonical(instanceOrigin));
    },
    listAdvertisedForInstance(instanceOrigin: string) {
      return store
        .listForInstance(canonical(instanceOrigin))
        .map((rec) => toAdvertisedLocalStdioConnector(rec, true));
    },
    async upsertForInstance(
      instanceOrigin: string,
      rawInput: DesktopLocalStdioConnectorInput,
    ) {
      const origin = canonical(instanceOrigin);
      const parsed = DesktopLocalStdioConnectorInputSchema.parse(rawInput);
      const saved = store.upsertForInstance(origin, parsed);
      await supervisor.shutdownConnector(origin, saved.id);
      return saved;
    },
    async removeForInstance(instanceOrigin: string, connectorId: string) {
      const origin = canonical(instanceOrigin);
      await supervisor.shutdownConnector(origin, connectorId);
      return store.removeForInstance(origin, connectorId);
    },
    async removeAllForInstance(instanceOrigin: string) {
      const origin = canonical(instanceOrigin);
      await supervisor.shutdownInstance(origin);
      return store.removeAllForInstance(origin);
    },
    handleRequest(instanceOrigin, req) {
      return supervisor.handleRequest(canonical(instanceOrigin), req);
    },
    shutdownInstance(instanceOrigin: string) {
      return supervisor.shutdownInstance(canonical(instanceOrigin));
    },
    shutdownAll() {
      return supervisor.shutdownAll();
    },
  };
}
