import type { SuggestionItem } from "@oa/doc-schema";
import { createContext, useContext } from "react";

export interface ResolvedSuggestionItem {
  suggestion: SuggestionItem;
  outcome: "accepted" | "rejected";
}

export interface DocSuggestionActions {
  accept: (suggestionId: string, authorId?: string) => boolean;
  reject: (suggestionId: string, authorId?: string) => boolean;
  undo: (suggestionId: string, authorId?: string) => boolean;
  focus: (suggestionId: string, authorId?: string) => boolean;
}

export interface DocSuggestionsContextValue {
  suggestions: readonly SuggestionItem[];
  resolvedSuggestions: readonly ResolvedSuggestionItem[];
  canEdit: boolean;
  canComment: boolean;
  viewerId: string | null;
  activeSuggestionKey: string | null;
  selectSuggestion: (suggestionId: string, authorId?: string) => void;
  accept: (suggestionId: string, authorId?: string) => void;
  reject: (suggestionId: string, authorId?: string) => void;
  undo: (suggestionId: string, authorId?: string) => void;
}

const Ctx = createContext<DocSuggestionsContextValue | null>(null);

export const DocSuggestionsProvider = Ctx.Provider;

export function useDocSuggestions(): DocSuggestionsContextValue | null {
  return useContext(Ctx);
}
