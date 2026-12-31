import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import ts from "typescript";

const testPath = /(?:\.(?:test|spec)|(?:^|\/)(?:__tests__|tests)\/.+|^scripts\/client-startup)\.[cm]?[jt]sx?$/;

function waits(file, source) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const timers = new Set(["setTimeout", "sleep", "sleepSync"]);
  const aliases = new Set();
  const calls = [];
  const lines = source.split(/\r?\n/);
  for (const stmt of tree.statements) {
    if (!ts.isImportDeclaration(stmt) || !/^(?:bun|(?:node:)?timers(?:\/promises)?)$/.test(stmt.moduleSpecifier.text)) continue;
    const bindings = stmt.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      for (const item of bindings.elements) {
        if (timers.has((item.propertyName ?? item.name).text)) aliases.add(item.name.text);
      }
    }
  }
  function nameOf(node) {
    if (ts.isIdentifier(node)) return node.text;
    if (ts.isPropertyAccessExpression(node)) return node.name.text;
    if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
      return node.argumentExpression.text;
    }
  }
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.initializer) {
      if (ts.isIdentifier(node.name) && timers.has(nameOf(node.initializer))) {
        aliases.add(node.name.text);
      }
      if (ts.isObjectBindingPattern(node.name)) {
        for (const prop of node.name.elements) {
          if (ts.isIdentifier(prop.name) && timers.has((prop.propertyName ?? prop.name).text)) {
            aliases.add(prop.name.text);
          }
        }
      }
    }
    if (ts.isCallExpression(node)) {
      const fn = node.expression;
      const name = nameOf(fn);
      const alias = ts.isIdentifier(fn) && aliases.has(name);
      const blocking = name === "wait" && fn.expression?.getText(tree) === "Atomics";
      if (timers.has(name) || alias || blocking) {
        const line = tree.getLineAndCharacterOfPosition(node.getStart(tree)).line;
        if (!/^\s*\/\/ test-timer: \S/.test(lines[line - 1])) {
          calls.push({ line: line + 1, call: node.getText(tree) });
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return calls;
}

// Match individual calls, including duplicates. Removing one wait never buys a different one.
export function newWaits(file, before, after) {
  if (!testPath.test(file)) return [];
  const remaining = waits(file, before);
  return waits(file, after).filter(({ call }) => {
    const index = remaining.findIndex((old) => old.call === call);
    if (index < 0) return true;
    remaining.splice(index, 1);
    return false;
  });
}

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8" });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const base = process.argv[2] ?? "HEAD";
  const tracked = git("diff", "--no-renames", "--name-only", "--diff-filter=AM", "-z", base, "--");
  const untracked = git("ls-files", "--others", "--exclude-standard", "-z");
  const existing = new Set(git("ls-tree", "-r", "--name-only", "-z", base).split("\0"));
  for (const file of (tracked + untracked).split("\0").filter((file) => testPath.test(file))) {
    const before = existing.has(file) ? git("show", `${base}:${file}`) : "";
    for (const { line } of newWaits(file, before, readFileSync(file, "utf8"))) {
      console.error(`${file}:${line}: new test timer. Await the observed event or advance a virtual clock.`);
      process.exitCode = 1;
    }
  }
}
