import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MODEL_PRESETS } from "./config.mjs";

const VALID_MODEL_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:/@+-]{0,127}$/;
const IGNORED_ROSTER_ALIASES = new Set([
  "fast-model",
  "balanced-model",
  "deep-model",
  "primary-model",
  "max-model",
  "space-bunny",
]);

function isValidModelId(id) {
  return typeof id === "string" && VALID_MODEL_ID.test(id.trim());
}

function dedupeModels(items, { includeEmptyFirst = false, limit = 40 } = {}) {
  const seen = new Set();
  const out = [];
  if (includeEmptyFirst) {
    seen.add("");
    out.push("");
  }
  for (const raw of items) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed || !isValidModelId(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= limit) break;
  }
  return out;
}

function discoverCodexModels(codexHome) {
  const fromConfig = [];
  const fromCache = [];

  try {
    const configPath = path.join(codexHome, "config.toml");
    if (fs.existsSync(configPath)) {
      const content = fs.readFileSync(configPath, "utf8");
      const match = /^\s*model\s*=\s*["']([^"']+)["']/m.exec(content);
      if (match && isValidModelId(match[1])) {
        fromConfig.push(match[1].trim());
      }
    }
  } catch {
    // Ignore unreadable config.toml
  }

  try {
    const cachePath = path.join(codexHome, "models_cache.json");
    if (fs.existsSync(cachePath)) {
      const parsed = JSON.parse(fs.readFileSync(cachePath, "utf8"));
      const models = Array.isArray(parsed?.models) ? parsed.models : [];
      const visible = models.filter((m) => m && isValidModelId(m.slug) && (!m.visibility || m.visibility === "list"));
      const list = visible.length > 0 ? visible : models.filter((m) => m && isValidModelId(m.slug));
      list.sort((a, b) => (Number(a.priority) || 9999) - (Number(b.priority) || 9999));
      for (const m of list) {
        fromCache.push(m.slug.trim());
      }
    }
  } catch {
    // Ignore unreadable or malformed models_cache.json
  }

  const combined = dedupeModels([...fromCache, ...fromConfig], { includeEmptyFirst: true, limit: 30 });
  if (combined.length > 1) return combined;
  return dedupeModels(MODEL_PRESETS.codex_models, { includeEmptyFirst: true, limit: 30 });
}

function readWorkbuddyRosterKeys(dshHome) {
  const scored = [];
  for (const fileName of [".workbuddy-roster-seen.cn.json", ".workbuddy-roster-seen.global.json"]) {
    try {
      const filePath = path.join(dshHome, fileName);
      if (!fs.existsSync(filePath)) continue;
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      const seenObj = parsed?.seen;
      if (!seenObj || typeof seenObj !== "object" || Array.isArray(seenObj)) continue;
      for (const [slug, ts] of Object.entries(seenObj)) {
        const trimmed = slug.trim();
        if (!trimmed || IGNORED_ROSTER_ALIASES.has(trimmed) || !isValidModelId(trimmed)) continue;
        scored.push({ slug: trimmed, ts: Number(ts) || 0 });
      }
    } catch {
      // Ignore unreadable roster file
    }
  }
  scored.sort((a, b) => b.ts - a.ts);
  return scored.map((item) => item.slug);
}

function discoverCodeBuddyModels(codebuddyHome, dshHome) {
  const fromSettings = [];
  try {
    const settingsPath = path.join(codebuddyHome, "settings.json");
    if (fs.existsSync(settingsPath)) {
      const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
      if (isValidModelId(parsed?.model)) fromSettings.push(parsed.model.trim());
      if (Array.isArray(parsed?.availableModels)) {
        for (const m of parsed.availableModels) {
          const id = typeof m === "string" ? m : m?.id ?? m?.model;
          if (isValidModelId(id)) fromSettings.push(id.trim());
        }
      }
    }
  } catch {
    // Ignore unreadable settings.json
  }

  const fromRoster = readWorkbuddyRosterKeys(dshHome);
  return dedupeModels([...fromSettings, ...MODEL_PRESETS.codebuddy_models, ...fromRoster], { limit: 40 });
}

function discoverDshModels(dshHome) {
  const discovered = [];
  const patchFiles = [
    path.join(dshHome, "profiles", "headless", "cordis.patch.yml"),
    path.join(dshHome, "profiles", "desktop", "cordis.patch.yml"),
  ];
  for (const patchPath of patchFiles) {
    try {
      if (!fs.existsSync(patchPath)) continue;
      const content = fs.readFileSync(patchPath, "utf8");
      const lines = content.split(/\r?\n/);
      for (const line of lines) {
        const match = /^\s*model\s*:\s*['"]?([a-zA-Z0-9._:/@+-]+)['"]?\s*(?:#.*)?$/.exec(line);
        if (match && isValidModelId(match[1])) {
          discovered.push(match[1].trim());
        }
      }
    } catch {
      // Ignore unreadable patch file
    }
  }
  return dedupeModels([...discovered, ...MODEL_PRESETS.dsh_models], { includeEmptyFirst: true, limit: 30 });
}

export function getLiveModelPresets(options = {}) {
  const home = os.homedir();
  const codexHome = options.codexHome || process.env.CODEX_HOME || path.join(home, ".codex");
  const dshHome = options.dshHome || process.env.DSH_HOME || path.join(home, ".dsh");
  const codebuddyHome = options.codebuddyHome || process.env.CODEBUDDY_HOME || path.join(home, ".codebuddy");

  return {
    ...MODEL_PRESETS,
    codex_models: discoverCodexModels(codexHome),
    codebuddy_models: discoverCodeBuddyModels(codebuddyHome, dshHome),
    dsh_models: discoverDshModels(dshHome),
  };
}
