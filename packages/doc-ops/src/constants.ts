/** Most operations one edit_doc call may carry. */
export const MAX_OPS = 50;

export const INLINE_MARKS = [
  "bold",
  "italic",
  "strike",
  "code",
  "link",
] as const;
export const BLOCK_FORMATS = [
  "paragraph",
  "heading1",
  "heading2",
  "heading3",
  "heading4",
  "heading5",
  "heading6",
  "blockquote",
  "codeBlock",
  "bulletList",
  "orderedList",
  "taskList",
] as const;
