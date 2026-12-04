import {
  ASK_LABEL_MAX,
  ASK_QUESTION_MAX,
  ASK_TO_MAX,
  type PersonAsk,
} from "@oa/shared";
import { Button, Textarea } from "@oa/ui/shadcn";
import { useId, useState } from "react";
import { useMentionCandidates } from "./people";

type Person = { id: string; name: string };
const self: Person = { id: "me", name: "Me" };
const optionLabels = ["Option 1", "Option 2", "Option 3", "Option 4"] as const;
const field = "rounded-md border bg-background px-2 py-1 text-sm";

function People({
  id,
  threadId,
  label,
  selected,
  onChange,
  limit,
  decider = false,
  exclude = [],
}: {
  id: string;
  threadId?: string;
  label: string;
  selected: Person[];
  onChange: (p: Person[]) => void;
  limit: number;
  decider?: boolean;
  exclude?: string[];
}) {
  const [query, setQuery] = useState<string | null>(null);
  const { items, settled } = useMentionCandidates(
    id,
    query,
    true,
    threadId,
    undefined,
    decider,
  );
  const options = [
    ...(!query || self.name.toLowerCase().includes(query.trim().toLowerCase())
      ? [self]
      : []),
    ...items.flatMap((p) =>
      p.kind === "user" && p.id && !p.me && p.canRead !== false && !p.invited
        ? [{ id: p.id, name: p.name }]
        : [],
    ),
  ].filter(
    (p) => !exclude.includes(p.id) && !selected.some((s) => s.id === p.id),
  );
  return (
    <fieldset className="flex flex-col gap-1">
      <legend>{label}</legend>
      <div className="flex flex-wrap gap-1">
        {selected.map((p) => (
          <Button
            type="button"
            key={p.id}
            size="xs"
            variant="outline"
            aria-label={`Remove ${p.name} from ${label}`}
            onClick={() => onChange(selected.filter((s) => s.id !== p.id))}
          >
            {p.name} ×
          </Button>
        ))}
      </div>
      {(decider || selected.length < limit) && (
        <input
          className={field}
          aria-label={`Search ${label}`}
          placeholder="Find a person"
          value={query ?? ""}
          maxLength={40}
          onFocus={() => setQuery(query ?? "")}
          onChange={(e) => setQuery(e.target.value)}
        />
      )}
      {query !== null && (
        <div className="flex flex-wrap gap-1">
          {options.map((p) => (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              key={p.id}
              onClick={() => {
                onChange(decider ? [p] : [...selected, p]);
                setQuery(null);
              }}
            >
              {p.name}
            </Button>
          ))}
          {settled && !options.length && <span>No matching people</span>}
        </div>
      )}
    </fieldset>
  );
}

export function PersonAskForm({
  id,
  threadId,
  submit,
}: {
  id: string;
  threadId?: string;
  submit: (question: string, ask: PersonAsk) => Promise<void>;
}) {
  const questionId = useId();
  const [question, setQuestion] = useState("");
  const [options, setOptions] = useState(["", ""]);
  const [signoff, setSignoff] = useState(false);
  const [decider, setDecider] = useState<Person[]>([self]);
  const [also, setAlso] = useState<Person[]>([]);
  const [signers, setSigners] = useState<Person[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const alsoLimit = ASK_TO_MAX - (decider[0]?.id === "me" ? 1 : 2);
  const ready =
    !!question.trim() &&
    (signoff
      ? signers.length > 0
      : decider.length === 1 &&
        also.length <= alsoLimit &&
        options.every((s) => s.trim()));
  return (
    <form
      className="flex flex-col gap-2 rounded-md border p-2 text-sm"
      onSubmit={async (e) => {
        e.preventDefault();
        if (!ready || busy) return;
        setError("");
        setBusy(true);
        try {
          await submit(
            question.trim(),
            signoff
              ? { shape: "signoff", signers: signers.map((p) => p.id) }
              : {
                  options: options.map((s) => s.trim()),
                  decider: decider[0]?.id ?? "me",
                  alsoAsk: also.map((p) => p.id),
                },
          );
        } catch (e) {
          setError(e instanceof Error ? e.message : "Could not post this ask");
        } finally {
          setBusy(false);
        }
      }}
    >
      <label htmlFor={questionId}>
        Question
        <Textarea
          id={questionId}
          required
          maxLength={ASK_QUESTION_MAX}
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
        />
      </label>
      {signoff ? (
        <People
          id={id}
          threadId={threadId}
          label="Signers"
          limit={ASK_TO_MAX}
          selected={signers}
          onChange={setSigners}
        />
      ) : (
        <>
          {optionLabels.slice(0, options.length).map((label, i) => (
            <label key={label} className="flex items-center gap-1">
              {label}
              <input
                required
                className={field}
                value={options[i]}
                maxLength={ASK_LABEL_MAX}
                onChange={(e) =>
                  setOptions(
                    options.map((v, j) => (i === j ? e.target.value : v)),
                  )
                }
              />
            </label>
          ))}
          <div className="flex gap-2">
            {options.length < 4 && (
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => setOptions([...options, ""])}
              >
                Add an option
              </Button>
            )}
            {options.length > 2 && (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => setOptions(options.slice(0, -1))}
              >
                Remove last option
              </Button>
            )}
          </div>
          <People
            id={id}
            threadId={threadId}
            label="Who decides"
            selected={decider}
            limit={1}
            decider
            onChange={(p) => {
              setDecider(p);
              setAlso(also.filter((a) => a.id !== p[0]?.id));
            }}
          />
          <People
            id={id}
            threadId={threadId}
            label="Also ask (optional)"
            exclude={["me", ...decider.map((p) => p.id)]}
            selected={also}
            limit={alsoLimit}
            onChange={setAlso}
          />
        </>
      )}
      <label>
        <input
          type="checkbox"
          checked={signoff}
          onChange={(e) => setSignoff(e.target.checked)}
        />{" "}
        Everyone must sign off
      </label>
      {!signoff && also.length > alsoLimit && (
        <span role="alert">
          An ask can have up to {ASK_TO_MAX} people, including you. Remove one
          person to post.
        </span>
      )}
      {error && <span role="alert">{error}</span>}
      <Button type="submit" size="sm" disabled={!ready || busy}>
        Post ask
      </Button>
    </form>
  );
}
