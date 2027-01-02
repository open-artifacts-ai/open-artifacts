import type { DesktopSettingsSection } from "@oa/desktop-core";
import { SETTINGS_REDESIGN_FLAG } from "@oa/shared";
import { useRouter } from "@tanstack/react-router";
import {
  createContext,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { useFlag } from "../api/useFlag";
import { useMe } from "../auth/useMe";
import { useMachinesAccess } from "../bus/access";
import { useDesktopWorkspace } from "../layout/DesktopWorkspace";
import { isOrgAdmin } from "./spaces/access";

export const DesktopScope = createContext(false);
export const DesktopSettingsSectionContext = createContext<{
  section: DesktopSettingsSection;
  setSection: (section: DesktopSettingsSection) => void;
}>({ section: "apps", setSection: () => {} });
export const ReturnToWorkspace = createContext(() => {});
export const SettingsBannersContext = createContext<ReactNode>(null);

const settings = (path: string) => /^\/settings(?:\/|$)/i.test(path);

// Keep the entry point across scope and section changes. The router owns
// the original search (filters, selected item, folder) and history state.
export function SettingsReturn({ children }: { children: ReactNode }) {
  const router = useRouter();
  const [desktop, setDesktop] = useState(false);
  const [desktopSection, setDesktopSection] =
    useState<DesktopSettingsSection>("apps");
  const { bridge } = useDesktopWorkspace();
  const state = useMe();
  const me = state.status === "authed" ? state.me : null;
  const machines = useMachinesAccess();
  const redesign = useFlag(SETTINGS_REDESIGN_FLAG);
  useEffect(() => {
    document.documentElement.dataset.oaSettingsRedesign = redesign ? "1" : "0";
    return () => {
      delete document.documentElement.dataset.oaSettingsRedesign;
    };
  }, [redesign]);
  const teamPage = isOrgAdmin(me)
    ? "members"
    : !redesign && (machines === "full" || machines === "revoke")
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
          setDesktop(false);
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
    setDesktop(false);
    if (!settings(router.state.location.pathname)) return;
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
      const action = (e as CustomEvent).detail;
      if (
        typeof action === "string" &&
        (action === "desktop" || action.startsWith("desktop:"))
      ) {
        if (
          !bridge?.reportSettingsSlot ||
          !me ||
          me.user.role === "guest" ||
          !document.querySelector("#oa-main .oa-page")
        )
          return;
        e.preventDefault();
        const rawSection =
          action === "desktop" ? "apps" : action.slice("desktop:".length);
        const syncedSection: DesktopSettingsSection =
          rawSection === "apps" ||
          rawSection === "folders" ||
          rawSection === "workspaces" ||
          rawSection === "app-updates"
            ? rawSection
            : "apps";
        setDesktopSection(syncedSection);
        setDesktop(true);
        return;
      }
      if (!["profile", "members", "return", "dismiss"].includes(action)) return;
      e.preventDefault();
      setDesktop(false);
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
  }, [bridge, router, back, teamPage, me]);
  return (
    <ReturnToWorkspace.Provider value={back}>
      <DesktopSettingsSectionContext.Provider
        value={{ section: desktopSection, setSection: setDesktopSection }}
      >
        <DesktopScope.Provider value={desktop}>
          {children}
        </DesktopScope.Provider>
      </DesktopSettingsSectionContext.Provider>
    </ReturnToWorkspace.Provider>
  );
}
