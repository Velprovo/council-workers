import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";

import { createRanking } from "./ranking.js";
import { createDecisionPanel } from "./decisions.js";
import { createConnections } from "./connections.js";
import { createRunsPanel } from "./runs.js";

const app = new App({ name: "Council Workers Config", version: "2.6.0" }, {});

const state = {
  config: null,
  presets: null,
  configPath: "",
  health: null,
  savedConfig: null,
  revision: 0,
  saving: null,
  saveQueued: false,
  resetting: false,
  saveTimer: null,
  expandedMembers: new Set(),
};

const $ = (id) => document.getElementById(id);

function setStatus(text, tone = "") {
  const el = $("save-status");
  if (!el) return;
  el.textContent = text;
  el.className = `status-tag${tone ? ` is-${tone}` : ""}`;
}

function showError(message) {
  const banner = $("error-banner");
  if (!banner) return;
  if (!message) {
    banner.hidden = true;
    banner.textContent = "";
    return;
  }
  banner.hidden = false;
  banner.textContent = message;
}

function formatClock(iso) {
  try {
    const d = iso ? new Date(iso) : new Date();
    return d.toLocaleTimeString("zh-CN", { hour12: false });
  } catch {
    return "";
  }
}

function applyTheme(ctx) {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.dataset.theme = ctx.theme;
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
}

function getProviderList() {
  return (
    state.presets?.panel_providers ?? [
      { value: "antigravity", label: "Gemini (Antigravity)" },
      { value: "codex", label: "ChatGPT / Codex CLI" },
      { value: "codebuddy", label: "CodeBuddy" },
      { value: "dsh", label: "DeepSeek DSH" },
    ]
  );
}

function getTierList() {
  return (
    state.presets?.antigravity_tiers ?? [
      { value: "inherit", label: "跟随主对话模型 (inherit)" },
      { value: "pro", label: "高阶推理档 (pro)" },
      { value: "flash", label: "均衡快速档 (flash)" },
      { value: "flash_lite", label: "极速轻量档 (flash_lite)" },
    ]
  );
}

function getExternalPresets(provider) {
  if (provider === "codebuddy") return state.presets?.codebuddy_models ?? ["deepseek-v4.1-flash", "deepseek-v4-pro", "glm-5.4", "glm-5.3", "kimi-k3.2-flash", "qwen4-max"];
  if (provider === "codex") return state.presets?.codex_models ?? ["", "gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6.1-sol"];
  if (provider === "dsh") return state.presets?.dsh_models ?? ["", "deepseek-v4.1-flash", "deepseek-v4-pro", "deepseek-flash", "deepseek-reasoner", "deepseek-chat"];
  return [];
}

function getDatalistId(provider) {
  if (provider === "codebuddy") return "cb-model-list";
  if (provider === "codex") return "cx-model-list";
  if (provider === "dsh") return "dsh-model-list";
  return "";
}

const healthLabels = {
  available: "可启动",
  missing: "未安装",
  startup_failed: "启动失败",
  timeout: "检测超时",
  auth_missing: "待认证",
};

const connections = createConnections({
  document, app, state, healthLabels, formatClock, extractStructured,
  onStoredAuth(checked) {
    $("dsh-stored-auth").checked = checked;
    syncWorkerField("dsh-stored-auth");
  },
});

function getCliWarning(provider) {
  if (!state.health || provider === "antigravity") return "";
  const info = connections.healthFor(provider);
  if (!info || info.ok) return "";
  return info.note || `${provider} · ${healthLabels[info.status] || "不可用"}`;
}

function populateWorkerPresets(listId, rowId, inputId, models, emptyLabel) {
  const dl = $(listId);
  const row = $(rowId);
  const input = $(inputId);
  if (!dl || !row || !input) return;

  dl.innerHTML = "";
  row.innerHTML = "";

  // Put ALL discovered models in the datalist dropdown
  for (const m of models) {
    if (m) {
      const opt = document.createElement("option");
      opt.value = m;
      dl.appendChild(opt);
    }
  }

  // Keep quick-select chips compact (first 6 items)
  for (const m of models.slice(0, 6)) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "preset-btn";
    btn.dataset.value = m;
    btn.textContent = m || emptyLabel || "CLI 默认";
    btn.addEventListener("click", () => {
      input.value = m;
      syncWorkerField(inputId);
    });
    row.appendChild(btn);
  }
}

function highlightActiveWorkerPresets() {
  const pairs = [
    ["cb-presets", "cb-model"],
    ["cx-presets", "cx-model"],
    ["dsh-presets", "dsh-model"],
  ];
  for (const [rowId, inputId] of pairs) {
    const row = $(rowId);
    const input = $(inputId);
    if (!row || !input) continue;
    const current = input.value.trim();
    for (const btn of row.querySelectorAll(".preset-btn")) {
      btn.classList.toggle("is-active", btn.dataset.value === current);
    }
  }
}

function renderWorkersSection() {
  const cfg = state.config;
  if (!cfg) return;

  if (state.presets && $("cb-presets").childElementCount === 0) {
    populateWorkerPresets("cb-model-list", "cb-presets", "cb-model", state.presets.codebuddy_models ?? [], "默认");
    populateWorkerPresets("cx-model-list", "cx-presets", "cx-model", state.presets.codex_models ?? [], "CLI 默认");
    populateWorkerPresets("dsh-model-list", "dsh-presets", "dsh-model", state.presets.dsh_models ?? [], "CLI 默认");
  }

  const defWorker = cfg.worker.default_worker;
  for (const btn of $("default-worker-group").querySelectorAll(".seg-btn")) {
    btn.setAttribute("aria-checked", String(btn.dataset.worker === defWorker));
  }
  for (const card of document.querySelectorAll("[data-worker-card]")) {
    const id = card.dataset.workerCard;
    const isDef = id === defWorker;
    const enabled = Boolean(cfg.worker[id]?.enabled);
    card.classList.toggle("is-default", isDef);
    card.classList.toggle("is-disabled", !enabled);
    const flag = card.querySelector(`[data-default-flag="${id}"]`);
    if (flag) flag.hidden = !isDef;
  }

  for (const [id, [section, key]] of Object.entries(workerFields)) {
    const el = $(id);
    const value = (section === "tribunal" ? cfg.tribunal : cfg.worker[section])[key];
    if (key === "enabled") el.disabled = section === defWorker && value;
    if (typeof value === "boolean") el.checked = value;
    else if (document.activeElement !== el) el.value = String(value);
  }
  $("config-path").textContent = state.configPath || "-";
  highlightActiveWorkerPresets();
  connections.render();
  updateMemberWarnings();
  updateOverview();
}

function renderMemberList(stage) {
  const container = $(stage === "advisory" ? "advisory-list" : "tribunal-list");
  if (!container || !state.config) return;
  const members = state.config[stage].members;
  const providers = getProviderList();
  const tiers = getTierList();

  container.innerHTML = "";

  members.forEach((member, idx) => {
    const expandKey = `${stage}:${member.id}`;
    const isExpanded = state.expandedMembers.has(expandKey);

    const card = document.createElement("article");
    card.className = `member-card${member.enabled ? "" : " is-disabled"}${member.provider !== "antigravity" ? " is-external" : ""}`;

    const row = document.createElement("div");
    row.className = "member-row";

    // Enable checkbox
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = Boolean(member.enabled);
    cb.title = "启用该角色";
    cb.addEventListener("change", () => {
      member.enabled = cb.checked;
      card.classList.toggle("is-disabled", !member.enabled);
      updateMemberWarning(warnEl, member);
      updateOverview();
      scheduleSave();
    });
    row.appendChild(cb);

    // Role name input
    const nameInput = document.createElement("input");
    nameInput.type = "text";
    nameInput.maxLength = 64;
    nameInput.className = "member-name-input";
    nameInput.value = member.name;
    nameInput.placeholder = stage === "advisory" ? "参谋名称" : "评审官名称";
    nameInput.addEventListener("input", () => {
      member.name = nameInput.value.trim();
      scheduleSave();
    });
    nameInput.addEventListener("blur", () => { nameInput.value = member.name; });
    row.appendChild(nameInput);

    // Provider select
    const provWrap = document.createElement("div");
    provWrap.className = "member-provider-col";
    const provSelect = document.createElement("select");
    provSelect.title = "执行引擎";
    for (const p of providers) {
      const opt = document.createElement("option");
      opt.value = p.value;
      opt.textContent = p.label;
      provSelect.appendChild(opt);
    }
    provSelect.value = member.provider;
    provSelect.addEventListener("change", () => {
      member.provider = provSelect.value;
      if (member.provider === "antigravity") {
        member.model = "inherit";
      } else {
        member.model = "";
      }
      renderMemberList(stage);
      scheduleSave();
    });
    provWrap.appendChild(provSelect);
    row.appendChild(provWrap);

    // Model control (select for antigravity, text+datalist for external CLI)
    const modelWrap = document.createElement("div");
    modelWrap.className = "member-model-col";
    if (member.provider === "antigravity") {
      const tierSelect = document.createElement("select");
      tierSelect.title = "Gemini 模型档位";
      for (const t of tiers) {
        const opt = document.createElement("option");
        opt.value = t.value;
        opt.textContent = t.label;
        tierSelect.appendChild(opt);
      }
      tierSelect.value = member.model || "inherit";
      tierSelect.addEventListener("change", () => {
        member.model = tierSelect.value;
        scheduleSave();
      });
      modelWrap.appendChild(tierSelect);
    } else {
      const modelInput = document.createElement("input");
      modelInput.type = "text";
      const dlId = getDatalistId(member.provider);
      if (dlId) modelInput.setAttribute("list", dlId);
      modelInput.value = member.model || "";
      modelInput.maxLength = 128;
      modelInput.placeholder = "留空沿用该力工模型";
      modelInput.autocomplete = "off";
      modelInput.addEventListener("input", () => {
        member.model = modelInput.value.trim();
        scheduleSave();
      });
      modelWrap.appendChild(modelInput);
    }
    row.appendChild(modelWrap);

    // Actions: Details toggle + Delete
    const actions = document.createElement("div");
    actions.className = "member-actions";

    const detailBtn = document.createElement("button");
    detailBtn.type = "button";
    detailBtn.className = "btn btn-ghost";
    detailBtn.textContent = isExpanded ? "收起" : "职责";
    detailBtn.addEventListener("click", () => {
      if (state.expandedMembers.has(expandKey)) {
        state.expandedMembers.delete(expandKey);
      } else {
        state.expandedMembers.add(expandKey);
      }
      renderMemberList(stage);
    });
    actions.appendChild(detailBtn);

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "btn btn-ghost is-danger";
    delBtn.textContent = "删除";
    delBtn.disabled = members.length <= 1;
    delBtn.addEventListener("click", () => {
      if (members.length <= 1) return;
      members.splice(idx, 1);
      state.expandedMembers.delete(expandKey);
      renderMemberList(stage);
      scheduleSave();
    });
    actions.appendChild(delBtn);

    row.appendChild(actions);
    card.appendChild(row);

    // Warning if external CLI is not installed
    const warnEl = document.createElement("div");
    warnEl.className = "member-warn";
    updateMemberWarning(warnEl, member);
    card.appendChild(warnEl);

    // Expanded details: Focus prompt + external model quick presets
    if (isExpanded) {
      const detail = document.createElement("div");
      detail.className = "member-detail";

      if (member.provider !== "antigravity") {
        const presets = getExternalPresets(member.provider);
        if (presets.length > 0) {
          const presetRow = document.createElement("div");
          presetRow.className = "preset-row";
          for (const m of presets.slice(0, 6)) {
            const pBtn = document.createElement("button");
            pBtn.type = "button";
            pBtn.className = `preset-btn${(member.model || "") === m ? " is-active" : ""}`;
            pBtn.textContent = m || "沿用该力工模型";
            pBtn.addEventListener("click", () => {
              member.model = m;
              renderMemberList(stage);
              scheduleSave();
            });
            presetRow.appendChild(pBtn);
          }
          detail.appendChild(presetRow);
        }
      }

      const focusLabel = document.createElement("label");
      focusLabel.className = "field";
      const lbl = document.createElement("span");
      lbl.className = "field-label";
      lbl.textContent = stage === "advisory" ? "参谋职责与规划重点" : "评审标准与关注点";
      const ta = document.createElement("textarea");
      ta.maxLength = 600;
      ta.value = member.focus || "";
      ta.placeholder = "描述该角色重点关注的维度...";
      ta.addEventListener("input", () => {
        member.focus = ta.value.trim();
        scheduleSave();
      });
      ta.addEventListener("blur", () => { ta.value = member.focus; });
      focusLabel.appendChild(lbl);
      focusLabel.appendChild(ta);
      detail.appendChild(focusLabel);

      card.appendChild(detail);
    }

    container.appendChild(card);
  });
  updateOverview();
}

const TIER_META = [
  { key: "L1", title: "L1 简单", sub: "单文件修改、小脚本、文案/小功能" },
  { key: "L2", title: "L2 中等", sub: "常规多文件功能、标准前后端联调" },
  { key: "L3", title: "L3 困难", sub: "并发/状态机、复杂重构、疑难排障" },
];

const ranking = createRanking({ get: $, state, app, extractStructured, scheduleSave, document });
const decisions = createDecisionPanel({ get: $, state, app, extractStructured, scheduleSave, formatClock });
const runs = createRunsPanel({ get: $, app, extractStructured, formatClock, document });

const TAB_BUTTONS = [
  ["routing", "tab-routing"],
  ["roles", "tab-roles"],
  ["workers", "tab-workers"],
  ["runs", "tab-runs"],
  ["auth", "tab-auth"],
  ["all", "tab-all"],
];

const WORKER_LABELS = {
  codebuddy: "CodeBuddy",
  codex: "Codex CLI",
  dsh: "DeepSeek DSH",
};

function setActiveTab(tab) {
  const root = $("app");
  if (root) {
    root.dataset.activeTab = tab;
    root.setAttribute("data-active-tab", tab);
  }
  for (const [key, id] of TAB_BUTTONS) {
    const btn = $(id);
    if (btn) btn.setAttribute("aria-selected", String(key === tab));
  }
  if (tab === "runs" || tab === "all") {
    runs.refresh();
  }
}

function updateOverview() {
  const cfg = state.config;
  if (cfg) {
    const defId = cfg.worker.default_worker;
    const enabledCount = ["codebuddy", "codex", "dsh"].filter((id) => cfg.worker[id]?.enabled).length;
    const defModel = cfg.worker[defId]?.model;
    const workerLabel = `${WORKER_LABELS[defId] || defId}${defModel ? ` · ${defModel}` : ""}`;
    $("ov-worker").textContent = enabledCount > 1 ? `${workerLabel}（共 ${enabledCount} 个启用）` : workerLabel;

    const advOn = cfg.advisory.members.filter((m) => m.enabled).length;
    const triOn = cfg.tribunal.members.filter((m) => m.enabled).length;
    $("ov-roles").textContent = `参谋 ${advOn} 人 · 会审 ${triOn} 人`;

    $("model-board-manual-hint").hidden = cfg.routing?.mode === "auto";
  }

  if (state.health) {
    const ready = ["codebuddy", "codex", "dsh"].filter((id) => connections.healthFor(id)?.ok);
    const readyNames = ready.map((id) => (id === "codex" ? "Codex" : id === "codebuddy" ? "CodeBuddy" : "DSH"));
    $("ov-health").textContent = readyNames.length ? `${readyNames.join(" / ")} 就绪` : "待配置或检测";
  }
}

function renderRoutingSection() {
  decisions.render();
  ranking.render();
  const cfg = state.config;
  if (!cfg || !cfg.routing) return;
  const routing = cfg.routing;
  const isAuto = routing.mode === "auto";
  updateOverview();

  for (const btn of $("routing-mode-group").querySelectorAll(".seg-btn")) {
    btn.setAttribute("aria-checked", String(btn.dataset.routingMode === routing.mode));
  }
  $("routing-per-wo-wrap").hidden = !isAuto;
  $("routing-per-wo").checked = Boolean(routing.allow_per_work_order_override);

  const container = $("routing-auto-body");
  container.hidden = !isAuto;
  if (!isAuto) return;

  container.innerHTML = "";
  const tiers = getTierList();

  for (const meta of TIER_META) {
    const t = routing.tiers[meta.key];
    if (!t) continue;

    const card = document.createElement("article");
    card.className = `tier-card tier-${meta.key.toLowerCase()}`;

    const head = document.createElement("div");
    head.className = "tier-head";
    const h3 = document.createElement("h3");
    h3.className = "tier-title";
    h3.textContent = meta.title;
    const sub = document.createElement("span");
    sub.className = "tier-sub";
    sub.textContent = meta.sub;
    head.appendChild(h3);
    head.appendChild(sub);
    card.appendChild(head);

    const grid = document.createElement("div");
    grid.className = "form-grid";

    // Row 1: Advisory mode + tier
    const r1 = document.createElement("div");
    r1.className = "form-row-2";
    r1.appendChild(
      buildSelectField(
        "参谋模式",
        [
          { value: "skip", label: "跳过" },
          { value: "light", label: "精简 1 人" },
          { value: "full", label: "全员参与" },
        ],
        t.advisory_mode,
        (val) => {
          t.advisory_mode = val;
          scheduleSave();
        },
      ),
    );
    r1.appendChild(
      buildSelectField("参谋档位", tiers, t.advisory_tier, (val) => {
        t.advisory_tier = val;
        scheduleSave();
      }),
    );
    grid.appendChild(r1);

    // Row 2: Worker + Codex reasoning
    const r2 = document.createElement("div");
    r2.className = "form-row-2";
    const modelInputWrap = document.createElement("label");
    modelInputWrap.className = "field";
    const modelLbl = document.createElement("span");
    modelLbl.className = "field-label";
    modelLbl.textContent = "力工模型覆盖（留空走默认）";
    const modelInput = document.createElement("input");
    modelInput.type = "text";
    modelInput.value = t.worker_model || "";
    modelInput.maxLength = 128;
    modelInput.placeholder = "留空沿用该力工默认模型";
    modelInput.autocomplete = "off";
    const applyDl = (w) => {
      const target = w === "default" ? cfg.worker.default_worker : w;
      const dlId = getDatalistId(target);
      if (dlId) modelInput.setAttribute("list", dlId);
      else modelInput.removeAttribute("list");
    };
    applyDl(t.worker);
    modelInput.addEventListener("input", () => {
      t.worker_model = modelInput.value.trim();
      scheduleSave();
    });
    modelInputWrap.appendChild(modelLbl);
    modelInputWrap.appendChild(modelInput);

    r2.appendChild(
      buildSelectField(
        "指定力工",
        [
          { value: "default", label: "跟随默认力工" },
          { value: "codebuddy", label: "CodeBuddy" },
          { value: "codex", label: "Codex CLI" },
          { value: "dsh", label: "DSH" },
        ],
        t.worker,
        (val) => {
          t.worker = val;
          applyDl(val);
          scheduleSave();
        },
      ),
    );
    r2.appendChild(
      buildSelectField(
        "推理强度 (Codex)",
        [
          { value: "", label: "CLI 默认" },
          { value: "low", label: "low" },
          { value: "medium", label: "medium" },
          { value: "high", label: "high" },
          { value: "xhigh", label: "xhigh" },
          { value: "max", label: "max" },
          { value: "ultra", label: "ultra" },
        ],
        t.codex_reasoning ?? "",
        (val) => {
          t.codex_reasoning = val;
          scheduleSave();
        },
      ),
    );
    grid.appendChild(r2);
    grid.appendChild(modelInputWrap);

    // Row 3: Tribunal mode + tier
    const r3 = document.createElement("div");
    r3.className = "form-row-2";
    r3.appendChild(
      buildSelectField(
        "会审模式",
        [
          { value: "light", label: "精简 1 人" },
          { value: "full", label: "全员会审" },
        ],
        t.tribunal_mode,
        (val) => {
          t.tribunal_mode = val;
          scheduleSave();
        },
      ),
    );
    r3.appendChild(
      buildSelectField("会审档位", tiers, t.tribunal_tier, (val) => {
        t.tribunal_tier = val;
        scheduleSave();
      }),
    );
    grid.appendChild(r3);

    // Row 4: Max rework rounds
    const reworkField = document.createElement("label");
    reworkField.className = "inline-field";
    const reworkLbl = document.createElement("span");
    reworkLbl.className = "field-label";
    reworkLbl.textContent = "最大返工轮次";
    const reworkInput = document.createElement("input");
    reworkInput.type = "number";
    reworkInput.min = "0";
    reworkInput.max = "5";
    reworkInput.step = "1";
    reworkInput.className = "input-compact";
    reworkInput.value = String(t.max_rework_rounds);
    reworkInput.addEventListener("input", () => {
      t.max_rework_rounds = Number(reworkInput.value);
      scheduleSave();
    });
    reworkField.appendChild(reworkLbl);
    reworkField.appendChild(reworkInput);
    grid.appendChild(reworkField);

    card.appendChild(grid);
    container.appendChild(card);
  }
}

function buildSelectField(labelText, options, currentVal, onChange) {
  const wrap = document.createElement("label");
  wrap.className = "field";
  const lbl = document.createElement("span");
  lbl.className = "field-label";
  lbl.textContent = labelText;
  const sel = document.createElement("select");
  for (const opt of options) {
    const o = document.createElement("option");
    o.value = opt.value;
    o.textContent = opt.label;
    sel.appendChild(o);
  }
  sel.value = currentVal;
  sel.addEventListener("change", () => onChange(sel.value));
  wrap.appendChild(lbl);
  wrap.appendChild(sel);
  return wrap;
}

function renderAll() {
  renderRoutingSection();
  renderWorkersSection();
  renderMemberList("advisory");
  renderMemberList("tribunal");
  updateOverview();
}

const workerFields = {
  "cb-enabled": ["codebuddy", "enabled"],
  "cb-model": ["codebuddy", "model"],
  "cb-perm": ["codebuddy", "permission_mode"],
  "cb-timeout": ["codebuddy", "timeout_seconds"],
  "cx-enabled": ["codex", "enabled"],
  "cx-model": ["codex", "model"],
  "cx-sandbox": ["codex", "sandbox"],
  "cx-reasoning": ["codex", "reasoning_effort"],
  "cx-timeout": ["codex", "timeout_seconds"],
  "dsh-enabled": ["dsh", "enabled"],
  "dsh-model": ["dsh", "model"],
  "dsh-perm": ["dsh", "permission_mode"],
  "dsh-timeout": ["dsh", "timeout_seconds"],
  "dsh-stored-auth": ["dsh", "use_stored_auth"],
  "tri-rework": ["tribunal", "max_rework_rounds"],
};

function syncWorkerField(id) {
  if (!state.config) return;
  const [section, key] = workerFields[id];
  const target = section === "tribunal" ? state.config.tribunal : state.config.worker[section];
  const el = $(id);
  if (typeof target[key] === "boolean") target[key] = el.checked;
  else if (key === "timeout_seconds") target[key] = Number(el.value) || 600;
  else if (key === "max_rework_rounds") target[key] = Number(el.value);
  else target[key] = el.value.trim();
  renderWorkersSection();
  scheduleSave();
}

function addMember(stage) {
  if (!state.config) return;
  const list = state.config[stage].members;
  if (list.length >= 8) {
    showError("每个阶段最多配置 8 个角色。");
    return;
  }
  const stamp = Date.now().toString(36).slice(-4);
  const newMember =
    stage === "advisory"
      ? {
          id: `advisor_${stamp}`,
          name: "ChatGPT 独立参谋",
          enabled: true,
          provider: "codex",
          model: "",
          focus: "从不同模型视角审视技术方案、指出盲区并提出替代设计建议。",
        }
      : {
          id: `judge_${stamp}`,
          name: "四审：ChatGPT 独立挑刺官",
          enabled: true,
          provider: "codex",
          model: "",
          focus: "独立审查代码改动与 Diff，重点发现隐蔽逻辑 Bug、边界遗漏和可维护性问题。",
        };
  list.push(newMember);
  state.expandedMembers.add(`${stage}:${newMember.id}`);
  renderMemberList(stage);
  scheduleSave();
}

function updateMemberWarning(el, member) {
  el.textContent = member?.enabled ? getCliWarning(member.provider) : "";
  el.hidden = !el.textContent;
}

function renderHealth(report) {
  ranking.preview();
  $("health-time").textContent = `最近检测 ${formatClock(report.checkedAt)}`;
  const git = report.git;
  $("git-status").textContent = git?.ok ? git.version || "Git 可用" : "Git · " + (healthLabels[git?.status] || "不可用");
  $("git-status").className = "badge " + (git?.ok ? "badge-muted" : "badge-warn");
  connections.render();
  updateMemberWarnings();
  updateOverview();
}

function updateMemberWarnings() {
  // A slow health check must not replace an input while the user is typing.
  if (state.config) {
    for (const stage of ["advisory", "tribunal"]) {
      $(stage + "-list").querySelectorAll(".member-warn").forEach((el, index) => {
        updateMemberWarning(el, state.config[stage].members[index]);
      });
    }
  }
}

function extractStructured(result) {
  if (!result) return null;
  if (result.structuredContent) return result.structuredContent;
  const text = result.content?.find((c) => c.type === "text")?.text;
  if (text) {
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }
  return null;
}

function hydrateFromPayload(payload) {
  // A delayed initial tool result must never overwrite an edited draft.
  if (!payload?.config || (state.config && state.revision) || state.resetting) return;
  state.config = structuredClone(payload.config);
  state.savedConfig = structuredClone(payload.config);
  if (payload.presets) state.presets = payload.presets;
  if (payload.configPath) state.configPath = payload.configPath;
  decisions.render(payload.decision);
  renderAll();
  $("btn-save").disabled = false;
  $("btn-reload").hidden = true;
  setStatus("已加载", "ok");
  showError("");
}

// Arrays are complete ordered rosters, just as in save_council_config.
function configChanges(previous, current) {
  const patch = {};
  for (const [key, value] of Object.entries(current)) {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const nested = configChanges(previous?.[key], value);
      if (Object.keys(nested).length) patch[key] = nested;
    } else if (JSON.stringify(previous?.[key]) !== JSON.stringify(value)) {
      patch[key] = value;
    }
  }
  return patch;
}

function reconcileSavedConfig(saved) {
  const changed = configChanges(state.config, saved);
  // Keep the objects captured by live listeners unless the server changed that section.
  const oldDefault = state.config.worker.default_worker;
  state.savedConfig = structuredClone(saved);
  if (changed.worker) state.config.worker = saved.worker;
  if (changed.routing) state.config.routing = saved.routing;
  if (changed.routing || oldDefault !== saved.worker.default_worker) renderRoutingSection();
  else decisions.render();
  for (const stage of ["advisory", "tribunal"]) {
    if (changed[stage]?.members) {
      state.config[stage].members = saved[stage].members;
      renderMemberList(stage);
    }
  }
  state.config.tribunal.max_rework_rounds = saved.tribunal.max_rework_rounds;
  renderWorkersSection();
}

async function persistDraft() {
  const revision = state.revision;
  const snapshot = structuredClone(state.config);
  const patch = configChanges(state.savedConfig, snapshot);
  setStatus("保存中...", "warn");
  showError("");

  try {
    const res = await app.callServerTool({
      name: "save_council_config",
      arguments: { config: patch },
    });
    const data = extractStructured(res);
    if (res.isError || !data?.ok || !data.config) {
      throw new Error(data?.error || "保存失败");
    }
    if (revision !== state.revision || state.resetting) {
      // The next patch must be relative to what was sent, even if the user undid it.
      state.savedConfig = snapshot;
      return;
    }
    if (data.configPath) state.configPath = data.configPath;
    reconcileSavedConfig(data.config);
    setStatus(`已保存 ${formatClock(data.savedAt)}`, "ok");
  } catch (err) {
    if (revision !== state.revision || state.resetting) return;
    showError(`保存配置失败：${err.message || err}`);
    setStatus("保存失败", "err");
  }
}

function saveNow() {
  if (!state.config || state.resetting) return;
  clearTimeout(state.saveTimer);
  state.saveTimer = null;
  if (state.saving) {
    state.saveQueued = true;
    return state.saving;
  }
  state.saving = persistDraft().finally(() => {
    state.saving = null;
    if (state.saveQueued) {
      state.saveQueued = false;
      saveNow();
    }
  });
  return state.saving;
}

function scheduleSave() {
  ranking.preview();
  if (!state.config || state.resetting) return;
  state.revision++;
  setStatus("待保存...", "warn");
  clearTimeout(state.saveTimer);
  state.saveTimer = setTimeout(() => {
    saveNow();
  }, 400);
}

async function refreshHealth() {
  const btn = $("btn-health");
  btn.disabled = true;
  btn.textContent = "检测中...";
  try {
    const res = await app.callServerTool({
      name: "check_workers_health",
      arguments: {},
    });
    const data = extractStructured(res);
    if (res.isError) throw new Error(data?.error || "无法读取环境状态");
    if (data) {
      state.health = data;
      renderHealth(data);
    }
  } catch (err) {
    showError(`环境检测失败：${err.message || err}`);
  } finally {
    btn.disabled = false;
    btn.textContent = "检测环境";
  }
}

async function resetDefaults() {
  if (state.resetting) return;
  state.resetting = true;
  state.revision++;
  clearTimeout(state.saveTimer);
  state.saveTimer = null;
  state.saveQueued = false;
  const btn = $("btn-reset");
  btn.disabled = true;
  $("btn-save").disabled = true;
  $("app").inert = true;
  setStatus("恢复中...", "warn");
  showError("");
  try {
    await state.saving;
    const res = await app.callServerTool({
      name: "reset_council_config",
      arguments: {},
    });
    const data = extractStructured(res);
    if (res.isError || !data?.ok || !data.config) {
      throw new Error(data?.error || "恢复默认失败");
    }
    const recovering = !state.config;
    if (data.configPath) state.configPath = data.configPath;
    if (data.presets) state.presets = data.presets;
    state.config = data.config;
    state.savedConfig = structuredClone(data.config);
    state.expandedMembers.clear();
    ranking.close();
    decisions.render(data.decision);
    renderAll();
    $("btn-reload").hidden = true;
    if (data.backupPath) {
      $("backup-info").textContent = `原配置已备份到 ${data.backupPath}`;
      $("backup-info").hidden = false;
    }
    if (recovering) refreshHealth();
    setStatus(`已恢复默认 ${formatClock(data.savedAt)}`, "ok");
  } catch (err) {
    showError(`恢复默认失败：${err.message || err}`);
    setStatus("操作失败", "err");
  } finally {
    state.resetting = false;
    connections.render();
    $("app").inert = false;
    $("btn-save").disabled = !state.config;
    btn.disabled = false;
  }
}

function bindEvents() {
  for (const btn of $("routing-mode-group").querySelectorAll(".seg-btn")) {
    btn.addEventListener("click", () => {
      if (!state.config?.routing) return;
      state.config.routing.mode = btn.dataset.routingMode;
      renderRoutingSection();
      scheduleSave();
    });
  }

  $("routing-per-wo").addEventListener("change", () => {
    if (!state.config?.routing) return;
    state.config.routing.allow_per_work_order_override = $("routing-per-wo").checked;
    scheduleSave();
  });

  for (const btn of $("default-worker-group").querySelectorAll(".seg-btn")) {
    btn.addEventListener("click", () => {
      if (!state.config) return;
      const worker = btn.dataset.worker;
      state.config.worker.default_worker = worker;
      state.config.worker[worker].enabled = true;
      renderWorkersSection();
      renderRoutingSection();
      scheduleSave();
    });
  }

  for (const id of Object.keys(workerFields)) {
    const el = $(id);
    const editable = el.tagName === "INPUT" && (el.type === "text" || el.type === "number");
    el.addEventListener(editable ? "input" : "change", () => syncWorkerField(id));
    if (editable) el.addEventListener("blur", renderWorkersSection);
  }

  $("btn-add-advisor").addEventListener("click", () => addMember("advisory"));
  $("btn-add-judge").addEventListener("click", () => addMember("tribunal"));
  $("btn-reload").addEventListener("click", async () => {
    await loadInitialConfig();
    if (state.config) refreshHealth();
  });
  $("btn-save").addEventListener("click", saveNow);
  $("btn-health").addEventListener("click", refreshHealth);
  $("btn-reset").addEventListener("click", resetDefaults);

  for (const [key, id] of TAB_BUTTONS) {
    $(id).addEventListener("click", () => setActiveTab(key));
  }
  $("ov-go-workers").addEventListener("click", () => setActiveTab("workers"));
  $("ov-go-roles").addEventListener("click", () => setActiveTab("roles"));
  $("ov-go-auth").addEventListener("click", () => setActiveTab("auth"));
  $("btn-jump-auto").addEventListener("click", () => setActiveTab("routing"));
}

// Register handlers BEFORE connect() so initial tool result is never missed
app.ontoolinput = () => {
  if (!state.config) setStatus("加载配置...");
};

app.ontoolresult = (result) => {
  const data = extractStructured(result);
  if (data?.config) {
    hydrateFromPayload(data);
  }
};

app.onhostcontextchanged = (ctx) => {
  applyTheme(ctx);
};

bindEvents();

async function loadInitialConfig() {
  if (state.config || state.resetting) return;
  $("btn-reload").disabled = true;
  $("btn-save").disabled = true;
  setStatus("加载配置...");
  try {
    const res = await app.callServerTool({ name: "get_council_config", arguments: {} });
    if (state.config || state.resetting) return;
    const data = extractStructured(res);
    if (res.isError || !data?.config) throw new Error(data?.error || "未返回配置");
    hydrateFromPayload(data);
  } catch (err) {
    if (state.config || state.resetting) return;
    setStatus("读取失败", "err");
    showError(`读取配置失败：${err.message || err} 修复后可重新读取。恢复默认时会先备份损坏的配置。`);
    $("btn-reload").hidden = false;
  } finally {
    $("btn-reload").disabled = false;
  }
}

async function boot() {
  try {
    await app.connect();
    applyTheme(app.getHostContext());
    if (!state.config) await loadInitialConfig();
    if (state.config) refreshHealth();
  } catch (err) {
    showError(`初始化面板失败：${err.message || err}`);
    setStatus("连接失败", "err");
  }
}

boot();
