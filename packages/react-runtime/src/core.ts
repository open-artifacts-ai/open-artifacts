// The always-loaded chunk: React and the helpers every page uses.

import * as clsx from "clsx";
import * as React from "react";
import * as JsxDevRuntime from "react/jsx-dev-runtime";
import * as JsxRuntime from "react/jsx-runtime";
import * as ReactDOM from "react-dom";
import * as ReactDOMClient from "react-dom/client";
import * as twMerge from "tailwind-merge";
import css from "./runtime.css?inline";
import { cn } from "./utils";

export { css, React, ReactDOM, ReactDOMClient };

/** Bare import specifier → module namespace (the always-available ones). */
export const core: Record<string, Record<string, unknown>> = {
  react: React,
  "react-dom": ReactDOM,
  "react-dom/client": ReactDOMClient,
  "react/jsx-runtime": JsxRuntime,
  "react/jsx-dev-runtime": JsxDevRuntime,
  clsx: { ...clsx, default: clsx.clsx },
  "tailwind-merge": twMerge,
  "@/lib/utils": { cn },
};
