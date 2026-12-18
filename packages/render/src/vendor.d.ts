/// <reference types="vite/client" />

declare module "markdown-it-task-lists" {
  import type MarkdownIt from "markdown-it";

  const taskLists: MarkdownIt.PluginWithOptions<{
    enabled?: boolean;
    label?: boolean;
    labelAfter?: boolean;
  }>;
  export default taskLists;
}

declare module "markdown-it-footnote" {
  import type MarkdownIt from "markdown-it";

  const footnote: MarkdownIt.PluginSimple;
  export default footnote;
}

declare module "markdown-it/lib/rules_inline/image.mjs" {
  import type { RuleInline } from "markdown-it/lib/parser_inline.mjs";

  const image: RuleInline;
  export default image;
}
