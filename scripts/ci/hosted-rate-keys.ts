import ts from "typescript";
import { RATE_PREFIX } from "../../packages/shared/dist/rate-keys.js";

// Guard the *uses*, not just the export. An inline key (including an
// interpolated prefix) must not bypass the registry. Only the original
// literal scan anchors may use "satisfies RatePrefix/RateKey" while the
// previous reader is in use. No server code is run to discover keys.
const forwarders = new Map([
  ["bus/routes.ts", "limited"],
  ["bus/rate-limit.ts", "overLimit"],
  ["runtime/routes.ts", "anonLimit"],
  ["streams/routes.ts", "anonStreamLimit"],
]);

type Scope = Map<string, ts.Expression>;
export function rateKeyUses(
  path: string,
  text: string,
  regenerate?: (updated: string) => void,
): Set<string> {
  const found = new Set<string>();
  const edits = new Map<number, { length: number; prefix: string }>();
  if (
    !/\b(?:limit|limited|anonLimit|anonStreamLimit|overLimit|RL_KEYS)\b/.test(
      text,
    )
  )
    return found;
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);

  function fail(node: ts.Node): never {
    const { line } = file.getLineAndCharacterOfPosition(node.getStart());
    throw new Error(
      `unclassified rate key in ${path}:${line + 1} (${node.getText().slice(0, 100)}). Declare its prefix, scope and routes in rate-keys.ts`,
    );
  }

  function key(
    node: ts.Expression,
    scope: Scope,
    depth = 0,
    used = true,
  ): void {
    if (depth > 12) fail(node);
    const visit = (expr: ts.Expression) => key(expr, scope, depth + 1, used);
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.PlusToken
    ) {
      visit(node.left);
      return;
    }
    if (ts.isConditionalExpression(node)) {
      visit(node.whenTrue);
      visit(node.whenFalse);
      return;
    }
    if (ts.isIdentifier(node)) {
      const init = scope.get(node.text);
      if (init) {
        visit(init);
        return;
      }
      const fn = ts.findAncestor(node, ts.isFunctionDeclaration);
      if (
        node.text === "key" &&
        fn?.name &&
        forwarders.get(path) === fn.name.text
      )
        return;
    }
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression)
    ) {
      const name = node.name.text;
      if (
        node.expression.text === "RATE_PREFIX" &&
        name !== "code" &&
        Object.hasOwn(RATE_PREFIX, name)
      ) {
        if (used) found.add(name);
        return;
      }
      if (node.expression.text === "RL_KEYS") {
        const init = scope.get(`RL_KEYS.${name}`);
        if (init) {
          visit(init);
          return;
        }
      }
    }
    if (ts.isSatisfiesExpression(node) && ts.isTypeReferenceNode(node.type)) {
      const arg = node.type.typeArguments?.[0];
      const id =
        arg && ts.isLiteralTypeNode(arg) && ts.isStringLiteral(arg.literal)
          ? arg.literal.text
          : "";
      const value = node.expression;
      if (!Object.hasOwn(RATE_PREFIX, id)) fail(node);
      const prefix = RATE_PREFIX[id as keyof typeof RATE_PREFIX];
      const type = node.type.typeName.getText();
      if (id === "code") {
        // The only dynamic prefix is the existing install-scoped code key.
        if (
          type !== "RateKey" ||
          !ts.isTemplateExpression(value) ||
          value.templateSpans.length !== 2 ||
          value.getText() !== `\`${prefix}\${ip}\``
        )
          fail(node);
      } else {
        const literal =
          type === "RatePrefix" && ts.isStringLiteral(value)
            ? value.text
            : type === "RateKey" && ts.isTemplateExpression(value)
              ? value.head.text
              : null;
        const start = value.getStart() + 1;
        if (!literal || text.slice(start, start + literal.length) !== literal)
          fail(node);
        // Only --write updates the typed literal projections for old readers.
        // Never rewrite an interpolation, escape, expression or suffix.
        if (literal !== prefix) {
          if (!regenerate || !/^[a-z0-9:-]+:$/.test(prefix)) fail(node);
          edits.set(start, { length: literal.length, prefix });
        }
      }
      if (used) found.add(id);
      return;
    }
    // Shared Workers namespace the already checked tenant key once.
    if (
      path === "multitenant/env.ts" &&
      ts.isTemplateExpression(node) &&
      node.head.text === "" &&
      node.templateSpans.length === 2 &&
      node.templateSpans[0].expression.getText() === "installId" &&
      node.templateSpans[0].literal.text === ":" &&
      node.templateSpans[1].expression.getText() === "key" &&
      node.templateSpans[1].literal.text === ""
    )
      return;
    fail(node);
  }

  function walk(node: ts.Node, outer: Scope) {
    const scope = ts.isBlock(node) ? new Map(outer) : outer;
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer
    ) {
      const name = node.name.text;
      const expr = node.initializer;
      if (name === "RL_KEYS") {
        const obj = ts.isAsExpression(expr) ? expr.expression : expr;
        if (!ts.isObjectLiteralExpression(obj)) fail(obj);
        for (const prop of obj.properties) {
          if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name))
            fail(prop);
          scope.set(`RL_KEYS.${prop.name.text}`, prop.initializer);
          // Check new aliases even when no handler uses them yet.
          key(prop.initializer, scope, 0, false);
        }
      } else scope.set(name, expr);
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const [args, value] = node.arguments;
      if (
        (ts.isPropertyAccessExpression(callee) &&
          callee.name.text === "limit") ||
        (ts.isElementAccessExpression(callee) &&
          ts.isStringLiteral(callee.argumentExpression) &&
          callee.argumentExpression.text === "limit")
      ) {
        const options =
          args && ts.isIdentifier(args) ? (scope.get(args.text) ?? args) : args;
        if (options && ts.isObjectLiteralExpression(options)) {
          const [prop] = options.properties;
          if (options.properties.length !== 1 || prop.name?.getText() !== "key")
            fail(options);
          if (ts.isPropertyAssignment(prop)) key(prop.initializer, scope);
          else if (ts.isShorthandPropertyAssignment(prop))
            key(prop.name, scope);
          else fail(prop);
        } else if (!ts.isCallExpression(callee.expression)) {
          // Drizzle chains query calls ending in .limit(n).
          fail(node);
        }
      }
      if (ts.isIdentifier(callee) && value) {
        if (
          ["anonLimit", "anonStreamLimit"].includes(callee.text) ||
          (callee.text === "limited" && path === "bus/routes.ts")
        )
          key(value, scope);
        if (callee.text === "overLimit") {
          if (!ts.isArrayLiteralExpression(value)) fail(value);
          for (const item of value.elements) key(item, scope);
        }
      }
    }
    ts.forEachChild(node, (child) => walk(child, scope));
  }
  walk(file, new Map());
  if (edits.size) {
    let updated = text;
    for (const [start, { length, prefix }] of [...edits].sort(
      ([a], [b]) => b - a,
    ))
      updated =
        updated.slice(0, start) + prefix + updated.slice(start + length);
    regenerate?.(updated);
  }
  return found;
}
