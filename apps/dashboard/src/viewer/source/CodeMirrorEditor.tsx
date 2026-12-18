import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
} from "@codemirror/commands";
import {
  bracketMatching,
  HighlightStyle,
  indentOnInput,
  syntaxHighlighting,
} from "@codemirror/language";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import {
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
} from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { useEffect, useRef, useState } from "react";

/**
 * Dynamically imports the CodeMirror 6 language parser for `language` (as returned
 * by `@oa/shared`'s `inferLanguage()`), keeping unused grammar chunks out of the
 * initial bundle and even out of the Edit Source chunk until needed.
 */
export async function loadLanguageExtension(
  language: string,
): Promise<Extension> {
  switch (language.toLowerCase()) {
    case "html":
    case "htm": {
      const { html } = await import("@codemirror/lang-html");
      return html();
    }
    case "css":
    case "scss": {
      const { css } = await import("@codemirror/lang-css");
      return css();
    }
    case "js":
    case "javascript": {
      const { javascript } = await import("@codemirror/lang-javascript");
      return javascript();
    }
    case "jsx": {
      const { javascript } = await import("@codemirror/lang-javascript");
      return javascript({ jsx: true });
    }
    case "ts":
    case "typescript": {
      const { javascript } = await import("@codemirror/lang-javascript");
      return javascript({ typescript: true });
    }
    case "tsx": {
      const { javascript } = await import("@codemirror/lang-javascript");
      return javascript({ typescript: true, jsx: true });
    }
    case "md":
    case "mdx":
    case "markdown": {
      const { markdown } = await import("@codemirror/lang-markdown");
      return markdown();
    }
    case "json":
    case "jsonc": {
      const { json } = await import("@codemirror/lang-json");
      return json();
    }
    case "py":
    case "python": {
      const { python } = await import("@codemirror/lang-python");
      return python();
    }
    case "xml":
    case "svg": {
      const { xml } = await import("@codemirror/lang-xml");
      return xml();
    }
    case "sql": {
      const { sql } = await import("@codemirror/lang-sql");
      return sql();
    }
    case "yaml":
    case "yml": {
      const { yaml } = await import("@codemirror/lang-yaml");
      return yaml();
    }
    default:
      return [];
  }
}

/** Studio UI syntax highlight palette using `--oa-*` tokens (Design of Record 52wt4fx944mGy6Yd). */
const oaHighlightStyle = HighlightStyle.define([
  {
    tag: [
      tags.tagName,
      tags.angleBracket,
      tags.keyword,
      tags.controlKeyword,
      tags.definitionKeyword,
      tags.moduleKeyword,
      tags.operatorKeyword,
    ],
    color: "var(--oa-accent-fg)",
  },
  {
    tag: [
      tags.attributeName,
      tags.propertyName,
      tags.typeName,
      tags.className,
      tags.function(tags.variableName),
      tags.definition(tags.variableName),
    ],
    color: "var(--oa-cm-attr, #0d9488)",
  },
  {
    tag: [tags.string, tags.attributeValue, tags.special(tags.string)],
    color: "var(--oa-success-fg, #157a3a)",
  },
  {
    tag: [tags.number, tags.bool, tags.null, tags.atom],
    color: "var(--oa-warning, #8a5a00)",
  },
  {
    tag: [tags.comment, tags.meta],
    color: "var(--oa-text-muted)",
    fontStyle: "italic",
  },
  { tag: [tags.heading], color: "var(--oa-accent-fg)", fontWeight: "600" },
  { tag: [tags.strong], fontWeight: "600" },
  { tag: [tags.emphasis], fontStyle: "italic" },
  {
    tag: [tags.link, tags.url],
    color: "var(--oa-accent-fg)",
    textDecoration: "underline",
  },
  { tag: [tags.invalid], color: "var(--oa-danger)" },
]);

/** Studio UI CodeMirror 6 chrome theme using `--oa-*` custom properties (light + dark). */
const oaEditorTheme = EditorView.theme({
  "&": {
    height: "100%",
    backgroundColor: "var(--oa-surface)",
    color: "var(--oa-text)",
    fontFamily:
      "var(--oa-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)",
    fontSize: "var(--oa-src-editor-font-size, 12.5px)",
    lineHeight: "1.6",
  },
  "&.cm-focused": {
    outline: "none",
  },
  ".cm-scroller": {
    fontFamily: "inherit",
    lineHeight: "1.6",
    overflow: "auto",
  },
  ".cm-content": {
    padding: "12px 0",
    caretColor: "var(--oa-accent)",
  },
  ".cm-line": {
    padding: "0 14px",
  },
  ".cm-gutters": {
    backgroundColor: "var(--oa-surface)",
    color: "var(--oa-text-muted)",
    borderRight: "1px solid var(--oa-divider)",
    minWidth: "42px",
    userSelect: "none",
  },
  ".cm-lineNumbers .cm-gutterElement": {
    padding: "0 10px 0 8px",
    minWidth: "36px",
    textAlign: "right",
  },
  ".cm-activeLine": {
    backgroundColor: "color-mix(in srgb, var(--oa-accent) 5%, transparent)",
  },
  ".cm-activeLineGutter": {
    backgroundColor: "color-mix(in srgb, var(--oa-accent) 7%, transparent)",
    color: "var(--oa-text)",
  },
  ".cm-selectionBackground, ::selection": {
    backgroundColor: "color-mix(in srgb, var(--oa-accent) 20%, transparent)",
  },
  "&.cm-focused .cm-selectionBackground": {
    backgroundColor: "color-mix(in srgb, var(--oa-accent) 26%, transparent)",
  },
  ".cm-cursor, .cm-dropCursor": {
    borderLeftColor: "var(--oa-accent)",
    borderLeftWidth: "1.5px",
  },
  ".cm-matchingBracket": {
    backgroundColor: "color-mix(in srgb, var(--oa-accent) 18%, transparent)",
    outline: "1px solid color-mix(in srgb, var(--oa-accent) 45%, transparent)",
  },
});

export interface CodeMirrorEditorProps {
  /** Stable identifier for the active file (rebuilds undo history when switching files). */
  fileKey: string;
  /** Current document text for the active file. */
  value: string;
  /** Language key from `inferLanguage()` (e.g., "html", "css", "ts", "md", "py"). */
  language: string;
  /** Accessible label for the editor region. */
  ariaLabel: string;
  /** Called whenever the user edits the buffer. */
  onChange: (next: string) => void;
  /** Called when the user presses Cmd/Ctrl+S. */
  onSaveShortcut?: () => void;
}

export function CodeMirrorEditor({
  fileKey,
  value,
  language,
  ariaLabel,
  onChange,
  onSaveShortcut,
}: CodeMirrorEditorProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const [loadedLang, setLoadedLang] = useState<string | null>(null);
  const langCompartmentRef = useRef(new Compartment());
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onSaveRef = useRef(onSaveShortcut);
  onSaveRef.current = onSaveShortcut;
  const externalValueRef = useRef(value);
  externalValueRef.current = value;
  const applyingExternalRef = useRef(false);

  // Mount fresh EditorView whenever `fileKey` changes (fresh undo history per file).
  // biome-ignore lint/correctness/useExhaustiveDependencies: value is synced via externalValueRef and dedicated effect below
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const langCompartment = langCompartmentRef.current;

    const state = EditorState.create({
      doc: externalValueRef.current,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        drawSelection(),
        history(),
        indentOnInput(),
        bracketMatching(),
        syntaxHighlighting(oaHighlightStyle),
        oaEditorTheme,
        EditorView.lineWrapping,
        EditorView.contentAttributes.of({
          "aria-label": ariaLabel,
          "data-oa-cm-editor": "",
        }),
        keymap.of([
          {
            key: "Mod-s",
            run: () => {
              onSaveRef.current?.();
              return true;
            },
          },
          indentWithTab,
          ...defaultKeymap,
          ...historyKeymap,
        ]),
        langCompartment.of([]),
        EditorView.updateListener.of((update) => {
          if (!update.docChanged || applyingExternalRef.current) return;
          onChangeRef.current(update.state.doc.toString());
        }),
      ],
    });

    const view = new EditorView({ state, parent: host });
    viewRef.current = view;

    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, [fileKey, ariaLabel]);

  // Dynamically load and reconfigure language grammar without resetting undo history.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-apply grammar whenever EditorView remounts for a new fileKey
  useEffect(() => {
    let cancelled = false;
    setLoadedLang(null);
    void loadLanguageExtension(language).then((ext) => {
      if (cancelled) return;
      const view = viewRef.current;
      if (!view) return;
      view.dispatch({
        effects: langCompartmentRef.current.reconfigure(ext),
      });
      setLoadedLang(language);
    });
    return () => {
      cancelled = true;
    };
  }, [language, fileKey]);

  // Sync external buffer resets (e.g., Reload latest after conflict) into the editor.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const cur = view.state.doc.toString();
    if (cur === value) return;
    applyingExternalRef.current = true;
    try {
      view.dispatch({
        changes: { from: 0, to: cur.length, insert: value },
      });
    } finally {
      applyingExternalRef.current = false;
    }
  }, [value]);

  return (
    <div
      ref={hostRef}
      className="oa-src-cm-host"
      data-source-codemirror=""
      data-source-lang-loaded={loadedLang ?? undefined}
    />
  );
}
