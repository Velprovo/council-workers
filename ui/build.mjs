import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const srcDir = path.join(__dirname, "src");
const distDir = path.join(__dirname, "dist");
fs.mkdirSync(distDir, { recursive: true });

const jsResult = await esbuild.build({
  entryPoints: [path.join(srcDir, "main.js")],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["es2022"],
  minify: true,
  write: false,
});

const bundledJs = jsResult.outputFiles[0].text;
const css = fs.readFileSync(path.join(srcDir, "styles.css"), "utf8");
const template = fs.readFileSync(path.join(srcDir, "template.html"), "utf8");

// Escape closing script tags defensively when inlining JS into HTML
const safeJs = bundledJs.replace(/<\/script>/gi, "<\\/script>");
const finalHtml = template
  .replace("/*__INLINE_CSS__*/", () => css)
  .replace("/*__INLINE_JS__*/", () => safeJs);

const outPath = path.join(distDir, "config.html");
fs.writeFileSync(outPath, finalHtml, "utf8");

const sizeKb = (Buffer.byteLength(finalHtml, "utf8") / 1024).toFixed(1);
console.log(`Built ${outPath} (${sizeKb} KB)`);
