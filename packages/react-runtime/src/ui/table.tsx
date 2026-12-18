import * as React from "react";
import { cn } from "../utils";

export const Table = React.forwardRef<
  HTMLTableElement,
  React.HTMLAttributes<HTMLTableElement>
>(({ className, ...props }, ref) => (
  <div className="relative w-full overflow-auto">
    <table
      ref={ref}
      className={cn("w-full caption-bottom text-sm", className)}
      {...props}
    />
  </div>
));
Table.displayName = "Table";

const part = <T extends HTMLElement>(
  tag: string,
  name: string,
  base: string,
) => {
  const C = React.forwardRef<T, React.HTMLAttributes<T>>(
    ({ className, ...props }, ref) =>
      React.createElement(tag, {
        ref,
        className: cn(base, className),
        ...props,
      }),
  );
  C.displayName = name;
  return C;
};

export const TableHeader = part<HTMLTableSectionElement>(
  "thead",
  "TableHeader",
  "[&_tr]:border-b",
);
export const TableBody = part<HTMLTableSectionElement>(
  "tbody",
  "TableBody",
  "[&_tr:last-child]:border-0",
);
export const TableFooter = part<HTMLTableSectionElement>(
  "tfoot",
  "TableFooter",
  "border-t bg-muted/50 font-medium [&>tr]:last:border-b-0",
);
export const TableRow = part<HTMLTableRowElement>(
  "tr",
  "TableRow",
  "border-b transition-colors hover:bg-muted/50 data-[state=selected]:bg-muted",
);
export const TableHead = part<HTMLTableCellElement>(
  "th",
  "TableHead",
  "h-10 px-2 text-left align-middle font-medium text-muted-foreground",
);
export const TableCell = part<HTMLTableCellElement>(
  "td",
  "TableCell",
  "p-2 align-middle",
);
export const TableCaption = part<HTMLTableCaptionElement>(
  "caption",
  "TableCaption",
  "mt-4 text-sm text-muted-foreground",
);
