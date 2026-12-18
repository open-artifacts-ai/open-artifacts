import { MEMORY_MCP_PATH } from "@oa/shared";
import {
  Button,
  Input,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  ToggleGroup,
  ToggleGroupItem,
} from "@oa/ui/shadcn";
import { type Ref, useRef, useState } from "react";
import { useFrozen } from "../auth/permissions";
import { TabStrip } from "../layout/TabStrip";
import { snippets, tokenFile } from "./snippets";
import { Code, copyText, GAP, muted } from "./ui";
import "./mcpSetup.css";

export const MEMORY_MCP_ANCHOR = "memory-mcp";

/** Agent picker over one variant's snippets. Both variants show the same
    agents, so the pick survives a variant switch; an agent without a token
    form (Cursor) gets a note instead. */
export function SnippetTabs({
  mcpUrl,
  variant,
  serverName,
  verifyTool,
  onCopy,
  onChange,
}: {
  mcpUrl: string;
  variant: "oauth" | "token";
  serverName?: string;
  verifyTool?: string;
  onCopy?: (code: string) => void;
  onChange?: () => void;
}) {
  const frozen = useFrozen();
  const all = snippets(mcpUrl, {
    tokenFile: tokenFile(),
    name: serverName,
    verifyTool,
  });
  const note = onCopy ? "oa-mcp-note" : muted;
  const list = all
    .filter((s) => s.variant === "oauth")
    .map(({ agent }) => ({
      agent,
      s: all.find((s) => s.variant === variant && s.agent === agent),
    }));
  const [picked, setPicked] = useState(list[0]?.agent);
  // Values are indexes: Radix builds element ids from them, and agent names
  // have spaces.
  const current = Math.max(
    list.findIndex((s) => s.agent === picked),
    0,
  );
  return (
    <Tabs
      value={String(current)}
      onValueChange={(v) => {
        onChange?.();
        setPicked(list[Number(v)]?.agent);
      }}
      className={`min-w-0 ${GAP}`}
    >
      {/* Nine clients rarely fit: the strip scrolls sideways, with a fade on
          each cut edge and the picked tab kept in view (the viewer panel's
          TabStrip). The hairline is an inset shadow, the underline sits at the
          bottom edge, and the focus ring is inset. */}
      {/* The hairline spans the content. The strip is 8px wider each side
          (px-2 tabs, so the inset focus ring clears the label), and the first
          label still lines up with the content edge. */}
      <div
        data-slot="tab-rule"
        className="shadow-[inset_0_-1px_0_var(--color-border)]"
      >
        <TabStrip tab={String(current)} count={list.length} className="-mx-2">
          <TabsList
            variant="line"
            className="flex w-auto justify-start gap-0 overflow-x-auto overflow-y-hidden rounded-none p-0 [scrollbar-width:none] group-data-[orientation=horizontal]/tabs:h-auto"
          >
            {list.map(({ agent }, i) => (
              <TabsTrigger
                key={agent}
                value={String(i)}
                className="h-[34px] flex-none px-2 text-[length:var(--oa-text-sm)] group-data-[orientation=horizontal]/tabs:after:bottom-0 group-data-[orientation=horizontal]/tabs:after:h-[2px] focus-visible:outline-offset-[-2px]"
              >
                {agent}
              </TabsTrigger>
            ))}
          </TabsList>
        </TabStrip>
      </div>
      {list.map(({ agent, s }, i) => (
        <TabsContent
          key={agent}
          value={String(i)}
          className={
            onCopy
              ? "oa-mcp-code"
              : "grid min-w-0 gap-[var(--oa-space-2)] data-[state=inactive]:hidden"
          }
        >
          {!s ? (
            <p className={onCopy ? undefined : muted}>
              {onCopy
                ? `${agent} uses OAuth. Switch to OAuth for setup instructions.`
                : `${agent} logs in with OAuth, so it doesn't need a token.`}
            </p>
          ) : (
            <>
              {s.hint && <p className={note}>{s.hint}</p>}
              {s.file && <p className={note}>{s.file}</p>}
              {s.language === "text" ? (
                <p className="text-[length:var(--oa-text-sm)]">{s.code}</p>
              ) : onCopy ? (
                <div>
                  <pre>
                    <code>{s.code}</code>
                  </pre>
                  <button
                    type="button"
                    className="oa-mcp-copy"
                    aria-label="Copy setup"
                    disabled={frozen}
                    onClick={() => onCopy(s.code)}
                  >
                    <svg
                      aria-hidden="true"
                      width="16"
                      height="16"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.7"
                    >
                      <rect x="8" y="8" width="13" height="13" rx="2" />
                      <path d="M16 5V4a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h1" />
                    </svg>
                  </button>
                </div>
              ) : (
                <Code
                  code={s.code}
                  label={s.language === "bash" ? "Copy command" : "Copy config"}
                  disabled={frozen}
                  wrap
                />
              )}
              {verifyTool && (
                <p className="oa-mcp-note">
                  Ask your agent to list its tools. Look for{" "}
                  <code>{verifyTool}</code>.
                </p>
              )}
            </>
          )}
        </TabsContent>
      ))}
    </Tabs>
  );
}

const segment =
  "h-[30px] px-[var(--oa-space-3)] text-[length:var(--oa-text-sm)]";

/** #4845. The setup server is independent of the grants and their filter.
 * Main-only keeps the original setup when Memory is off. */
export function McpSetup({
  mcpUrl,
  mode,
  startOnMemory = false,
  memoryToggleRef,
}: {
  mcpUrl: string;
  mode: "main" | "choose" | "memory";
  startOnMemory?: boolean;
  memoryToggleRef?: Ref<HTMLButtonElement>;
}) {
  const frozen = useFrozen();
  const [memorySelected, setMemorySelected] = useState(startOnMemory);
  const memory = mode === "memory" || (mode === "choose" && memorySelected);
  const url = memory ? new URL(MEMORY_MCP_PATH, mcpUrl).href : mcpUrl;
  const [variant, setVariant] = useState<"oauth" | "token">("oauth");
  const [feedback, setFeedback] = useState<"copied" | "error" | null>(null);
  // A slow clipboard write must not confirm a different snippet or server.
  const pending = useRef(0);
  function reset() {
    pending.current++;
    setFeedback(null);
  }
  async function copy(value: string) {
    reset();
    const id = pending.current;
    try {
      await navigator.clipboard.writeText(value);
      if (pending.current === id) setFeedback("copied");
    } catch {
      if (pending.current === id) setFeedback("error");
    }
  }

  return (
    <div
      id={mode === "choose" ? MEMORY_MCP_ANCHOR : undefined}
      className={
        mode === "main" ? "contents" : `oa-mcp-setup grid min-w-0 ${GAP}`
      }
    >
      {mode === "choose" && (
        <>
          <ToggleGroup
            type="single"
            variant="outline"
            size="sm"
            aria-label="MCP server"
            value={memory ? "memory" : "main"}
            onValueChange={(value) => {
              if (!value) return;
              reset();
              setMemorySelected(value === "memory");
              setVariant("oauth");
            }}
          >
            <ToggleGroupItem value="main" className={segment}>
              Main (/mcp)
            </ToggleGroupItem>
            <ToggleGroupItem
              ref={memoryToggleRef}
              value="memory"
              className={segment}
            >
              Memory (/memory/mcp)
            </ToggleGroupItem>
          </ToggleGroup>
          <p className="oa-mcp-note">
            {frozen
              ? "Your plan is read-only. You can review setup instructions."
              : memory
                ? "Private to you. Memory uses a separate sign-in."
                : "Publish artifacts and work with comments."}
          </p>
        </>
      )}
      <div className="flex min-w-0 items-center gap-[var(--oa-space-2)]">
        <Input
          readOnly
          aria-label={
            mode === "main"
              ? "MCP server URL"
              : memory
                ? "Memory MCP URL"
                : "Main MCP URL"
          }
          value={url}
          className="h-[30px] flex-1 text-[length:var(--oa-text-sm)] md:text-[length:var(--oa-text-sm)]"
        />
        {mode !== "main" && <span className="oa-mcp-endpoint">{url}</span>}
        <Button
          variant="outline"
          className="h-[30px] flex-none text-[length:var(--oa-text-sm)]"
          disabled={frozen}
          onClick={() =>
            mode === "main" ? copyText(url, "MCP URL copied") : copy(url)
          }
        >
          Copy URL
        </Button>
      </div>
      <ToggleGroup
        type="single"
        variant="outline"
        size="sm"
        aria-label="Auth method"
        value={variant}
        // Single toggle groups can deselect; keep one method chosen.
        onValueChange={(v) => {
          if (v !== "oauth" && v !== "token") return;
          reset();
          setVariant(v);
        }}
      >
        <ToggleGroupItem value="oauth" className={segment}>
          OAuth
        </ToggleGroupItem>
        <ToggleGroupItem value="token" className={segment}>
          Token
        </ToggleGroupItem>
      </ToggleGroup>
      <SnippetTabs
        mcpUrl={url}
        variant={variant}
        serverName={memory ? "open-artifacts-memory" : undefined}
        verifyTool={memory ? "load_memory" : undefined}
        onCopy={mode === "main" ? undefined : copy}
        onChange={reset}
      />
      {mode !== "main" && (
        <div
          role="status"
          className="oa-mcp-message"
          data-error={feedback === "error"}
        >
          {feedback === "error"
            ? "Couldn’t copy. Select the text and copy it manually."
            : feedback && "Copied"}
        </div>
      )}
    </div>
  );
}
