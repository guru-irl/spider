import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, test } from "vitest";

function wrongChecks(file: string, source: string): string[] {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const v4Only = new Set(["isMachineId", "isRoamUuid"]);
  const violations: string[] = [];
  const isV4 = (node: ts.Node) => /-(?:4|\[4\])\[/.test(node.getText(tree));
  function collect(node: ts.Node) {
    if ((ts.isVariableDeclaration(node) || ts.isFunctionDeclaration(node)) && node.name && isV4(node)) {
      v4Only.add(node.name.getText(tree));
    }
    ts.forEachChild(node, collect);
  }
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) && node.arguments.length === 1) {
      const callee = node.expression;
      let check: ts.Expression = callee;
      let arg = node.arguments[0];
      if (ts.isPropertyAccessExpression(callee)) {
        if (["test", "exec"].includes(callee.name.text)) check = callee.expression;
        if (["every", "some", "filter", "match", "search"].includes(callee.name.text)) {
          check = arg;
          arg = callee.expression;
        }
      }
      const value = (ts.isPropertyAccessExpression(arg) ? arg.name : arg).getText(tree);
      if (/session|\bcontroller\b|\brouter\b/i.test(value) && (v4Only.has(check.getText(tree)) || isV4(check))) {
        const { line } = tree.getLineAndCharacterOfPosition(node.getStart(tree));
        violations.push(`${file}:${line + 1}: ${node.getText(tree)}`);
      }
    }
    ts.forEachChild(node, visit);
  }
  collect(tree);
  visit(tree);
  return violations;
}

test("detects v4-only session checks without flagging adjacent machine checks", () => {
  const v4 = "/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/";
  const sample = `const uuid = ${v4};
    isMachineId(session.home.machine) && isMachineId(\n      controllerSessionId);
    uuid.test(owner.session);
    sessionIds.every(isMachineId);
    controller.match(uuid);
    ${v4}.test(row["sessionId"]);
    isSessionId(session) && uuid.test(run);`;
  expect(wrongChecks("sample", sample)).toHaveLength(5);
});

test("deploy never validates Pi sessions as machine IDs or v4-only UUIDs", () => {
  const src = fileURLToPath(new URL("../", import.meta.url));
  const files = readdirSync(src).filter(name => /^(deploy|fleet)-.*\.ts$/.test(name) && !name.endsWith(".test.ts"));
  expect(files).toContain("deploy-approve.ts");
  expect(files.flatMap(name => wrongChecks(name, readFileSync(join(src, name), "utf8")))).toEqual([]);
});
