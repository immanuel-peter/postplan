import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const THEME_INDEPENDENT_VARS = new Set(["--mono"]);
const SHARED_ERROR_TOKENS = ["--bg", "--text", "--muted", "--line", "--surface", "--btn", "--btn-text"];

function extractBlock(source: string, pattern: RegExp, label: string): string {
  const match = pattern.exec(source);
  assert.ok(match?.[1], `Could not locate ${label}`);
  return match[1];
}

function parseCustomProps(block: string): Map<string, string> {
  const props = new Map<string, string>();
  for (const match of block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+?)\s*(?:;|$)/g)) {
    const [, name, value] = match;
    if (name && value) {
      props.set(name, value);
    }
  }
  return props;
}

describe("theme token parity", () => {
  const css = readFileSync(join(repoRoot, "src", "public", "app.css"), "utf8");
  const lightProps = parseCustomProps(
    extractBlock(css, /:root,\s*\.theme-light\s*\{([^}]+)\}/, ":root, .theme-light block in src/public/app.css"),
  );
  const darkProps = parseCustomProps(
    extractBlock(
      css,
      /:root\[data-theme="dark"\],\s*\.theme-dark\s*\{([^}]+)\}/,
      ":root[data-theme=\"dark\"], .theme-dark block in src/public/app.css",
    ),
  );
  const systemDarkProps = parseCustomProps(
    extractBlock(
      css,
      /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root:not\(\[data-theme="light"\]\)\s*\{([^}]+)\}/,
      "@media (prefers-color-scheme: dark) block in src/public/app.css",
    ),
  );

  it("defines every theme color token in both light and dark blocks in src/public/app.css", () => {
    const lightKeys = [...lightProps.keys()].filter((key) => !THEME_INDEPENDENT_VARS.has(key)).sort();
    const darkKeys = [...darkProps.keys()].filter((key) => !THEME_INDEPENDENT_VARS.has(key)).sort();
    assert.deepEqual(
      darkKeys,
      lightKeys,
      "Light and dark theme blocks in src/public/app.css drifted: define every color token in both :root/.theme-light and :root[data-theme=\"dark\"]/.theme-dark.",
    );
  });

  it("keeps @media (prefers-color-scheme: dark) identical to the explicit dark token block", () => {
    assert.deepEqual(
      Object.fromEntries(systemDarkProps),
      Object.fromEntries(darkProps),
      "System dark (@media prefers-color-scheme: dark) in src/public/app.css drifted from :root[data-theme=\"dark\"], .theme-dark.",
    );
  });

  it("keeps standalone error-page and asset-viewer palette tokens in sync with src/public/app.css", () => {
    for (const file of ["errors.ts", "asset-viewer.ts"] as const) {
      const source = readFileSync(join(repoRoot, "src", "lib", file), "utf8");
      const standaloneLight = parseCustomProps(
        extractBlock(source, /const LIGHT = `([^`]+)`;/, `LIGHT constant in src/lib/${file}`),
      );
      const standaloneDark = parseCustomProps(
        extractBlock(source, /const DARK = `([^`]+)`;/, `DARK constant in src/lib/${file}`),
      );

      for (const token of SHARED_ERROR_TOKENS) {
        assert.equal(
          standaloneLight.get(token),
          lightProps.get(token),
          `src/lib/${file} LIGHT ${token} must match src/public/app.css`,
        );
        assert.equal(
          standaloneDark.get(token),
          darkProps.get(token),
          `src/lib/${file} DARK ${token} must match src/public/app.css`,
        );
      }
    }
  });
});
