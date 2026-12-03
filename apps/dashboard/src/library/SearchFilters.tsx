import { type Format, FormatSchema } from "@oa/shared";
import {
  Button,
  Input,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Sheet,
  SheetClose,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@oa/ui/shadcn";
import { useNavigate } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { useHosted } from "../auth/permissions";
import type { SearchAddress } from "./useSearchQuery";

const chip =
  "h-8 max-w-full truncate rounded-full border border-input bg-background px-3 text-sm hover:bg-muted aria-pressed:border-primary aria-pressed:bg-accent";
const types: Record<Format, string> = {
  html: "Page",
  markdown: "Markdown",
  pdf: "PDF",
  image: "Image",
  doc: "Doc",
  design: "Design",
  code: "Code",
};
const day = 86400000;
function Group({
  title,
  selected,
  mobile,
  children,
}: {
  title: string;
  selected?: string;
  mobile: boolean;
  children: ReactNode;
}) {
  if (mobile)
    return (
      <fieldset className="grid gap-2">
        <legend className="mb-1 text-sm font-medium">{title}</legend>
        {children}
      </fieldset>
    );
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" className={chip} aria-pressed={!!selected}>
          {title}
          {selected ? `: ${selected}` : " ▾"}
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="grid w-64 gap-2">
        {children}
      </PopoverContent>
    </Popover>
  );
}

export function SearchFilters({
  value,
  guest,
  count,
  more,
}: {
  value: SearchAddress;
  guest: boolean;
  count: number;
  more: boolean;
}) {
  const navigate = useNavigate();
  const { spaces, personalSpaceId, features, cap } = useHosted();
  const change = (patch: SearchAddress) =>
    void navigate({ to: "/search", search: { ...value, ...patch } } as never);
  const clear = () =>
    void navigate({
      to: "/search",
      search: { q: value.q, sort: value.sort },
    } as never);
  const selectedFolder =
    value.space === personalSpaceId
      ? "Personal"
      : spaces.find((s) => s.id === value.space)?.name;
  const selected = [
    value.owner,
    value.format,
    value.space,
    value.scope,
    value.madeByAgent || value.agent || value.agentVia,
    value.updatedSince || value.updatedBefore,
  ].filter(Boolean).length;
  const date = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const before = Date.parse(value.updatedBefore ?? "");
  const end = Number.isFinite(before) ? date(before - day) : "";
  const updated = [value.updatedSince?.slice(0, 10), end]
    .filter(Boolean)
    .join(" – ");
  const option = (label: string, active: boolean, onClick: () => void) => (
    <button
      key={label}
      type="button"
      className={chip}
      aria-pressed={active}
      onClick={onClick}
    >
      {label}
    </button>
  );
  const controls = (mobile: boolean) => (
    <>
      <Group
        title="Owner"
        selected={value.owner === "me" ? "Me" : value.owner}
        mobile={mobile}
      >
        {option("Me", value.owner === "me", () =>
          change({ owner: value.owner === "me" ? undefined : "me" }),
        )}
        <form
          className="flex gap-1"
          onSubmit={(e) => {
            e.preventDefault();
            const email = new FormData(e.currentTarget).get("email");
            change({
              owner:
                typeof email === "string"
                  ? email.trim() || undefined
                  : undefined,
            });
          }}
        >
          <Input
            type="email"
            placeholder="Owner email"
            aria-label="Owner email"
            key={value.owner}
            name="email"
            defaultValue={value.owner === "me" ? "" : value.owner}
          />
          <Button size="sm" type="submit">
            Apply
          </Button>
        </form>
      </Group>
      <Group
        title="Type"
        selected={value.format && types[value.format]}
        mobile={mobile}
      >
        <div className="flex flex-wrap gap-1">
          {FormatSchema.options.map((f) =>
            option(types[f], value.format === f, () =>
              change({ format: value.format === f ? undefined : f }),
            ),
          )}
        </div>
      </Group>
      <Group title="Updated" selected={updated} mobile={mobile}>
        <div className="flex flex-wrap gap-1">
          {["Any time", "Past week", "Past month"].map((label, i) =>
            option(label, i === 0 && !updated, () =>
              change({
                updatedSince: i
                  ? date(Date.now() - (i === 1 ? 7 : 30) * day)
                  : undefined,
                updatedBefore: undefined,
              }),
            ),
          )}
        </div>
        <label htmlFor={mobile ? "mobile-updated-from" : "updated-from"}>
          From
          <Input
            id={mobile ? "mobile-updated-from" : "updated-from"}
            type="date"
            value={value.updatedSince?.slice(0, 10) ?? ""}
            max={end || undefined}
            onChange={(e) =>
              change({ updatedSince: e.target.value || undefined })
            }
          />
        </label>
        <label htmlFor={mobile ? "mobile-updated-through" : "updated-through"}>
          Through
          <Input
            id={mobile ? "mobile-updated-through" : "updated-through"}
            type="date"
            value={end}
            min={value.updatedSince?.slice(0, 10)}
            onChange={(e) =>
              change({
                updatedBefore: e.target.value
                  ? date(Date.parse(e.target.value) + day)
                  : undefined,
              })
            }
          />
        </label>
      </Group>
      {features.includes("spaces") && (
        <Group title="Folder" selected={selectedFolder} mobile={mobile}>
          {option("All folders", !value.space, () =>
            change({ space: undefined }),
          )}
          {personalSpaceId &&
            option("Personal", value.space === personalSpaceId, () =>
              change({ space: personalSpaceId }),
            )}
          {spaces
            .filter((s) => s.id !== personalSpaceId)
            .map((s) =>
              option(s.name, value.space === s.id, () =>
                change({ space: s.id }),
              ),
            )}
        </Group>
      )}
      {option("Shared with me", value.scope === "shared", () =>
        change({ scope: value.scope === "shared" ? undefined : "shared" }),
      )}
      {!guest &&
        cap !== "restricted" &&
        cap !== "guest" &&
        option(
          value.agent || "Made by an agent",
          !!(value.madeByAgent || value.agent || value.agentVia),
          () =>
            change({
              madeByAgent:
                value.agent || value.agentVia || value.madeByAgent
                  ? undefined
                  : true,
              agent: undefined,
              agentVia: undefined,
            }),
        )}
      {!!selected && (
        <Button variant="ghost" size="sm" onClick={clear}>
          Clear filters
        </Button>
      )}
    </>
  );
  return (
    <div className="flex flex-wrap items-center gap-2">
      <div className="hidden min-w-0 flex-1 flex-wrap items-center gap-2 sm:flex">
        {controls(false)}
      </div>
      <Sheet>
        <SheetTrigger asChild>
          <button className={`${chip} sm:hidden`} type="button">
            Filters{selected ? ` · ${selected}` : ""}
          </button>
        </SheetTrigger>
        <SheetContent
          side="bottom"
          className="max-h-[85dvh] overflow-y-auto p-4"
        >
          <SheetHeader>
            <SheetTitle>Filters</SheetTitle>
          </SheetHeader>
          <div className="grid gap-4">{controls(true)}</div>
          <SheetClose asChild>
            <Button>
              Show {count}
              {more ? "+" : ""} {count === 1 ? "result" : "results"}
            </Button>
          </SheetClose>
        </SheetContent>
      </Sheet>
      <select
        aria-label="Sort"
        className={chip}
        value={value.q?.trim() ? (value.sort ?? "best") : "updated"}
        onChange={(e) =>
          change({ sort: e.target.value as SearchAddress["sort"] })
        }
      >
        <option value="best" disabled={!value.q?.trim()}>
          Sort: Best match
        </option>
        <option value="updated">Sort: Recently updated</option>
      </select>
    </div>
  );
}
