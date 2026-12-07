import { lstatSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigError } from "@nones/agentflow";
import { contentTypeFor } from "./security";

interface BuiltFile {
  bytes: Uint8Array;
  contentType: string;
}

/**
 * Browser assets are built once at startup with Bun.build and served from
 * memory. Requests can only name entries in this allowlist, so there is no
 * filesystem path (or symlink target) selected by a browser. A missing or
 * failing frontend build fails the process instead of serving a placeholder.
 */
export class AssetSource {
  readonly root: string;
  private index: string | undefined;
  private readonly files = new Map<string, BuiltFile>();
  private prepared = false;

  constructor(root: string) {
    this.root = resolve(root);
  }

  async prepare(): Promise<void> {
    if (this.prepared) return;
    const html =
      (await existing(join(this.root, "index.html"))) ??
      (await existing(join(this.root, "dist", "index.html")));
    const script =
      (await existing(join(this.root, "main.tsx"))) ??
      (await existing(join(this.root, "main.ts"))) ??
      (await existing(join(this.root, "main.js"))) ??
      (await existing(join(this.root, "dist", "main.js")));
    if (html === undefined && script === undefined) {
      throw new ConfigError(
        `AgentFlow UI browser entry is missing under ${this.root}`,
        "ship src/web/index.html or src/web/main.tsx in the package",
      );
    }

    const entry = html ?? (script as string);
    const result = await Bun.build({
      entrypoints: [entry],
      target: "browser",
      sourcemap: "none",
      minify: true,
      // Fonts are served from the fixed /assets/fonts allowlist instead of
      // being inlined as data URLs, which the console CSP would reject.
      external: ["*.woff2"],
      define: { "process.env.NODE_ENV": '"production"' },
    });
    if (!result.success) {
      const detail = result.logs
        .map((log) => `${log.level ?? "error"}: ${log.message}`)
        .join("\n");
      throw new ConfigError(
        `AgentFlow UI browser build failed for ${entry}`,
        detail || "see the build logs above",
      );
    }

    const outputs = await Promise.all(
      result.outputs.map(async (output) => ({
        name: basename(output.path),
        bytes: new Uint8Array(await output.arrayBuffer()),
      })),
    );
    if (outputs.length === 0) {
      throw new ConfigError(
        `AgentFlow UI browser build produced no output for ${entry}`,
      );
    }

    const mapped = new Map<string, string>();
    for (const output of outputs) {
      if (output.name.toLowerCase().endsWith(".html")) continue;
      const url = `/assets/${output.name}`;
      mapped.set(output.name, url);
      this.files.set(`assets/${output.name}`, {
        bytes: output.bytes,
        contentType: contentTypeFor(output.name),
      });
    }

    let htmlOutput = outputs.find((output) =>
      output.name.toLowerCase().endsWith(".html"),
    );
    if (htmlOutput === undefined) {
      const js = outputs.find((output) => /\.m?js$/i.test(output.name));
      if (js === undefined) {
        throw new ConfigError(
          `AgentFlow UI browser build has no JavaScript entry for ${entry}`,
        );
      }
      const css = outputs.filter((output) => output.name.endsWith(".css"));
      htmlOutput = {
        name: "index.html",
        bytes: new TextEncoder().encode(
          syntheticIndexHtml(
            mapped.get(js.name) as string,
            css.map((output) => mapped.get(output.name) as string),
          ),
        ),
      };
    }

    this.index = rewriteHtml(
      new TextDecoder().decode(htmlOutput.bytes),
      mapped,
    );
    await this.collectFonts();
    this.prepared = true;
  }

  /**
   * Bun.build leaves `url()` font references untouched, so the two packaged
   * Montserrat subsets are added to the same in-memory allowlist under
   * `/assets/fonts/`. The CSS uses a relative `./fonts/...` URL, which resolves
   * there from the hashed stylesheet. The paths are fixed package assets, not a
   * directory scan, and symlinks are refused.
   */
  private async collectFonts(): Promise<void> {
    const directory = join(this.root, "fonts");
    const names = ["Montserrat-latin.woff2", "Montserrat-cyrillic.woff2"];
    for (const name of names) {
      const path = join(directory, name);
      try {
        const entry = lstatSync(path);
        if (entry.isSymbolicLink() || !statSync(path).isFile()) continue;
      } catch {
        continue;
      }
      const file = Bun.file(path);
      if (!(await file.exists())) continue;
      this.files.set(`assets/fonts/${name}`, {
        bytes: new Uint8Array(await file.arrayBuffer()),
        contentType: contentTypeFor(name),
      });
    }
  }

  get hasIndex(): boolean {
    return this.index !== undefined;
  }

  async indexHtml(): Promise<string> {
    if (this.index === undefined) {
      throw new ConfigError("AgentFlow UI browser entry was not prepared");
    }
    return this.index;
  }

  async read(relative: string): Promise<Response | undefined> {
    const clean = safeRelativePath(relative);
    if (clean === undefined) return undefined;
    const file = this.files.get(clean);
    if (file === undefined) return undefined;
    return new Response(arrayBuffer(file.bytes), {
      headers: {
        "content-type": file.contentType,
        "cache-control": "public, max-age=60",
        "x-content-type-options": "nosniff",
      },
    });
  }
}

function arrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
}

export function defaultWebRoot(): string {
  return fileURLToPath(new URL("./web/", import.meta.url));
}

async function existing(path: string): Promise<string | undefined> {
  return (await Bun.file(path).exists()) ? path : undefined;
}

function safeRelativePath(value: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return undefined;
  }
  if (decoded === "" || decoded.includes("\0")) return undefined;
  const normalized = decoded.replace(/^\/+/, "");
  if (normalized.split("/").some((part) => part === ".." || part === "."))
    return undefined;
  return normalized;
}

function rewriteHtml(html: string, mapped: Map<string, string>): string {
  let rewritten = html;
  for (const [name, url] of mapped) {
    const escaped = escapeRegExp(name);
    rewritten = rewritten.replace(
      new RegExp(`((?:src|href)=["'])[^"']*${escaped}(["'])`, "gi"),
      `$1${url}$2`,
    );
  }
  return rewritten;
}

function syntheticIndexHtml(script: string, styles: readonly string[]): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>AgentFlow UI</title>
    ${styles.map((style) => `<link rel="stylesheet" href="${style}" />`).join("\n    ")}
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="${script}"></script>
  </body>
</html>
`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
