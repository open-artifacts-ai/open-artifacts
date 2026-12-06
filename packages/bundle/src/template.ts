function isWhitespace(c: string): boolean {
  return c === " " || c === "\t" || c === "\r" || c === "\n";
}

/** Index of the next non-whitespace, non-comment character at or after `i`. */
function nextNonTrivia(text: string, i: number): number {
  let k = i;
  while (k < text.length) {
    const c = text[k] as string;
    const n = text[k + 1];
    if (isWhitespace(c)) {
      k++;
    } else if (c === "/" && n === "/") {
      k += 2;
      while (k < text.length && text[k] !== "\n" && text[k] !== "\r") k++;
    } else if (c === "/" && n === "*") {
      const end = text.indexOf("*/", k + 2);
      k = end < 0 ? text.length : end + 2;
    } else {
      return k;
    }
  }
  return k;
}

/** Remove // and /* *\/ comments and trailing commas, leaving strings intact. */
export function stripJsonc(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i] as string;
    const n = text[i + 1];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === "/" && n === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i++;
    } else if (c === "/" && n === "*") {
      const end = text.indexOf("*/", i + 2);
      out += " ";
      i = end < 0 ? text.length : end + 2;
    } else if (c === ",") {
      const next = text[nextNonTrivia(text, i + 1)];
      if (next !== "}" && next !== "]") out += c;
      i++;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

// biome-ignore lint/suspicious/noExplicitAny: the template is arbitrary JSON
export type Template = Record<string, any>;

export function parseTemplate(text: string): Template {
  return JSON.parse(stripJsonc(text)) as Template;
}
