import { expect, test } from "bun:test";
import { extensionfulImports } from "./check-imports";

test("detects extensionful value and erased TypeScript imports", () => {
  const imports = extensionfulImports(
    `
    import { value } from './value.js';
    import /* tooling */ type { Type } from './type.ts';
    import { type Other } from '../other.mts';
    export type { Public } from './public.ts';
    export type * as Alias from './alias.cts';
    type Query = import('./query.ts').Query;
    await import('./lazy.ts');
  `,
    "sample.ts",
  );
  expect(new Set(imports)).toEqual(
    new Set([
      "./value.js",
      "./type.ts",
      "../other.mts",
      "./public.ts",
      "./alias.cts",
      "./query.ts",
      "./lazy.ts",
    ]),
  );
});

test("allows filenames, package exports, JSON, and extensionless imports", () => {
  expect(
    extensionfulImports(
      `
    import { value } from './value';
    import pkg from '../package.json';
    import { serve } from '@nones/agentflow-core';
    // import type { Example } from './documentation.ts';
    const snippet = "import type { Example } from './documentation.ts'";
    const url = new URL('./workflow.ts', import.meta.url);
    await import(url.href);
  `,
      "sample.ts",
    ),
  ).toEqual([]);
});
