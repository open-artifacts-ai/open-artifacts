import { useRef, useState } from "react";
import { useOnboardingEvents } from "../api/onboardingEvents";
import { copyText } from "../settings/ui";
import type { PromptDef } from "./inspirationData";

/** All the prompts on a shelf share one clipboard. A retry clears the previous
 * label immediately, and a late response can't replace newer feedback. */
export function usePromptCopy() {
  const [copied, setCopied] = useState<string>();
  const attempt = useRef(0);
  const track = useOnboardingEvents();
  const copy = (text: string, message: string, calculator = false) => {
    const number = ++attempt.current;
    const current = () => number === attempt.current;
    setCopied(undefined);
    void copyText(
      text,
      message,
      () => {
        if (current()) setCopied(text);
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

export function PromptCard({
  prompt,
  clipboard,
}: {
  prompt: PromptDef;
  clipboard: ReturnType<typeof usePromptCopy>;
}) {
  const copied = clipboard.copied === prompt.text;
  return (
    <div className="cp-card" data-testid="prompt-card">
      <div className="cp-top">
        <h4 className="cp-title">{prompt.title}</h4>
        <button
          type="button"
          className={`btn xs${copied ? "" : " accent"}`}
          onClick={() =>
            clipboard.copy(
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
