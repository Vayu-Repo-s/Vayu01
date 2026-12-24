import { readFileSync, readdirSync } from "node:fs";
import { expect, it } from "vitest";
import ts from "typescript";

it("requires POST on every management form before hydration", () => {
  const dir = new URL(".", import.meta.url);
  const forms: string[] = [];
  for (const file of readdirSync(dir).filter((name) => name.endsWith(".tsx"))) {
    const source = ts.createSourceFile(
      file,
      readFileSync(new URL(file, dir), "utf8"),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX,
    );
    function visit(node: ts.Node) {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const tag = node.tagName.getText(source);
        if (tag === "form") forms.push(file);
        for (const attr of node.attributes.properties) {
          if (ts.isJsxAttribute(attr)) expect(attr.name.getText(source).toLowerCase()).not.toBe("formmethod");
        }
        if (tag === "form")
          expect(
            node.attributes.properties.some(
              (a) =>
                ts.isJsxAttribute(a) &&
                a.name.getText(source) === "method" &&
                a.initializer &&
                ts.isStringLiteral(a.initializer) &&
                a.initializer.text === "post",
            ),
            file,
          ).toBe(true);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  expect(forms.length).toBeGreaterThanOrEqual(6);
});
