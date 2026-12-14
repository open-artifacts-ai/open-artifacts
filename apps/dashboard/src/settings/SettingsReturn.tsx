import { useRouter } from "@tanstack/react-router";
import {
  createContext,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
} from "react";
import { useMe } from "../auth/useMe";
import { useMachinesAccess } from "../bus/access";
import { useDesktopWorkspace } from "../layout/DesktopWorkspace";
import { canAdminSpaces, isOrgAdmin } from "./spaces/access";

export const ReturnToWorkspace = createContext(() => {});
const settings = (path: string) => /^\/settings(?:\/|$)/i.test(path);

// Keep the entry point across scope and section changes. The router owns
// the original search (filters, selected item, folder) and history state.
export function SettingsReturn({ children }: { children: ReactNode }) {
  const router = useRouter();
  const { bridge } = useDesktopWorkspace();
  const state = useMe();
  const me = state.status === "authed" ? state.me : null;
  const machines = useMachinesAccess();
  const teamPage = isOrgAdmin(me)
    ? "members"
    : canAdminSpaces(me)
      ? "spaces"
      : machines === "full" || machines === "revoke"
        ? "machines"
        : "profile";
  const previous = useRef<
    | {
        href: string;
        index: number;
        scroll: number;
        windowY: number;
        focus: HTMLElement | null;
      }
    | undefined
  >(undefined);
  useEffect(
    () =>
      router.subscribe(
        "onBeforeNavigate",
        ({ fromLocation: from, toLocation: to }) => {
          if (from && !settings(from.pathname) && settings(to.pathname)) {
            previous.current = {
              href: from.href,
              index: from.state.__TSR_index,
              scroll: document.getElementById("oa-main")?.scrollTop ?? 0,
              windowY: window.scrollY,
              focus:
                document.activeElement instanceof HTMLElement
                  ? document.activeElement
                  : null,
            };
          }
        },
      ),
    [router],
  );
  const back = useCallback(() => {
    const prev = previous.current;
    const delta = prev
      ? prev.index - router.history.location.state.__TSR_index
      : 0;
    if (!prev || delta >= 0) {
      void router.navigate({ to: prev?.href ?? "/", replace: true });
      return;
    }
    const off = router.subscribe("onResolved", ({ toLocation }) => {
      off();
      if (toLocation.href !== prev.href) return;
      requestAnimationFrame(() => {
        const main = document.getElementById("oa-main");
        if (main) main.scrollTop = prev.scroll;
        if (prev.windowY) window.scrollTo(0, prev.windowY);
        (prev.focus?.isConnected ? prev.focus : main)?.focus({
          preventScroll: true,
        });
      });
    });
    router.history.go(delta);
  }, [router]);
  useEffect(() => {
    if (!bridge) return;
    function open(e: Event) {
      e.preventDefault();
      const action = (e as CustomEvent).detail;
      if (action === "return") {
        if (settings(router.state.location.pathname)) back();
        return;
      }
      if (action === "profile" || action === "members")
        void router.navigate({
          to: `/settings/${action === "members" ? teamPage : action}`,
        });
    }
    window.addEventListener("oa-settings", open);
    return () => window.removeEventListener("oa-settings", open);
  }, [bridge, router, back, teamPage]);
  return (
    <ReturnToWorkspace.Provider value={back}>
      {children}
    </ReturnToWorkspace.Provider>
  );
}
