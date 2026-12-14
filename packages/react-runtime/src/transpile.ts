import { transform } from "sucrase";

/**
 * JSX + TypeScript to CommonJS with the automatic JSX runtime. Imports become
 * `require("spec")` calls that boot resolves against the bundled modules.
 */
export function transpile(source: string): string {
  return transform(source, {
    transforms: ["typescript", "jsx", "imports"],
    jsxRuntime: "automatic",
    production: true,
    filePath: "artifact.tsx",
  }).code;
}
