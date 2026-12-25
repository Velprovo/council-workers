// Closed vocabulary shared by MCP input validation and the remote payload.
// The caller must distinguish absent evidence from a confirmed absence of risk.
const fields = {
  kind: ["copy", "format", "hello_world", "constant", "bugfix", "feature", "refactor", "other"],
  domain: ["docs", "ui", "backend", "embedded", "tests", "tooling", "other"],
  scope: ["single_file", "multiple_files", "cross_module", "unknown"],
  contract: ["none", "internal", "public", "unknown"],
  risk: ["none", "permissions", "data_loss", "payments", "firmware", "concurrency", "other_high", "unknown"],
  evidence: ["confirmed", "investigation", "unknown"],
  verification: ["local", "integration", "hardware", "unknown"],
};

export const profileSchema = {
  type: "object",
  description: "Confirmed project facts only. Use unknown for missing evidence. copy and format mean non-executable text edits only. No free text, code, filenames or secrets.",
  properties: Object.fromEntries(Object.entries(fields).map(([name, values]) => [name, { type: "string", enum: values }])),
  required: Object.keys(fields),
  additionalProperties: false,
};

export function validateProfile(input) {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).length !== profileSchema.required.length) throw new Error("Incomplete task_profile");
  const profile = {};
  for (const [field, values] of Object.entries(fields)) {
    if (!Object.hasOwn(input, field) || !values.includes(input[field])) throw new Error("Invalid task_profile." + field);
    profile[field] = input[field];
  }
  return profile;
}

export function assessTask(routing, { tier, task_profile, work_order_tier }) {
  const profile = task_profile === undefined ? null : validateProfile(task_profile);
  if (tier === "L0" && (!routing.l0_enabled || !profile || work_order_tier !== undefined || routing.mode !== "auto")) {
    throw new Error("L0 requires enabled auto fast path, a complete task_profile and no work order override");
  }
  if (routing.mode !== "auto" || !profile) return null;

  const { kind, domain, scope, contract, risk, evidence, verification } = profile;
  const highRisk = !["none", "unknown"].includes(risk);
  const trivial = (["copy", "format"].includes(kind) && ["docs", "ui"].includes(domain)) ||
    (kind === "hello_world" && ["docs", "tooling"].includes(domain));
  const eligible = trivial && scope === "single_file" && contract === "none" &&
    risk === "none" && evidence === "confirmed" && verification === "local";
  const fast = eligible && routing.l0_enabled && (tier === "L0" || tier === "L1") && !work_order_tier;
  let local = "L1";
  if (highRisk || scope === "cross_module" || contract === "public" || verification === "hardware") {
    local = "L3";
  } else if (scope === "multiple_files" || contract === "internal" ||
      verification === "integration" || evidence === "investigation") {
    local = "L2";
  } else if (eligible) {
    local = "L0";
  }
  // An estimate alone must not downgrade a stronger explicit plan. Evidence of a
  // sensitive change, including a one-line change, takes precedence over any override.
  const effective = fast ? "L0" : local === "L3" || tier === "L3" ? "L3"
    : local === "L2" || tier === "L2" ? "L2" : "L1";
  return {
    requested_tier: tier, local_tier: local, effective_tier: effective,
    high_risk: highRisk, fast_path: fast,
    needs_review: Object.values(profile).includes("unknown") || (local !== tier && !fast),
    reason: fast ? "verified_trivial" : highRisk ? "high_risk" : Object.values(profile).includes("unknown") ? "missing_evidence" :
      effective !== tier ? "scope_or_verification" :
      local !== tier ? "check_estimate" : "matched",
  };
}
