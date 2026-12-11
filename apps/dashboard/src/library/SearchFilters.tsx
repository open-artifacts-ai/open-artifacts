import {
  Popover,
  PopoverContent,
  PopoverTrigger,
  Sheet,
  SheetClose,
  SheetContent,
  SheetTitle,
  SheetTrigger,
} from "@oa/ui/shadcn";
import { type ReactNode, useState } from "react";
import { useFlag } from "../api/useFlag";
import { useHosted } from "../auth/permissions";
import { useMe } from "../auth/useMe";
import {
  type FilterType,
  filterTypes,
  selectedTypes,
  typeLabels,
} from "./filterTypes";
import { FilterIcon } from "./icons";
import { NEEDS_MY_ANSWER, NeedsMyAnswerSection } from "./NeedsMyAnswer";
import {
  OwnerFace,
  OwnerPicker,
  ownerSelection,
  useOwnerCandidates,
} from "./OwnerPicker";
import type { SearchAddress } from "./useSearchQuery";
import "./searchFilters.css";

function FilterMenu({
  title,
  label,
  faces,
  remove,
  menuClassName,
  children,
}: {
  title: string;
  label?: string;
  faces?: ReactNode;
  remove?: () => void;
  menuClassName?: string;
  children: ReactNode;
}) {
  return (
    <div className="sf-chip" data-active={!!label}>
      <Popover>
        <PopoverTrigger asChild>
          <button type="button" className="sf-trigger">
            {faces}
            {label ? `${title}: ${label}` : title}
            {!label && <FilterIcon name="caret" />}
          </button>
        </PopoverTrigger>
        <PopoverContent
          align="start"
          collisionPadding={8}
          className={menuClassName ? `sf-menu ${menuClassName}` : "sf-menu"}
        >
          {children}
        </PopoverContent>
      </Popover>
      {label && (
        <button
          className="sf-remove"
          type="button"
          aria-label={`Remove ${title} filter`}
          onClick={remove}
        >
          <FilterIcon name="remove" />
        </button>
      )}
    </div>
  );
}

const day = 86400000;
const date = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const presets = ["Any time", "Past week", "Past month"] as const;

export function SearchFilters({
  value,
  guest,
  count,
  more,
  change,
  clear,
}: {
  value: SearchAddress;
  guest: boolean;
  count: number;
  more: boolean;
  change: (patch: SearchAddress) => void;
  clear: () => void;
}) {
  const { spaces, personalSpaceId, features, cap } = useHosted();
  const designEnabled = useFlag("design.enabled");
  const me = useMe();
  const my = me.status === "authed" ? me.me.user : undefined;
  const selected =
    value.owners?.split(",") ?? (value.owner === "me" && my ? [my.id] : []);
  const candidates = useOwnerCandidates("", value.owners, !!value.owners);
  const owners = selected.flatMap((id) => {
    const person =
      id === my?.id ? my : candidates.data?.items.find((p) => p.id === id);
    return person
      ? [
          {
            id,
            name: person.name ?? "",
            label: id === my?.id ? "Me" : (person.name ?? ""),
          },
        ]
      : [];
  });
  const ownerLabel =
    owners.map((p) => p.label).join(", ") ||
    (value.owner === "me" ? "Me" : value.owner);
  const slidesOn = useFlag("slides.enabled");
  const visibleTypes = filterTypes.filter(
    (t) => (t !== "design" || designEnabled) && (t !== "slides" || slidesOn),
  );
  const types = selectedTypes(value.format, value.formats).filter(
    (t) => (t !== "design" || designEnabled) && (t !== "slides" || slidesOn),
  );
  function toggleType(type: FilterType) {
    const next = visibleTypes.filter((t) =>
      t === type ? !types.includes(t) : types.includes(t),
    );
    change({
      format: next[0],
      formats: next.length > 1 ? next.join(",") : undefined,
    });
  }
  const folder =
    value.space === personalSpaceId && value.space
      ? "Personal"
      : spaces.find((s) => s.id === value.space)?.name;
  const since = value.updatedSince?.slice(0, 10) || "";
  const before = Date.parse(value.updatedBefore ?? "");
  const end = Number.isFinite(before) ? date(before - day) : "";
  const period = presets.find(
    (_, i) =>
      i > 0 && !end && since === date(Date.now() - (i === 1 ? 7 : 30) * day),
  );
  const updated = period || [since, end].filter(Boolean).join(" – ");
  const [range, setRange] = useState(false);
  const dates = (
    <div className="sf-dates">
      <label>
        From
        <input
          type="date"
          value={since}
          max={end || undefined}
          onChange={(e) =>
            change({ updatedSince: e.target.value || undefined })
          }
        />
      </label>
      <label>
        Through
        <input
          type="date"
          value={end}
          min={since || undefined}
          onChange={(e) =>
            change({
              updatedBefore: e.target.value
                ? date(Date.parse(e.target.value) + day)
                : undefined,
            })
          }
        />
      </label>
    </div>
  );
  const selectPeriod = (i: number) => {
    setRange(false);
    change({
      updatedSince: i ? date(Date.now() - (i === 1 ? 7 : 30) * day) : undefined,
      updatedBefore: undefined,
    });
  };
  const agent = !!(value.madeByAgent || value.agent || value.agentVia);
  const switches = [
    {
      label: "Shared with me",
      on: value.scope === "shared",
      toggle: () =>
        change({ scope: value.scope === "shared" ? undefined : "shared" }),
    },
    ...(!guest && cap !== "restricted" && cap !== "guest"
      ? [
          {
            label: value.agent || "Made by an agent",
            on: agent,
            toggle: () =>
              change({
                madeByAgent: agent ? undefined : true,
                agent: undefined,
                agentVia: undefined,
              }),
          },
        ]
      : []),
  ];
  // #4339: "Needs my answer" in a Filter popover (not for guests).
  const asksOn = value.asks === "for_me";
  const toggleAsks = () => change({ asks: asksOn ? undefined : "for_me" });
  const n = [
    value.owners || value.owner,
    types.length,
    updated,
    value.space,
    ...switches.map((s) => s.on),
    !guest && asksOn,
  ].filter(Boolean).length;
  const sort = value.q?.trim() ? (value.sort ?? "best") : "updated";
  const option = (
    label: string,
    on: boolean,
    click: () => void,
    radio = true,
    detail?: string,
    disabled = false,
  ) => (
    <label className="sf-opt" data-active={on} key={label}>
      <input
        className="sf-choice"
        type={radio ? "radio" : "checkbox"}
        name={radio ? "filter-choice" : undefined}
        checked={on}
        disabled={disabled}
        readOnly
        onClick={click}
      />
      {on ? (
        <FilterIcon name="check" />
      ) : (
        <span className={radio ? "sf-cb round" : "sf-cb"} />
      )}
      {detail ? (
        <span>
          <b>{label}</b>
          <small>{detail}</small>
        </span>
      ) : (
        label
      )}
    </label>
  );
  const folderMenu = (
    <>
      {option("All folders", !value.space, () => change({ space: undefined }))}
      {personalSpaceId &&
        option("Personal", value.space === personalSpaceId, () =>
          change({ space: personalSpaceId }),
        )}
      {spaces
        .filter((s) => s.id !== personalSpaceId)
        .map((s) =>
          option(s.name, value.space === s.id, () => change({ space: s.id })),
        )}
    </>
  );
  return (
    <div className="sf-bar">
      <div className="sf-row">
        <div className="sf-chips">
          <FilterMenu
            title="Owner"
            label={ownerLabel}
            faces={
              <span className="sf-stack">
                {owners.map((p) => (
                  <OwnerFace key={p.id} me={p.id === my?.id} name={p.name} />
                ))}
              </span>
            }
            remove={() => change(ownerSelection([]))}
          >
            <OwnerPicker value={value} change={change} />
          </FilterMenu>
          <FilterMenu
            title="Type"
            label={types.map((t) => typeLabels[t]).join(", ")}
            remove={() => change({ format: undefined, formats: undefined })}
          >
            {visibleTypes.map((t) =>
              option(
                typeLabels[t],
                types.includes(t),
                () => toggleType(t),
                false,
              ),
            )}
          </FilterMenu>
          <FilterMenu
            title="Updated"
            label={updated}
            remove={() => selectPeriod(0)}
          >
            {presets.map((p, i) =>
              option(p, i === 0 ? !updated : p === period, () =>
                selectPeriod(i),
              ),
            )}
            {option("Pick a date range…", !!updated && !period, () =>
              setRange(true),
            )}
            {range && dates}
          </FilterMenu>
          {features.includes("spaces") && (
            <FilterMenu
              title="Folder"
              label={folder}
              remove={() => change({ space: undefined })}
            >
              {folderMenu}
            </FilterMenu>
          )}
          {switches.map((s) => (
            <button
              type="button"
              key={s.label}
              className="sf-pill"
              aria-pressed={s.on}
              onClick={s.toggle}
            >
              {s.on && <FilterIcon name="check" />} {s.label}
            </button>
          ))}
          {!guest && (
            <FilterMenu
              title="Filter"
              label={asksOn ? NEEDS_MY_ANSWER : undefined}
              remove={() => change({ asks: undefined })}
              menuClassName="sf-asksmenu"
            >
              <NeedsMyAnswerSection
                on={asksOn}
                count={asksOn ? `${count}${more ? "+" : ""}` : undefined}
                onToggle={toggleAsks}
              />
            </FilterMenu>
          )}
        </div>
        <Sheet>
          <SheetTrigger asChild>
            <button
              type="button"
              className="sf-pill sf-mobile"
              data-active={!!n}
            >
              <FilterIcon name="filter" />
              Filters{n ? ` · ${n}` : ""}
            </button>
          </SheetTrigger>
          <SheetContent
            side="bottom"
            showCloseButton={false}
            className="sf-sheet"
          >
            <header>
              <SheetTitle>Filters</SheetTitle>
              <button
                type="button"
                onClick={() => {
                  setRange(false);
                  clear();
                }}
              >
                Clear
              </button>
            </header>
            <div className="sf-body">
              <h4>Owner</h4>
              <div className="sf-flex">
                {owners.map((p) => (
                  <button
                    className="sf-token"
                    key={p.id}
                    type="button"
                    aria-label={`Remove ${p.label}`}
                    onClick={() =>
                      change(
                        ownerSelection(
                          selected.filter((id) => id !== p.id),
                          my?.id,
                        ),
                      )
                    }
                  >
                    <OwnerFace me={p.id === my?.id} name={p.name} />
                    {p.label}
                    <FilterIcon name="remove" />
                  </button>
                ))}
                <Popover>
                  <PopoverTrigger asChild>
                    <button className="sf-token sf-add" type="button">
                      <FilterIcon name="plus" /> Add a person
                    </button>
                  </PopoverTrigger>
                  <PopoverContent className="sf-menu">
                    <OwnerPicker value={value} change={change} />
                  </PopoverContent>
                </Popover>
              </div>
              <h4>Type</h4>
              <div className="sf-flex">
                {visibleTypes.map((t) => (
                  <button
                    key={t}
                    type="button"
                    className="sf-pill"
                    aria-pressed={types.includes(t)}
                    onClick={() => toggleType(t)}
                  >
                    {typeLabels[t]}
                  </button>
                ))}
              </div>
              <h4>Updated</h4>
              <div className="sf-flex">
                {presets.map((p, i) => (
                  <button
                    className="sf-pill"
                    key={p}
                    type="button"
                    aria-pressed={i === 0 ? !updated : p === period}
                    onClick={() => selectPeriod(i)}
                  >
                    {p}
                  </button>
                ))}
                <button
                  className="sf-pill"
                  type="button"
                  aria-pressed={!!updated && !period}
                  onClick={() => setRange((v) => !v)}
                >
                  Range…
                </button>
              </div>
              {range && dates}
              <h4>Show</h4>
              {switches.map((s) => (
                <button
                  className="sf-setting"
                  type="button"
                  key={s.label}
                  role="switch"
                  aria-checked={s.on}
                  onClick={s.toggle}
                >
                  {s.label}
                  <span />
                </button>
              ))}
              {!guest && (
                <button
                  className="sf-setting"
                  type="button"
                  role="switch"
                  aria-checked={asksOn}
                  data-needs-answer-switch=""
                  onClick={toggleAsks}
                >
                  {NEEDS_MY_ANSWER}
                  <span />
                </button>
              )}
            </div>
            <footer>
              <SheetClose asChild>
                <button className="sf-primary" type="button">
                  Show {count}
                  {more ? "+" : ""} {count === 1 ? "result" : "results"}
                </button>
              </SheetClose>
            </footer>
          </SheetContent>
        </Sheet>
        <Popover>
          <PopoverTrigger asChild>
            <button type="button" className="sf-sort">
              <FilterIcon name="sort" />
              Sort: {sort === "best" ? "Best match" : "Recently updated"}
              <FilterIcon name="caret" />
            </button>
          </PopoverTrigger>
          <PopoverContent
            align="end"
            collisionPadding={8}
            className="sf-menu sf-sortmenu"
          >
            {option(
              "Best match",
              sort === "best",
              () => change({ sort: "best" }),
              true,
              "Words first, then what’s yours, recent and opened often",
              !value.q?.trim(),
            )}
            {option(
              "Recently updated",
              sort === "updated",
              () => change({ sort: "updated" }),
              true,
              "Newest change first",
            )}
          </PopoverContent>
        </Popover>
      </div>
      {n > 0 && (
        <button type="button" className="sf-clear" onClick={clear}>
          Clear filters
        </button>
      )}
    </div>
  );
}
