import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const MAX_DSH_ICON_BYTES = 256 * 1024;
const MAX_MARKET_SCREENSHOTS = 8;
const RASTER_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp"]);

describe("DSH Marketplace & Manifest Asset Contract", () => {
  it("declares valid root screenshots.json for awesome-dsh-plugin & dshmarket list cards", () => {
    const file = resolve(ROOT, "screenshots.json");
    assert.ok(existsSync(file), "screenshots.json must exist beside package.json");
    const doc = JSON.parse(readFileSync(file, "utf8"));
    assert.ok(Array.isArray(doc?.screenshots), "screenshots.json must contain a screenshots array");
    assert.ok(doc.screenshots.length >= 1, "screenshots.json must declare at least 1 screenshot");
    assert.ok(
      doc.screenshots.length <= MAX_MARKET_SCREENSHOTS,
      `screenshots.json must declare at most ${MAX_MARKET_SCREENSHOTS} screenshots`,
    );
    assert.equal(
      doc.screenshots[0],
      "assets/screenshots/00-logo-cover.png",
      "logo cover must be the first marketplace screenshot (index 0)",
    );

    const seen = new Set();
    for (const rel of doc.screenshots) {
      assert.equal(typeof rel, "string", "each screenshot entry must be a string");
      assert.ok(rel.trim() === rel && rel.length > 0, "screenshot path must be non-empty trimmed string");
      assert.ok(!rel.startsWith("/") && !rel.startsWith("./"), `use clean relative path without leading / or ./: ${rel}`);
      assert.ok(!rel.split("/").includes(".."), `screenshot path must stay inside repo: ${rel}`);
      assert.ok(
        RASTER_EXTS.has(extname(rel).toLowerCase()),
        `dshmarket storefront cards require raster images (PNG/JPEG/WebP, no SVG): ${rel}`,
      );
      assert.ok(!seen.has(rel), `duplicate screenshot path: ${rel}`);
      seen.add(rel);

      const abs = resolve(ROOT, rel);
      assert.ok(existsSync(abs), `declared screenshot file must exist: ${rel}`);
      const st = statSync(abs);
      assert.ok(st.isFile() && st.size > 0, `declared screenshot must be a non-empty file: ${rel}`);
      assert.ok(st.size <= 5 * 1024 * 1024, `screenshot must stay within DSH 5 MiB detailImageMaxBytes: ${rel}`);
    }
  });

  it("satisfies DSH manifest icon, locale meta.detail, and npm files packaging requirements", () => {
    const pkg = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8"));
    assert.equal(pkg.icon, "./assets/icon.png");
    assert.equal(pkg.exports?.["./icon"], "./assets/icon.png");

    const iconAbs = resolve(ROOT, pkg.icon);
    assert.ok(existsSync(iconAbs), "manifest icon file must exist");
    const iconStat = statSync(iconAbs);
    assert.ok(
      iconStat.size > 0 && iconStat.size <= MAX_DSH_ICON_BYTES,
      `icon must be <= 256 KiB per dsh-package-manifest (got ${iconStat.size} bytes)`,
    );

    const files = Array.isArray(pkg.files) ? pkg.files : [];
    for (const required of [
      "screenshots.json",
      "assets/icon.png",
      "assets/screenshots/*.png",
      "locale/*.json",
      "README.md",
      "README.en.md",
    ]) {
      assert.ok(files.includes(required), `package.json files must include "${required}"`);
    }

    for (const loc of ["locale/zh.json", "locale/en.json"]) {
      const parsed = JSON.parse(readFileSync(resolve(ROOT, loc), "utf8"));
      const detail = parsed?.meta?.detail;
      assert.equal(typeof detail, "string", `${loc} must declare meta.detail`);
      assert.ok(/\.(?:md|markdown)$/i.test(detail), `${loc} meta.detail must be Markdown`);
      assert.ok(
        !detail.includes("\\") && !detail.split("/").some((s) => s === "" || s === "." || s === ".."),
        `${loc} meta.detail must be a clean relative path`,
      );
      assert.ok(existsSync(resolve(ROOT, detail)), `${loc} meta.detail target must exist: ${detail}`);
    }
  });
});
