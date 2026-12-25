import fs from "node:fs";
import path from "node:path";

const POLICY_FILENAME = ".council.json";
const MAX_POLICY_BYTES = 64 * 1024;
const VALID_MIN_TIERS = ["L1", "L2", "L3"];

function cleanStringArray(value, maxItems, maxLen = 200) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim().slice(0, maxLen);
    if (trimmed && !out.includes(trimmed)) {
      out.push(trimmed);
      if (out.length >= maxItems) break;
    }
  }
  return out;
}

export function loadProjectPolicy(repoDir) {
  if (!repoDir || typeof repoDir !== "string") {
    return { found: false, policy: null };
  }
  const resolved = path.resolve(repoDir);
  const filePath = path.join(resolved, POLICY_FILENAME);
  if (!fs.existsSync(filePath)) {
    return { found: false, path: filePath, policy: null };
  }
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > MAX_POLICY_BYTES) {
      return { found: true, path: filePath, policy: null, warning: ".council.json exceeds 64 KB limit or is not a file." };
    }
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { found: true, path: filePath, policy: null, warning: ".council.json must be a JSON object." };
    }
    const policy = {
      verify_commands: cleanStringArray(raw.verify_commands, 10, 300),
      owned_files: cleanStringArray(raw.owned_files, 50, 200),
      forbidden_files: cleanStringArray(raw.forbidden_files, 50, 200),
      min_tier: VALID_MIN_TIERS.includes(raw.min_tier) ? raw.min_tier : null,
      protected_notes: typeof raw.protected_notes === "string" ? raw.protected_notes.trim().slice(0, 240) : "",
    };
    return { found: true, path: filePath, policy };
  } catch (err) {
    return { found: true, path: filePath, policy: null, warning: `Invalid .council.json: ${err.message}` };
  }
}
