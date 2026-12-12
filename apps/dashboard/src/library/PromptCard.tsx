import { useState } from "react";
import { copyText } from "../settings/ui";
import type { PromptDef } from "./inspirationData";

export function PromptCard({ prompt }: { prompt: PromptDef }) {
  const [copied, setCopied] = useState(false);

  return (
    <div className="cp-card" data-testid="prompt-card">
      <div className="cp-top">
        <h4 className="cp-title">{prompt.title}</h4>
        <button
          type="button"
          className={`btn xs${copied ? "" : " accent"}`}
          onClick={() => {
            copyText(prompt.text, "Prompt copied to clipboard");
            setCopied(true);
          }}
        >
          {copied ? "Copied!" : "Copy prompt"}
        </button>
      </div>
      <p className="cp-quote">&ldquo;{prompt.text}&rdquo;</p>
    </div>
  );
}
