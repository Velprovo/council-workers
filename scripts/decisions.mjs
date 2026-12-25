import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { validateProfile } from "./assessment.mjs";
import { CONFIG_PATH } from "./config.mjs";
import { currentRequestSignal } from "./subprocess.mjs";

const model = "gemini-decision-2";
const endpoint = "https://generativelanguage.googleapis.com/v1beta/decisions";
const historyPath = path.join(path.dirname(CONFIG_PATH), "decision-history.json");
const confidenceFloor = 0.8;
const questions = {
  tier: {
    type: "choice",
    instructions: "Estimate engineering complexity only from observed facts. Do not invent portability or deployment requirements. Unknown facts are not high-risk evidence.",
    criteria: {
      L0: "Confirmed non-executable copy, formatting or isolated hello world with a simple local check and no risk.",
      L1: "Small, bounded, low-risk local implementation.",
      L2: "Ordinary multi-file development, integration or investigation.",
      L3: "Concrete high risk, concurrency, complex systems, public interface change or hardware validation.",
    },
  },
  risk: {
    type: "choice", instructions: "What is the potential impact of the stated change?",
    criteria: { low: "Clearly reversible.", elevated: "Cross-module behavior or integration.",
      high: "Permissions, money, loss of data, firmware or concurrency.", unknown: "Insufficient evidence." },
  },
  execution: {
    type: "choice", instructions: "Which working style fits this task?",
    criteria: { precise: "Apply a specific verified change.", investigate: "Find missing evidence before editing.",
      review: "Review constraints and risks before implementation." },
  },
};

function readChoice(answer, question) {
  if (answer?.type !== "choice" || typeof answer.choice !== "string" ||
      !Object.hasOwn(question.criteria, answer.choice) ||
      !Number.isFinite(answer.confidence) || answer.confidence < 0 || answer.confidence > 1) {
    throw new Error("Invalid choice");
  }
  return answer.choice;
}

export async function compareDecision(profile, assessment, { request = fetch, timeout = 5000 } = {}) {
  const input = validateProfile(profile);
  const key = process.env.GEMINI_API_KEY?.trim();
  if (!key) return { status: "key_missing" };
  const started = Date.now();
  const parent = currentRequestSignal();
  const deadline = AbortSignal.timeout(timeout);
  const signal = parent ? AbortSignal.any([parent, deadline]) : deadline;
  const result = (status, values = {}) => ({ status, duration_ms: Date.now() - started, ...values });
  let received = false;
  try {
    const response = await request(endpoint, {
      method: "POST", redirect: "error", signal,
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({ model, input: JSON.stringify(input), questions }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return result([401, 403].includes(response.status) ? "auth_failed" :
        response.status === 429 ? "rate_limited" : "service_error");
    }
    received = true;
    const { answers, usage } = await response.json();
    const tier = readChoice(answers.tier, questions.tier);
    const risk = readChoice(answers.risk, questions.risk);
    const execution = readChoice(answers.execution, questions.execution);
    const confidence = answers.tier.confidence;
    const tokens = usage?.total_input_tokens;
    return result(confidence < confidenceFloor ? "low_confidence" : "compared", {
      tier, risk, execution, confidence,
      matches_controller: tier === assessment.requested_tier,
      needs_review: confidence < confidenceFloor || tier !== assessment.effective_tier || risk === "high",
      input_tokens: Number.isSafeInteger(tokens) && tokens >= 0 ? tokens : null,
    });
  } catch {
    parent?.throwIfAborted();
    return result(deadline.aborted ? "timeout" : received ? "invalid_response" : "network_error");
  }
}

// Project persisted entries onto the same closed vocabulary before returning or rewriting them.
function summary(row) {
  const tierValid = value => typeof value === "string" && Object.hasOwn(questions.tier.criteria, value);
  if (!row || !tierValid(row.requested_tier) || !tierValid(row.effective_tier) ||
      typeof row.checked_at !== "string" || !Number.isFinite(Date.parse(row.checked_at))) return null;
  const entry = {
    checked_at: new Date(row.checked_at).toISOString(), status: row.status,
    requested_tier: row.requested_tier, effective_tier: row.effective_tier,
    local_tier: tierValid(row.local_tier) ? row.local_tier : row.effective_tier,
  };
  if (Number.isSafeInteger(row.duration_ms)) entry.duration_ms = row.duration_ms;
  if (["key_missing", "auth_failed", "rate_limited", "service_error", "timeout",
       "invalid_response", "network_error"].includes(row.status)) return entry;
  if (!["compared", "low_confidence"].includes(row.status) || !tierValid(row.tier) ||
      typeof row.risk !== "string" || !Object.hasOwn(questions.risk.criteria, row.risk) ||
      typeof row.execution !== "string" || !Object.hasOwn(questions.execution.criteria, row.execution) ||
      !Number.isFinite(row.confidence) || row.confidence < 0 || row.confidence > 1) return null;
  return {
    ...entry, tier: row.tier, risk: row.risk, execution: row.execution, confidence: row.confidence,
    matches_controller: row.tier === entry.requested_tier, needs_review: row.needs_review === true,
    input_tokens: Number.isSafeInteger(row.input_tokens) ? row.input_tokens : null,
  };
}
function readHistory() {
  try {
    if (fs.statSync(historyPath).size > 65536) return [];
    const rows = JSON.parse(fs.readFileSync(historyPath, "utf8"));
    return Array.isArray(rows) ? rows.slice(-50).map(summary).filter(Boolean) : [];
  } catch {
    return [];
  }
}

export function decisionStatus() {
  const rows = readHistory();
  const compared = rows.filter(row => typeof row.matches_controller === "boolean");
  return {
    model, key_configured: Boolean(process.env.GEMINI_API_KEY?.trim()), confidence_floor: confidenceFloor,
    samples: compared.length, matches: compared.filter(row => row.matches_controller).length,
    latest: rows.at(-1) ?? null,
  };
}

export function rememberDecision(assessment, decision) {
  const rows = readHistory();
  const entry = summary({
    checked_at: new Date().toISOString(), requested_tier: assessment.requested_tier,
    local_tier: assessment.local_tier, effective_tier: assessment.effective_tier, ...decision,
  });
  if (!entry) return false;
  rows.push(entry);
  const file = historyPath + "." + randomUUID() + ".tmp";
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(rows.slice(-50)), { mode: 0o600, flag: "wx" });
    fs.renameSync(file, historyPath);
    return true;
  } catch {
    try { fs.rmSync(file, { force: true }); } catch { /* A history write must never fail dispatch. */ }
    return false;
  }
}
