import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";
import { INTERCOM_CATALOG_NODE_VERSIONS } from "@spider/intercom/broker/resident-admission";
import { prerequisiteDiagnostics } from "../inventory";
import { healthyInventory } from "./bootstrap-fixture";

it("keeps broker Node support equal to inventory acceptance", () => {
  const source = ts.createSourceFile("inventory.ts", readFileSync(fileURLToPath(new URL("../inventory.ts", import.meta.url)), "utf8"), ts.ScriptTarget.Latest, true);
  const fn = source.statements.find((node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === "prerequisiteDiagnostics");
  const condition = fn?.body?.statements.find((node): node is ts.IfStatement => ts.isIfStatement(node) && node.expression.getText(source).includes("value.nodeVersion"))?.expression;
  // Require the complete rejection expression to be a conjunction of exact versions.
  const versions = (node: ts.Expression | undefined): string[] => {
    if (!node || !ts.isBinaryExpression(node)) throw new Error("Unrecognized Node inventory rule");
    if (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) return [...versions(node.left), ...versions(node.right)];
    if (node.operatorToken.kind !== ts.SyntaxKind.ExclamationEqualsEqualsToken || node.left.getText(source) !== "value.nodeVersion" || !ts.isStringLiteral(node.right))
      throw new Error("Unrecognized Node inventory rule");
    return [node.right.text];
  };
  expect([...INTERCOM_CATALOG_NODE_VERSIONS].sort()).toEqual(versions(condition).sort());
  for (const version of INTERCOM_CATALOG_NODE_VERSIONS)
    expect(prerequisiteDiagnostics({ ...healthyInventory(), nodeVersion: version })).toEqual([]);
});
