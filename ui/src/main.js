import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";

const app = new App({ name: "Council Workers Config", version: "2.2.0" }, {});

const state = {
  config: null,
  presets: null,
  configPath: "",
  health: null,
  saving: false,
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
  if (provider === "codebuddy") return state.presets?.codebuddy_models ?? ["deepseek-v4.1-flash", "glm-5.3"];
  if (provider === "codex") return state.presets?.codex_models ?? ["", "gpt-5.3-codex", "gpt-5.4", "o3"];
  if (provider === "dsh") return state.presets?.dsh_models ?? ["", "deepseek-reasoner", "deepseek-chat"];
  return [];
}

function getDatalistId(provider) {
  if (provider === "codebuddy") return "cb-model-list";
  if (provider === "codex") return "cx-model-list";
  if (provider === "dsh") return "dsh-model-list";
  return "";
}

function getCliWarning(provider) {
  if (!state.health || provider === "antigravity") return "";
  const info = state.health[provider];
  if (!info) return "";
  if (!info.ok) {
    if (provider === "codex") return "本机尚未安装 codex CLI（运行 npm i -g @openai/codex && codex login 后生效）";
    if (provider === "codebuddy") return "本机未检测到 codebuddy CLI";
    if (provider === "dsh") return "本机未检测到 dsh CLI";
  }
  return "";
}

function populateWorkerPresets(listId, rowId, inputId, models, emptyLabel) {
  const dl = $(listId);
  const row = $(rowId);
  const input = $(inputId);
  if (!dl || !row || !input) return;

  dl.innerHTML = "";
  row.innerHTML = "";

  for (const m of models) {
    if (m) {
      const opt = document.createElement("option");
      opt.value = m;
      dl.appendChild(opt);
    }

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "preset-btn";
    btn.dataset.value = m;
    btn.textContent = m || emptyLabel || "CLI 默认";
    btn.addEventListener("click", () => {
      input.value = m;
      syncWorkersFromForm();
      scheduleSave();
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

  $("cb-enabled").checked = Boolean(cfg.worker.codebuddy.enabled);
  $("cb-enabled").disabled = defWorker === "codebuddy";
  if (document.activeElement !== $("cb-model")) $("cb-model").value = cfg.worker.codebuddy.model ?? "";
  $("cb-perm").value = cfg.worker.codebuddy.permission_mode;
  if (document.activeElement !== $("cb-timeout")) $("cb-timeout").value = String(cfg.worker.codebuddy.timeout_seconds);

  $("cx-enabled").checked = Boolean(cfg.worker.codex.enabled);
  $("cx-enabled").disabled = defWorker === "codex";
  if (document.activeElement !== $("cx-model")) $("cx-model").value = cfg.worker.codex.model ?? "";
  $("cx-sandbox").value = cfg.worker.codex.sandbox;
  $("cx-reasoning").value = cfg.worker.codex.reasoning_effort ?? "";
  if (document.activeElement !== $("cx-timeout")) $("cx-timeout").value = String(cfg.worker.codex.timeout_seconds);

  $("dsh-enabled").checked = Boolean(cfg.worker.dsh.enabled);
  $("dsh-enabled").disabled = defWorker === "dsh";
  if (document.activeElement !== $("dsh-model")) $("dsh-model").value = cfg.worker.dsh.model ?? "";
  $("dsh-perm").value = cfg.worker.dsh.permission_mode;
  if (document.activeElement !== $("dsh-timeout")) $("dsh-timeout").value = String(cfg.worker.dsh.timeout_seconds);
  $("dsh-stored-auth").checked = Boolean(cfg.worker.dsh.use_stored_auth);

  if (document.activeElement !== $("tri-rework")) {
    $("tri-rework").value = String(cfg.tribunal.max_rework_rounds);
  }
  $("config-path").textContent = state.configPath || "-";
  highlightActiveWorkerPresets();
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
      scheduleSave();
    });
    row.appendChild(cb);

    // Role name input
    const nameInput = document.createElement("input");
    nameInput.type = "text";
    nameInput.className = "member-name-input";
    nameInput.value = member.name;
    nameInput.placeholder = stage === "advisory" ? "参谋名称" : "评审官名称";
    nameInput.addEventListener("input", () => {
      member.name = nameInput.value;
      scheduleSave();
    });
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
      modelInput.placeholder = "留空沿用该 CLI 默认模型";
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
    const warn = member.enabled ? getCliWarning(member.provider) : "";
    if (warn) {
      const warnEl = document.createElement("div");
      warnEl.className = "member-warn";
      warnEl.textContent = warn;
      card.appendChild(warnEl);
    }

    // Expanded details: Focus prompt + external model quick presets
    if (isExpanded) {
      const detail = document.createElement("div");
      detail.className = "member-detail";

      if (member.provider !== "antigravity") {
        const presets = getExternalPresets(member.provider);
        if (presets.length > 0) {
          const presetRow = document.createElement("div");
          presetRow.className = "preset-row";
          for (const m of presets) {
            const pBtn = document.createElement("button");
            pBtn.type = "button";
            pBtn.className = `preset-btn${(member.model || "") === m ? " is-active" : ""}`;
            pBtn.textContent = m || "沿用 CLI 默认";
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
      ta.value = member.focus || "";
      ta.placeholder = "描述该角色重点关注的维度...";
      ta.addEventListener("input", () => {
        member.focus = ta.value;
        scheduleSave();
      });
      focusLabel.appendChild(lbl);
      focusLabel.appendChild(ta);
      detail.appendChild(focusLabel);

      card.appendChild(detail);
    }

    container.appendChild(card);
  });
}

const TIER_META = [
  { key: "L1", title: "L1 简单", sub: "单文件修改、小脚本、文案/小功能" },
  { key: "L2", title: "L2 中等", sub: "常规多文件功能、标准前后端联调" },
  { key: "L3", title: "L3 困难", sub: "并发/状态机、复杂重构、疑难排障" },
];

function renderRoutingSection() {
  const cfg = state.config;
  if (!cfg || !cfg.routing) return;
  const routing = cfg.routing;
  const isAuto = routing.mode === "auto";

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
}

function syncWorkersFromForm() {
  if (!state.config) return;
  const activeDef =
    $("default-worker-group").querySelector('.seg-btn[aria-checked="true"]')?.dataset.worker || "codebuddy";

  state.config.worker = {
    default_worker: activeDef,
    codebuddy: {
      enabled: activeDef === "codebuddy" ? true : $("cb-enabled").checked,
      model: $("cb-model").value.trim(),
      permission_mode: $("cb-perm").value,
      timeout_seconds: Number($("cb-timeout").value) || 600,
    },
    codex: {
      enabled: activeDef === "codex" ? true : $("cx-enabled").checked,
      model: $("cx-model").value.trim(),
      sandbox: $("cx-sandbox").value,
      reasoning_effort: $("cx-reasoning").value,
      timeout_seconds: Number($("cx-timeout").value) || 600,
    },
    dsh: {
      enabled: activeDef === "dsh" ? true : $("dsh-enabled").checked,
      model: $("dsh-model").value.trim(),
      permission_mode: $("dsh-perm").value,
      use_stored_auth: $("dsh-stored-auth").checked,
      timeout_seconds: Number($("dsh-timeout").value) || 600,
    },
  };
  state.config.tribunal.max_rework_rounds = Number($("tri-rework").value);
  renderWorkersSection();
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

function renderHealth(report) {
  const grid = $("health-grid");
  const notesEl = $("health-notes");
  const timeEl = $("health-time");
  if (!grid || !report) return;

  timeEl.textContent = `最近检测 ${formatClock(report.checkedAt)}`;

  const items = [
    { key: "codebuddy", label: "CodeBuddy", data: report.codebuddy },
    { key: "codex", label: "Codex CLI", data: report.codex },
    { key: "dsh", label: "DSH", data: report.dsh },
    { key: "git", label: "Git", data: report.git },
  ];

  grid.innerHTML = "";
  const notes = [];

  for (const item of items) {
    const ok = Boolean(item.data?.ok);
    const ver = item.data?.version ? String(item.data.version).split(/\r?\n/)[0] : "";
    const row = document.createElement("div");
    row.className = "health-item";

    const left = document.createElement("div");
    left.style.minWidth = "0";
    const nameEl = document.createElement("div");
    nameEl.className = "health-name";
    nameEl.textContent = item.label;
    left.appendChild(nameEl);

    if (ok && ver) {
      const verEl = document.createElement("span");
      verEl.className = "health-ver";
      verEl.title = ver;
      verEl.textContent = ver;
      left.appendChild(verEl);
    }

    const badge = document.createElement("span");
    badge.className = `badge ${ok ? "badge-ok" : "badge-warn"}`;
    badge.textContent = ok ? "就绪" : "未安装";

    row.appendChild(left);
    row.appendChild(badge);
    grid.appendChild(row);

    if (item.data?.note && (!ok || item.key === "codex" || item.key === "dsh")) {
      notes.push(`${item.label}: ${item.data.note}`);
    }
  }

  if (notes.length > 0) {
    notesEl.hidden = false;
    notesEl.innerHTML = "";
    for (const note of notes) {
      const p = document.createElement("div");
      p.textContent = note;
      notesEl.appendChild(p);
    }
  } else {
    notesEl.hidden = true;
  }

  // Re-render member lists so CLI availability warnings update
  if (state.config) {
    renderMemberList("advisory");
    renderMemberList("tribunal");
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
  if (!payload || !payload.config) return;
  state.config = payload.config;
  if (payload.presets) state.presets = payload.presets;
  if (payload.configPath) state.configPath = payload.configPath;
  renderAll();
  setStatus("已加载", "ok");
  showError("");
}

async function saveNow() {
  if (!state.config) return;
  clearTimeout(state.saveTimer);
  state.saveTimer = null;

  syncWorkersFromForm();
  state.saving = true;
  setStatus("保存中...", "warn");
  showError("");

  try {
    const res = await app.callServerTool({
      name: "save_council_config",
      arguments: { config: state.config },
    });
    const data = extractStructured(res);
    if (res.isError || !data?.ok) {
      throw new Error(data?.error || "保存失败");
    }
    state.config = data.config;
    if (data.configPath) state.configPath = data.configPath;
    renderWorkersSection();
    setStatus(`已保存 ${formatClock(data.savedAt)}`, "ok");
  } catch (err) {
    showError(`保存配置失败：${err.message || err}`);
    setStatus("保存失败", "err");
  } finally {
    state.saving = false;
  }
}

function scheduleSave() {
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
  const btn = $("btn-reset");
  btn.disabled = true;
  setStatus("恢复中...", "warn");
  showError("");
  try {
    const res = await app.callServerTool({
      name: "reset_council_config",
      arguments: {},
    });
    const data = extractStructured(res);
    if (res.isError || !data?.ok) {
      throw new Error(data?.error || "恢复默认失败");
    }
    state.config = data.config;
    state.expandedMembers.clear();
    renderAll();
    setStatus(`已恢复默认 ${formatClock(data.savedAt)}`, "ok");
  } catch (err) {
    showError(`恢复默认失败：${err.message || err}`);
    setStatus("操作失败", "err");
  } finally {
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
      for (const b of $("default-worker-group").querySelectorAll(".seg-btn")) {
        b.setAttribute("aria-checked", String(b === btn));
      }
      syncWorkersFromForm();
      scheduleSave();
    });
  }

  const workerInputIds = [
    "cb-enabled",
    "cb-model",
    "cb-perm",
    "cb-timeout",
    "cx-enabled",
    "cx-model",
    "cx-sandbox",
    "cx-reasoning",
    "cx-timeout",
    "dsh-enabled",
    "dsh-model",
    "dsh-perm",
    "dsh-timeout",
    "dsh-stored-auth",
    "tri-rework",
  ];

  for (const id of workerInputIds) {
    const el = $(id);
    if (!el) continue;
    const evt = el.tagName === "INPUT" && (el.type === "text" || el.type === "number") ? "input" : "change";
    el.addEventListener(evt, () => {
      syncWorkersFromForm();
      scheduleSave();
    });
  }

  $("btn-add-advisor").addEventListener("click", () => addMember("advisory"));
  $("btn-add-judge").addEventListener("click", () => addMember("tribunal"));
  $("btn-save").addEventListener("click", saveNow);
  $("btn-health").addEventListener("click", refreshHealth);
  $("btn-reset").addEventListener("click", resetDefaults);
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

async function boot() {
  try {
    await app.connect();
    applyTheme(app.getHostContext());

    if (!state.config) {
      const res = await app.callServerTool({
        name: "get_council_config",
        arguments: {},
      });
      const data = extractStructured(res);
      if (data?.config) hydrateFromPayload(data);
    }

    refreshHealth();
  } catch (err) {
    showError(`初始化面板失败：${err.message || err}`);
    setStatus("连接失败", "err");
  }
}

boot();
