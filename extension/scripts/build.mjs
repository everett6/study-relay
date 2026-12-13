#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const extRoot = path.resolve(__dirname, "..");
const distRoot = path.join(extRoot, "dist");
const bundleDir = path.join(distRoot, "_bundles");
const webExtDir = path.resolve(extRoot, "..", "web", "public", "extensions");

const TARGETS = ["chrome", "firefox", "safari"];

const ENTRY_POINTS = [
  { src: "src/background/index.ts", out: "background.js" },
  { src: "src/popup/popup.ts", out: "popup/popup.js" },
  { src: "src/blocked/blocked.ts", out: "blocked/blocked.js" },
  { src: "src/options/options.ts", out: "options/options.js" },
];

const STATIC_FILES = [
  { src: "src/styles/theme.css", dest: "styles/theme.css" },
  { src: "src/popup/popup.html", dest: "popup/popup.html" },
  { src: "src/popup/popup.css", dest: "popup/popup.css" },
  { src: "src/blocked/blocked.html", dest: "blocked/blocked.html" },
  { src: "src/blocked/blocked.css", dest: "blocked/blocked.css" },
  { src: "src/options/options.html", dest: "options/options.html" },
  { src: "src/options/options.css", dest: "options/options.css" },
  { src: "assets/icons/icon-16.png", dest: "icons/icon-16.png" },
  { src: "assets/icons/icon-32.png", dest: "icons/icon-32.png" },
  { src: "assets/icons/icon-48.png", dest: "icons/icon-48.png" },
  { src: "assets/icons/icon-128.png", dest: "icons/icon-128.png" },
];

function ensureFileExists(absPath, label) {
  if (!fs.existsSync(absPath)) {
    throw new Error(`Missing required file (${label}): ${absPath}`);
  }
  const stat = fs.statSync(absPath);
  if (!stat.isFile() || stat.size === 0) {
    throw new Error(`Expected non-empty regular file (${label}): ${absPath}`);
  }
}

async function loadEsbuild() {
  if (process.env.STUDY_FLOW_BUNDLER === "rolldown") {
    return null;
  }
  const require = createRequire(import.meta.url);
  try {
    const esbuildPath = require.resolve("esbuild", { paths: [extRoot] });
    return await import(pathToFileURL(esbuildPath).href);
  } catch {
    return null;
  }
}

async function loadRolldown() {
  const rolldownEntry = path.resolve(
    extRoot,
    "..",
    "web",
    "node_modules",
    "rolldown",
    "dist",
    "index.mjs"
  );
  if (!fs.existsSync(rolldownEntry)) {
    return null;
  }
  return await import(pathToFileURL(rolldownEntry).href);
}

async function bundleWithEsbuild(esbuild, outDir) {
  const entryPoints = Object.fromEntries(
    ENTRY_POINTS.map((e) => [e.out.replace(/\.js$/, ""), path.join(extRoot, e.src)])
  );
  await esbuild.build({
    entryPoints,
    outdir: outDir,
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    splitting: false,
    sourcemap: false,
    logLevel: "silent",
  });
}

async function bundleWithRolldown(rolldownMod, outDir) {
  const tsconfigPath = path.join(extRoot, "tsconfig.json");
  for (const entry of ENTRY_POINTS) {
    const outFile = path.join(outDir, entry.out);
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    const build = await rolldownMod.rolldown({
      input: path.join(extRoot, entry.src),
      platform: "browser",
      tsconfig: fs.existsSync(tsconfigPath) ? tsconfigPath : undefined,
    });
    try {
      await build.write({
        file: outFile,
        format: "esm",
        codeSplitting: false,
      });
    } finally {
      await build.close();
    }
  }
}

async function bundleEntries(outDir) {
  for (const entry of ENTRY_POINTS) {
    ensureFileExists(path.join(extRoot, entry.src), `entry ${entry.src}`);
  }

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  let bundlerName = "";
  const esbuild = await loadEsbuild();
  if (esbuild) {
    try {
      await bundleWithEsbuild(esbuild, outDir);
      bundlerName = "esbuild";
    } catch (esbuildErr) {
      const rolldownMod = await loadRolldown();
      if (!rolldownMod) {
        throw esbuildErr;
      }
      fs.rmSync(outDir, { recursive: true, force: true });
      fs.mkdirSync(outDir, { recursive: true });
      await bundleWithRolldown(rolldownMod, outDir);
      bundlerName = "rolldown";
    }
  } else {
    const rolldownMod = await loadRolldown();
    if (!rolldownMod) {
      throw new Error(
        "No bundler found. Install esbuild in extension/ (npm install) or install web/ dependencies (cd ../web && npm ci)."
      );
    }
    await bundleWithRolldown(rolldownMod, outDir);
    bundlerName = "rolldown";
  }

  for (const entry of ENTRY_POINTS) {
    ensureFileExists(path.join(outDir, entry.out), `bundle output ${entry.out}`);
  }
  return bundlerName;
}

function copyFileChecked(srcAbs, destAbs, label) {
  ensureFileExists(srcAbs, label);
  fs.mkdirSync(path.dirname(destAbs), { recursive: true });
  fs.copyFileSync(srcAbs, destAbs);
}

function walkFiles(dir, acc = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      walkFiles(full, acc);
    } else if (ent.isFile()) {
      acc.push(full);
    }
  }
  return acc;
}

function globToRegExp(glob) {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]");
  return new RegExp(`^${escaped}$`);
}

function assertTargetRelFile(targetDir, relPath, source, errors) {
  if (typeof relPath !== "string" || relPath.trim() === "") {
    errors.push(`${source}: empty path`);
    return;
  }
  const clean = relPath.split(/[?#]/)[0].replace(/^\/+/, "");
  const resolved = path.resolve(targetDir, clean);
  if (!resolved.startsWith(targetDir + path.sep)) {
    errors.push(`${source}: path escapes dist directory (${relPath})`);
    return;
  }
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    errors.push(`${source}: missing file ${clean}`);
  }
}

function extractHtmlRefs(html) {
  const refs = [];
  const tagAttrRe = /<(script|link|img)\b([^>]*)>/gi;
  const attrRe = /\b(src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  let tagMatch;
  while ((tagMatch = tagAttrRe.exec(html)) !== null) {
    const tag = tagMatch[1].toLowerCase();
    const attrs = tagMatch[2];
    let attrMatch;
    attrRe.lastIndex = 0;
    while ((attrMatch = attrRe.exec(attrs)) !== null) {
      const attr = attrMatch[1].toLowerCase();
      const val = (attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? "").trim();
      if (!val) continue;
      if (tag === "script" && attr === "src") refs.push({ kind: "script[src]", val });
      else if (tag === "link" && attr === "href") refs.push({ kind: "link[href]", val });
      else if (tag === "img" && attr === "src") refs.push({ kind: "img[src]", val });
    }
  }
  return refs;
}

function isExternalScriptRef(val) {
  return /^(?:https?:)?\/\//i.test(val) || /^(?:https?:|data:|javascript:)/i.test(val);
}

function assertNoExternalScriptRefs(targetDir, target, manifest, errors) {
  const htmlFiles = walkFiles(targetDir).filter((f) => f.endsWith(".html"));
  for (const htmlFile of htmlFiles) {
    const relHtml = path.relative(targetDir, htmlFile).split(path.sep).join("/");
    const html = fs.readFileSync(htmlFile, "utf8");
    for (const ref of extractHtmlRefs(html)) {
      if (ref.kind === "script[src]" && isExternalScriptRef(ref.val)) {
        errors.push(`${relHtml} script[src]: external script reference (${ref.val})`);
      }
    }
  }

  const manifestLabel = `manifest.json (${target})`;
  const checkManifestScript = (val, source) => {
    if (typeof val === "string" && isExternalScriptRef(val)) {
      errors.push(`${manifestLabel} ${source}: external script reference (${val})`);
    }
  };
  if (manifest.background?.service_worker) {
    checkManifestScript(manifest.background.service_worker, "background.service_worker");
  }
  if (Array.isArray(manifest.background?.scripts)) {
    manifest.background.scripts.forEach((p, idx) =>
      checkManifestScript(p, `background.scripts[${idx}]`)
    );
  }
  if (Array.isArray(manifest.content_scripts)) {
    manifest.content_scripts.forEach((cs, idx) => {
      (cs?.js ?? []).forEach((p, j) =>
        checkManifestScript(p, `content_scripts[${idx}].js[${j}]`)
      );
    });
  }
  if (Array.isArray(manifest.sandbox?.pages)) {
    manifest.sandbox.pages.forEach((p, idx) =>
      checkManifestScript(p, `sandbox.pages[${idx}]`)
    );
  }
  if (typeof manifest.devtools_page === "string") {
    checkManifestScript(manifest.devtools_page, "devtools_page");
  }
}

function validateTarget(targetDir, target) {
  const errors = [];
  const manifestPath = path.join(targetDir, "manifest.json");
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (err) {
    errors.push(`manifest.json parse error: ${err.message}`);
    return errors;
  }

  if (manifest.icons && typeof manifest.icons === "object") {
    for (const [size, p] of Object.entries(manifest.icons)) {
      assertTargetRelFile(targetDir, p, `manifest.icons["${size}"]`, errors);
    }
  } else {
    errors.push("manifest.icons is missing");
  }

  if (manifest.action) {
    if (typeof manifest.action.default_icon === "string") {
      assertTargetRelFile(targetDir, manifest.action.default_icon, "manifest.action.default_icon", errors);
    } else if (manifest.action.default_icon && typeof manifest.action.default_icon === "object") {
      for (const [size, p] of Object.entries(manifest.action.default_icon)) {
        assertTargetRelFile(targetDir, p, `manifest.action.default_icon["${size}"]`, errors);
      }
    }
    if (manifest.action.default_popup) {
      assertTargetRelFile(targetDir, manifest.action.default_popup, "manifest.action.default_popup", errors);
    }
  }

  if (manifest.background) {
    if (manifest.background.service_worker) {
      assertTargetRelFile(
        targetDir,
        manifest.background.service_worker,
        "manifest.background.service_worker",
        errors
      );
    }
    if (Array.isArray(manifest.background.scripts)) {
      manifest.background.scripts.forEach((scriptPath, idx) => {
        assertTargetRelFile(targetDir, scriptPath, `manifest.background.scripts[${idx}]`, errors);
      });
    }
    if (!manifest.background.service_worker && !Array.isArray(manifest.background.scripts)) {
      errors.push("manifest.background must declare service_worker or scripts");
    }
  }

  if (manifest.options_ui?.page) {
    assertTargetRelFile(targetDir, manifest.options_ui.page, "manifest.options_ui.page", errors);
  }

  if (Array.isArray(manifest.web_accessible_resources)) {
    const allRelFiles = walkFiles(targetDir).map((f) =>
      path.relative(targetDir, f).split(path.sep).join("/")
    );
    manifest.web_accessible_resources.forEach((entry, idx) => {
      if (!Array.isArray(entry?.resources)) return;
      for (const res of entry.resources) {
        if (typeof res === "string" && (res.includes("*") || res.includes("?"))) {
          const re = globToRegExp(res.replace(/^\/+/, ""));
          if (!allRelFiles.some((f) => re.test(f))) {
            errors.push(`manifest.web_accessible_resources[${idx}]: glob matched no files (${res})`);
          }
        } else {
          assertTargetRelFile(
            targetDir,
            res,
            `manifest.web_accessible_resources[${idx}].resources`,
            errors
          );
        }
      }
    });
  }

  assertNoExternalScriptRefs(targetDir, target, manifest, errors);

  const htmlFiles = walkFiles(targetDir).filter((f) => f.endsWith(".html"));
  for (const htmlFile of htmlFiles) {
    const relHtml = path.relative(targetDir, htmlFile).split(path.sep).join("/");
    const html = fs.readFileSync(htmlFile, "utf8");
    for (const ref of extractHtmlRefs(html)) {
      if (ref.kind === "script[src]" && isExternalScriptRef(ref.val)) {
        errors.push(`${relHtml} ${ref.kind}: external script reference (${ref.val})`);
        continue;
      }
      if (/^(?:https?:|data:|mailto:|javascript:|#)/i.test(ref.val)) continue;
      const cleanRef = ref.val.split(/[?#]/)[0];
      const absRef = cleanRef.startsWith("/")
        ? path.resolve(targetDir, cleanRef.slice(1))
        : path.resolve(path.dirname(htmlFile), cleanRef);
      if (!absRef.startsWith(targetDir + path.sep)) {
        errors.push(`${relHtml} ${ref.kind}: path escapes dist/${target} (${ref.val})`);
        continue;
      }
      if (!fs.existsSync(absRef) || !fs.statSync(absRef).isFile()) {
        errors.push(`${relHtml} ${ref.kind}: missing referenced file ${ref.val}`);
      }
    }
  }

  return errors;
}

function buildZip(targetDir, zipPath) {
  fs.rmSync(zipPath, { force: true });
  execFileSync("zip", ["-rq", zipPath, "."], { cwd: targetDir, stdio: "inherit" });
  ensureFileExists(zipPath, `zip archive ${path.basename(zipPath)}`);
}

async function main() {
  fs.mkdirSync(distRoot, { recursive: true });
  fs.mkdirSync(webExtDir, { recursive: true });

  const bundlerName = await bundleEntries(bundleDir);

  try {
    for (const target of TARGETS) {
      const targetDir = path.join(distRoot, target);
      fs.rmSync(targetDir, { recursive: true, force: true });
      fs.mkdirSync(targetDir, { recursive: true });

      for (const entry of ENTRY_POINTS) {
        copyFileChecked(
          path.join(bundleDir, entry.out),
          path.join(targetDir, entry.out),
          `bundled ${entry.out}`
        );
      }

      for (const asset of STATIC_FILES) {
        copyFileChecked(
          path.join(extRoot, asset.src),
          path.join(targetDir, asset.dest),
          `static ${asset.src}`
        );
      }

      copyFileChecked(
        path.join(extRoot, "manifests", `${target}.json`),
        path.join(targetDir, "manifest.json"),
        `manifest ${target}`
      );

      const errors = validateTarget(targetDir, target);
      if (errors.length > 0) {
        console.error(`[build:${target}] Validation failed:`);
        for (const err of errors) {
          console.error(`  - ${err}`);
        }
        process.exit(1);
      }

      const zipName = `study-flow-${target}.zip`;
      const zipPath = path.join(distRoot, zipName);
      buildZip(targetDir, zipPath);

      const webZipPath = path.join(webExtDir, zipName);
      fs.copyFileSync(zipPath, webZipPath);

      const sizeKB = (fs.statSync(zipPath).size / 1024).toFixed(1);
      console.log(
        `[build:${target}] (${bundlerName}) -> dist/${target}/ & dist/${zipName} (${sizeKB} KB) -> ../web/public/extensions/${zipName}`
      );
    }
  } finally {
    fs.rmSync(bundleDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(`[build] Failed: ${err?.stack || err?.message || err}`);
  process.exit(1);
});
