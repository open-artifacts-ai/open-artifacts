import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverTrigger,
  Sheet,
  SheetClose,
  SheetContent,
  SheetTitle,
  SheetTrigger,
} from "@oa/ui/shadcn";
import { Plus, X } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useHosted } from "../auth/permissions";
import { useMe } from "../auth/useMe";
import {
  type FilterType,
  filterTypes,
  selectedTypes,
  typeLabels,
} from "./filterTypes";
import {
  OwnerFace,
  OwnerPicker,
  ownerSelection,
  useOwnerCandidates,
} from "./OwnerPicker";
import type { SearchAddress } from "./useSearchQuery";
import "./searchFilters.css";

// Paths and dimensions from the search v2 mock.
const filterIcons = {
  caret: { size: 11, stroke: 2.6, path: "M6 9l6 6 6-6" },
  remove: { size: 11, stroke: 2.8, path: "M6 6l12 12M18 6L6 18" },
  check: { size: 16, stroke: 2.4, path: "M5 12.5l4.5 4.5L19 7.5" },
  sort: {
    size: 14,
    stroke: 2.2,
    path: "M7 4v16M3.5 16.5 7 20l3.5-3.5M17 20V4M13.5 7.5 17 4l3.5 3.5",
  },
};

function FilterIcon({ name }: { name: keyof typeof filterIcons }) {
  const { size, stroke, path } = filterIcons[name];
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={stroke}
    >
      <path d={path} />
    </svg>
  );
}

function FilterMenu({
  title,
  label,
  faces,
  menuClassName = "sf-menu",
  remove,
  children,
}: {
  title: string;
  label?: string;
  faces?: ReactNode;
  menuClassName?: string;
  remove?: () => void;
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
        <PopoverContent align="start" className={menuClassName}>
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
  const types = selectedTypes(value.format, value.formats);
  function toggleType(type: FilterType) {
    const next = filterTypes.filter((t) =>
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
  const n = [
    value.owners || value.owner,
    types.length,
    updated,
    value.space,
    ...switches.map((s) => s.on),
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
      <Popover>
        <PopoverAnchor asChild>
          <div className="sf-row">
            <div className="sf-chips">
              <FilterMenu
                title="Owner"
                label={ownerLabel}
                faces={
                  <span className="sf-stack">
                    {owners.map((p) => (
                      <OwnerFace
                        key={p.id}
                        me={p.id === my?.id}
                        name={p.name}
                      />
                    ))}
                  </span>
                }
                remove={() => change(ownerSelection([]))}
              >
                <OwnerPicker value={value} change={change} />
              </FilterMenu>
              <FilterMenu
                title="Type"
                menuClassName="sf-menu sf-typemenu"
                label={types.map((t) => typeLabels[t]).join(", ")}
                remove={() => change({ format: undefined, formats: undefined })}
              >
                {filterTypes.map((t) =>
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
            </div>
            <Sheet>
              <SheetTrigger asChild>
                <button
                  type="button"
                  className="sf-pill sf-mobile"
                  data-active={!!n}
                >
                  <svg
                    aria-hidden="true"
                    width="15"
                    height="15"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                  >
                    <path d="M4 6h16M7 12h10M10 18h4" />
                  </svg>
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
                        <X size={12} />
                      </button>
                    ))}
                    <Popover>
                      <PopoverTrigger asChild>
                        <button className="sf-token" type="button">
                          <Plus size={14} /> Add a person
                        </button>
                      </PopoverTrigger>
                      <PopoverContent className="sf-menu">
                        <OwnerPicker value={value} change={change} />
                      </PopoverContent>
                    </Popover>
                  </div>
                  <h4>Type</h4>
                  <div className="sf-flex">
                    {filterTypes.map((t) => (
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
            <PopoverTrigger asChild>
              <button
                type="button"
                className="sf-sort"
                aria-label={`Sort: ${sort === "best" ? "Best match" : "Recently updated"}`}
              >
                <FilterIcon name="sort" />
                <span>
                  <span className="sf-sort-prefix">Sort: </span>
                  {sort === "best" ? "Best match" : "Recently updated"}
                </span>
                <FilterIcon name="caret" />
              </button>
            </PopoverTrigger>
          </div>
        </PopoverAnchor>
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
      {n > 0 && (
        <button type="button" className="sf-clear" onClick={clear}>
          Clear filters
        </button>
      )}
    </div>
  );
}
