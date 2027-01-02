// #3533 slice 1: Settings › Agents. Everything the redesigned Agents page no
// longer carries (Leo's pick, 2026-11-26: "List plus a side panel"): the apps
// you let in, Projects (today's Agents › Namespaces) and Roles and access.
// Plain sections on the Settings page, no inner box and no tabs of its own
// (mockup tajqieSRhov2WcKy, Screen 2).
import { HOSTED_AI_FLAG, SETTINGS_REDESIGN_FLAG } from "@oa/shared";
import { HostedAssistantSettingsCard } from "../../ai/HostedAssistantSettingsCard";
import { useFlag } from "../../api/useFlag";
import { useDocumentTitle } from "../../layout/useDocumentTitle";
import { AppsYouLetIn } from "./Apps";
import { Projects } from "./Projects";
import { RolesAndAccess } from "./RolesAndAccess";

/** A section people can link to (`/settings/agents#projects`). */
const Section = ({
  id,
  first = false,
  children,
}: {
  id: string;
  first?: boolean;
  children: React.ReactNode;
}) => (
  <div
    id={id}
    tabIndex={-1}
    className={`min-w-0 scroll-mt-[var(--oa-space-5)] focus:outline-none${
      first ? "" : " border-t pt-[var(--oa-space-5)]"
    }`}
  >
    {children}
  </div>
);

export function AgentsSettings({ ns }: { ns?: string }) {
  useDocumentTitle("Agents");
  const hostedAiOn = useFlag(HOSTED_AI_FLAG);
  const redesign = useFlag(SETTINGS_REDESIGN_FLAG);
  const showLegacyAssistant = hostedAiOn && !redesign;
  return (
    <div className="grid min-w-0 gap-[var(--oa-space-5)]">
      {showLegacyAssistant && (
        <Section id="assistant" first>
          <HostedAssistantSettingsCard />
        </Section>
      )}
      <Section id="apps" first={!showLegacyAssistant}>
        <AppsYouLetIn />
      </Section>
      <Section id="projects">
        <Projects ns={ns} />
      </Section>
      <Section id="roles">
        <RolesAndAccess />
      </Section>
    </div>
  );
}
