import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getLiveModelPresets } from "../scripts/model-presets.mjs";
import { normalizeSelection, selectionDefaults } from "../scripts/ranking.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("getLiveModelPresets discovers visible Codex models and config.toml default", () => {
  const codexHome = makeTempDir("council-codex-");
  const dshHome = makeTempDir("council-dsh-empty-");
  const cbHome = makeTempDir("council-cb-empty-");
  try {
    fs.writeFileSync(
      path.join(codexHome, "config.toml"),
      'model = "gpt-6.2-sol"\nmodel_reasoning_effort = "high"\n',
      "utf8",
    );
    fs.writeFileSync(
      path.join(codexHome, "models_cache.json"),
      JSON.stringify({
        models: [
          { slug: "gpt-6.2-astra", visibility: "list", priority: 2 },
          { slug: "gpt-hidden", visibility: "hide", priority: 0 },
          { slug: "gpt-6.3-astra", visibility: "list", priority: 1 },
        ],
      }),
      "utf8",
    );

    const presets = getLiveModelPresets({ codexHome, dshHome, codebuddyHome: cbHome });
    assert.equal(presets.codex_models[0], "");
    assert.equal(presets.codex_models[1], "gpt-6.3-astra");
    assert.equal(presets.codex_models[2], "gpt-6.2-astra");
    assert.ok(presets.codex_models.includes("gpt-6.2-sol"));
    assert.equal(presets.codex_models.includes("gpt-hidden"), false);
  } finally {
    fs.rmSync(codexHome, { recursive: true, force: true });
    fs.rmSync(dshHome, { recursive: true, force: true });
    fs.rmSync(cbHome, { recursive: true, force: true });
  }
});

test("getLiveModelPresets discovers CodeBuddy and DSH models, strips placeholder aliases, and falls back gracefully", () => {
  const codexHome = makeTempDir("council-codex-missing-");
  const dshHome = makeTempDir("council-dsh-");
  const cbHome = makeTempDir("council-cb-");
  try {
    fs.writeFileSync(
      path.join(cbHome, "settings.json"),
      JSON.stringify({ model: "custom-cb-model", availableModels: ["cb-extra-1"] }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(dshHome, ".workbuddy-roster-seen.cn.json"),
      JSON.stringify({
        seen: {
          "fast-model": 999,
          "space-bunny": 998,
          "roster-fresh-model": 500,
        },
      }),
      "utf8",
    );
    fs.mkdirSync(path.join(dshHome, "profiles", "desktop"), { recursive: true });
    fs.writeFileSync(
      path.join(dshHome, "profiles", "desktop", "cordis.patch.yml"),
      "- id: agent-default-model\n  config:\n    model: 'dsh-live-model'\n",
      "utf8",
    );

    const presets = getLiveModelPresets({ codexHome, dshHome, codebuddyHome: cbHome });
    // Codex falls back to modern static defaults when no cache exists
    assert.ok(presets.codex_models.includes("gpt-6.3-astra"));

    // CodeBuddy merges settings + curated defaults + roster without placeholder aliases
    assert.equal(presets.codebuddy_models[0], "custom-cb-model");
    assert.ok(presets.codebuddy_models.includes("cb-extra-1"));
    assert.ok(presets.codebuddy_models.includes("roster-fresh-model"));
    assert.equal(presets.codebuddy_models.includes("fast-model"), false);
    assert.equal(presets.codebuddy_models.includes("space-bunny"), false);

    // DSH discovers patch model and keeps empty string first
    assert.equal(presets.dsh_models[0], "");
    assert.ok(presets.dsh_models.includes("dsh-live-model"));
  } finally {
    fs.rmSync(codexHome, { recursive: true, force: true });
    fs.rmSync(dshHome, { recursive: true, force: true });
    fs.rmSync(cbHome, { recursive: true, force: true });
  }
});

test("normalizeSelection accepts Codex xhigh/max/ultra and still rejects non-empty effort on other CLIs", () => {
  for (const effort of ["", "low", "medium", "high", "xhigh", "max", "ultra"]) {
    const res = normalizeSelection({
      ...selectionDefaults,
      models: [{ worker: "codex", model: "gpt-6.3-astra", effort }],
    });
    assert.equal(res.models[0].effort, effort);
  }
  assert.throws(() =>
    normalizeSelection({
      ...selectionDefaults,
      models: [{ worker: "codebuddy", model: "deepseek-v4.1-flash", effort: "xhigh" }],
    }),
  );
});
