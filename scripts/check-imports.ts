const ts = new Bun.Transpiler({ loader: "ts" });
const tsx = new Bun.Transpiler({ loader: "tsx" });
const relativeCode = /^\.\.?\/.*\.(?:[cm]?[jt]s|[jt]sx)(?:[?#].*)?$/u;
const whitespace = String.raw`(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*`;
const identifier = String.raw`[\w$]+`;
const quoted = String.raw`(?:"([^"\n]*)"|'([^'\n]*)')`;

const explicitFrom =
  String.raw`\b(?:import|export)\b${whitespace}(?:type\b${whitespace})?` +
  String.raw`(?:${identifier}${whitespace},${whitespace})?` +
  String.raw`(?:\{[^}]*\}|\*${whitespace}(?:as\b${whitespace}${identifier})?|${identifier})` +
  String.raw`${whitespace}from\b${whitespace}${quoted}`;
const explicitImport = String.raw`\bimport${whitespace}\(${whitespace}${quoted}`;
const commentsAndStrings =
  /\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`/u
    .source;
const explicitSpecifiers = new RegExp(
  `${explicitFrom}|${explicitImport}|${commentsAndStrings}`,
  "gu",
);

export function extensionfulImports(source: string, file: string) {
  const transpiler = file.endsWith("x") ? tsx : ts;
  const code = source.replace(/^#![^\n]*\n/u, "");
  const specifiers = transpiler.scanImports(code).map(({ path }) => path);
  // Bun's runtime import scanner erases type imports, including re-exports and import types.
  for (const match of code.matchAll(explicitSpecifiers)) {
    const path = match[1] ?? match[2] ?? match[3] ?? match[4];
    if (path !== undefined) specifiers.push(path);
  }
  return [
    ...new Set(specifiers.filter((specifier) => relativeCode.test(specifier))),
  ];
}

if (import.meta.main) {
  const root = new URL("../", import.meta.url);
  // Source entrypoints, including apps/cli/src/main.ts, are collected below.
  const paths: string[] = [];
  const files = new Bun.Glob("**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}");
  for (const directory of [
    "apps",
    "examples",
    "modules",
    "providers",
    "scripts",
    "strategy",
    "test",
  ]) {
    for await (const path of files.scan(
      Bun.fileURLToPath(new URL(`${directory}/`, root)),
    )) {
      if (
        !path
          .split("/")
          .some((part) =>
            ["node_modules", ".tmp", "dist", "coverage"].includes(part),
          )
      ) {
        paths.push(`${directory}/${path}`);
      }
    }
  }

  for (const path of paths.sort()) {
    for (const specifier of extensionfulImports(
      await Bun.file(new URL(path, root)).text(),
      path,
    )) {
      console.error(`${path}: remove the code extension from ${specifier}`);
      process.exitCode = 1;
    }
  }
}
