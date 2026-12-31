import { DOCS_UNIFY_MARKDOWN_FLAG } from "@oa/shared";
import { useMemo } from "react";
import { useFlag } from "../api/useFlag";
import { useMe } from "../auth/useMe";
import {
  EXAMPLES_BY_ROLE,
  type ExampleDef,
  type RoleId,
} from "./inspirationData";

/** Resolve the format once for the card, preview and both copy paths. */
export function useExamples(role: RoleId): ExampleDef[] {
  const me = useMe();
  const unifyMarkdown = useFlag(DOCS_UNIFY_MARKDOWN_FLAG);
  const docs =
    (me.status === "authed" && me.me.instance.docs === "on") || unifyMarkdown;
  return useMemo(
    () =>
      EXAMPLES_BY_ROLE[role].map((ex): ExampleDef => {
        if (ex.thumb === "doc" && !docs) return { ...ex, format: "markdown" };
        return ex;
      }),
    [docs, role],
  );
}
