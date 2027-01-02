// #6175: Settings > My Assistant (`/settings/assistant`, DoR widakdCKUc6oJrxy v8).
// Houses your personal @Assistant identity, model & credits, custom instructions,
// inline Personal Connectors (#connectors), and Library conversation data reset.
// Workspace BYOK controls are strictly separated into Workspace > Workspace AI.

import { AI_CONNECTORS_FLAG, HOSTED_AI_FLAG } from "@oa/shared";
import { Info } from "lucide-react";
import { HostedAssistantSettingsCard } from "../ai/HostedAssistantSettingsCard";
import { useFlag } from "../api/useFlag";
import { useMe } from "../auth/useMe";
import { PersonalConnectorsSection } from "../connectors/Connectors";
import { useDocumentTitle } from "../layout/useDocumentTitle";
import { SettingsCard, SettingsPageHead, STACK } from "./ui";

export function AssistantPage() {
  useDocumentTitle("My Assistant");
  const state = useMe();
  const hostedAiOn = useFlag(HOSTED_AI_FLAG);
  const connectorsOn = useFlag(AI_CONNECTORS_FLAG);

  if (state.status !== "authed") return null;

  return (
    <div className={STACK} data-assistant-settings-page="">
      <SettingsPageHead
        title="My Assistant"
        subtitle="Customize your personal AI assistant, default model, connected apps, and conversation history."
      />

      {hostedAiOn ? (
        <HostedAssistantSettingsCard redesigned />
      ) : (
        <SettingsCard
          id="oa-assistant-disabled"
          title="Built-in Assistant"
          subtitle="Your personal assistant bound to your account permissions."
          action={<span className="oa-sr-pill muted">Off</span>}
        >
          <div className="oa-sr-notice" data-assistant-off-state="">
            <Info aria-hidden="true" />
            <div>
              Built-in Assistant is not enabled on this workspace. Connect an
              external AI app under AI Apps &amp; Access to work with your
              artifacts and memory.
            </div>
          </div>
        </SettingsCard>
      )}

      <div
        id="connectors"
        tabIndex={-1}
        className="min-w-0 scroll-mt-5 focus:outline-none"
      >
        {connectorsOn ? (
          <PersonalConnectorsSection embedded />
        ) : (
          <SettingsCard
            id="oa-connectors-disabled"
            title="Personal Connectors"
            subtitle="Apps only your assistant can read when you ask. Never shared with teammates."
            action={<span className="oa-sr-pill muted">Off</span>}
          >
            <div className="oa-sr-notice" data-connectors-off-state="">
              <Info aria-hidden="true" />
              <div>
                Outbound app connectors (such as Gmail, Google Drive, Linear,
                and GitHub) are not enabled on this workspace yet.
              </div>
            </div>
          </SettingsCard>
        )}
      </div>
    </div>
  );
}
