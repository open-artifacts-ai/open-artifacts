import { useId, useRef, useState } from "react";
import { useOnboardingEvents } from "../api/onboardingEvents";
import { copyText } from "../settings/ui";
import type { PromptDef } from "./inspirationData";

/** The shelf and gallery share a single clipboard and toast. The same prompt
 * can appear twice, so only the button that initiated a write gets its label. */
export function usePromptCopy() {
  const [copied, setCopied] = useState<string>();
  const attempt = useRef(0);
  const track = useOnboardingEvents();
  const copy = (
    button: HTMLButtonElement,
    text: string,
    message: string,
    calculator = false,
  ) => {
    const number = ++attempt.current;
    // Closing the gallery or changing roles can remove the original button
    // while the browser is still waiting for permission.
    const current = () => number === attempt.current && button.isConnected;
    setCopied(undefined);
    void copyText(
      text,
      message,
      () => {
        if (current()) setCopied(button.id);
        track?.({
          event: "onboarding_prompt_copied",
          source: calculator ? "calculator" : "starter_card",
        });
      },
      { id: "copy-prompt", current },
    );
  };
  return { copied, copy };
}

export type PromptClipboard = ReturnType<typeof usePromptCopy>;

export function PromptCard({
  prompt,
  clipboard,
}: {
  prompt: PromptDef;
  clipboard: PromptClipboard;
}) {
  const id = useId();
  const copied = clipboard.copied === id;
  return (
    <div className="cp-card" data-testid="prompt-card">
      <div className="cp-top">
        <h4 className="cp-title">{prompt.title}</h4>
        <button
          id={id}
          type="button"
          className={`btn xs${copied ? "" : " accent"}`}
          onClick={(event) =>
            clipboard.copy(
              event.currentTarget,
              prompt.text,
              "Prompt copied to clipboard",
              prompt.calculator,
            )
          }
        >
          {copied ? "Copied!" : "Copy prompt"}
        </button>
      </div>
      <p className="cp-quote">&ldquo;{prompt.text}&rdquo;</p>
    </div>
  );
}
