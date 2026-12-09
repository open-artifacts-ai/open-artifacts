import type { SuggestionItem } from "@oa/doc-schema";
import { createContext, useContext } from "react";

export interface DocSuggestionActions {
  accept: (suggestionId: string) => boolean;
  reject: (suggestionId: string) => boolean;
  focus: (suggestionId: string) => boolean;
}

export interface DocSuggestionsContextValue {
  suggestions: readonly SuggestionItem[];
  canEdit: boolean;
  canComment: boolean;
  viewerId: string | null;
  activeSuggestionId: string | null;
  selectSuggestion: (suggestionId: string) => void;
  accept: (suggestionId: string) => void;
  reject: (suggestionId: string) => void;
}

const Ctx = createContext<DocSuggestionsContextValue | null>(null);

export const DocSuggestionsProvider = Ctx.Provider;

export function useDocSuggestions(): DocSuggestionsContextValue | null {
  return useContext(Ctx);
}
