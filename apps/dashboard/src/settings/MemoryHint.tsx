import { useNavigate } from "@tanstack/react-router";
import { Lock, X } from "lucide-react";
import { useSyncExternalStore } from "react";
import { useBusAgents } from "../api/queries";
import { canUseBus } from "../bus/access";
import {
  useInDesktop,
  useMemoryGrantState,
  useMemorySetup,
} from "./useMemorySetup";
import "./memoryHint.css";

const changed = "oa:memory-hint-dismissed";
const inTab = new Set<string>();

function isDismissed(key: string) {
  try {
    return inTab.has(key) || localStorage.getItem(key) === "1";
  } catch {
    return inTab.has(key);
  }
}

function dismiss(key: string) {
  try {
    localStorage.setItem(key, "1");
  } catch {
    // Keep the other page quiet even when the browser blocks storage.
    inTab.add(key);
  }
  window.dispatchEvent(new Event(changed));
}

function subscribe(notify: () => void) {
  window.addEventListener("storage", notify);
  window.addEventListener(changed, notify);
  return () => {
    window.removeEventListener("storage", notify);
    window.removeEventListener(changed, notify);
  };
}

/** One suggestion per account and workspace. Connections can open its own
 * picker. The live sessions page takes the user to the Memory starter. */
export function MemoryHint({
  onSetup,
  consolidated = false,
}: {
  onSetup?: () => void;
  consolidated?: boolean;
}) {
  const me = useMemorySetup();
  const desktop = useInDesktop();
  const key =
    me && !desktop
      ? `oa.memory.dismissed:${me.instance.appUrl}:${me.user.id}`
      : null;
  const hidden = useSyncExternalStore(
    subscribe,
    () => !key || isDismissed(key),
  );

  // Both the roster and Connected apps already poll this list.
  const bus = useBusAgents(false, consolidated);
  const hasBus = canUseBus(me);
  const live =
    hasBus &&
    bus.isSuccess &&
    bus.data.live &&
    bus.data.agents.some((agent) => agent.state === "live");
  const grants = useMemoryGrantState(!hidden && (Boolean(onSetup) || live));
  const navigate = useNavigate();
  if (
    !key ||
    (hasBus && !bus.isSuccess) ||
    !grants ||
    grants === "memory" ||
    (!live && grants !== "main")
  )
    return null;

  return (
    <div className="oa-memory-hint">
      <Lock size={14} aria-hidden="true" />
      <span>
        {onSetup
          ? "Memory connects separately."
          : "Give your agents private memory."}{" "}
        <button
          type="button"
          className="jump"
          onClick={onSetup ?? (() => void navigate({ to: "/memory" }))}
        >
          {onSetup ? "Set up Memory" : "Open Memory"}
        </button>
      </span>
      <button
        type="button"
        className="hide"
        aria-label="Dismiss Memory suggestion"
        onClick={() => dismiss(key)}
      >
        <X size={15} aria-hidden="true" />
      </button>
    </div>
  );
}
