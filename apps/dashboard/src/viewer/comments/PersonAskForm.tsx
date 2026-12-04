import {
  ASK_LABEL_MAX,
  ASK_QUESTION_MAX,
  ASK_TO_MAX,
  type PersonAsk,
} from "@oa/shared";
import { Button, Textarea } from "@oa/ui/shadcn";
import { useId, useState } from "react";
import "./person-composer.css";
import { AuthorFace } from "./AuthorFace";
import { useMentionCandidates } from "./people";

type Person = { id: string; name: string };
const self: Person = { id: "me", name: "Me" };
const optionLabels = ["Option 1", "Option 2", "Option 3", "Option 4"] as const;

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
    <fieldset
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setQuery(null);
      }}
    >
      <legend className="composer-label">{label}</legend>
      <div className="composer-field people-chips">
        {selected.map((p) => (
          <Button
            type="button"
            key={p.id}
            size="xs"
            variant="outline"
            className="person-chip"
            aria-label={`Remove ${p.name} from ${label}`}
            onClick={() => onChange(selected.filter((s) => s.id !== p.id))}
          >
            <AuthorFace
              a={{ kind: "user", name: p.name, me: p.id === "me", id: p.id }}
              small
            />
            {p.name}
          </Button>
        ))}
        {(decider || selected.length < limit) && (
          <input
            className="people-search"
            aria-label={`Search ${label}`}
            placeholder={
              selected.length && query === null ? "" : "Find a person"
            }
            value={query ?? ""}
            maxLength={40}
            onFocus={() => setQuery(query ?? "")}
            onChange={(e) => setQuery(e.target.value)}
          />
        )}
      </div>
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
        options.slice(0, 2).every((s) => s.trim()));
  return (
    <form
      className="person-form"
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
                  options: options.map((s) => s.trim()).filter(Boolean),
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
      <label className="composer-label" htmlFor={questionId}>
        Question
        <Textarea
          className="composer-field"
          rows={1}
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
          <fieldset>
            <legend className="composer-label">Options</legend>
            {optionLabels.slice(0, options.length).map((label, i) => (
              <input
                key={label}
                aria-label={label}
                required={i < 2}
                className="composer-field option-field"
                value={options[i]}
                maxLength={ASK_LABEL_MAX}
                onChange={(e) =>
                  setOptions(
                    options.map((v, j) => (i === j ? e.target.value : v)),
                  )
                }
              />
            ))}
            {options.length < 4 && (
              <button
                className="composer-field option-add"
                type="button"
                onClick={(e) => {
                  const fields = e.currentTarget.parentElement;
                  setOptions([...options, ""]);
                  requestAnimationFrame(() =>
                    fields
                      ?.querySelector<HTMLInputElement>(
                        `[aria-label="Option ${options.length + 1}"]`,
                      )
                      ?.focus({ preventScroll: true }),
                  );
                }}
              >
                Add an option
              </button>
            )}
          </fieldset>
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
      {!signoff && also.length > alsoLimit && (
        <span role="alert">
          An ask can have up to {ASK_TO_MAX} people, including you. Remove one
          person to post.
        </span>
      )}
      {error && <span role="alert">{error}</span>}
      <div className="composer-foot">
        <button
          type="button"
          className="signoff-link"
          aria-pressed={signoff}
          onClick={() => setSignoff(!signoff)}
        >
          Everyone must sign off
        </button>
        <button className="post-ask" type="submit" disabled={!ready || busy}>
          Post ask
        </button>
      </div>
    </form>
  );
}
