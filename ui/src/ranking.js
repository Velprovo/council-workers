import { modelKey, normalizeSelection, rankModels } from "../../scripts/ranking.mjs";

const display = row => row.worker + " · " + row.model + (row.effort ? " / " + row.effort : "");
const numeric = ["score", "usd", "quota", "remaining", "seconds"];

export function createRanking({ get, state, app, extractStructured, scheduleSave, document }) {
  const el = name => get("model-" + name);
  const settings = () => state.config?.routing?.selection;
  const tier = () => el("tier").value || "L2";
  const minimumTier = () => tier() === "L0" ? "L1" : tier();
  let data, busy = false, editing, deleting = false;

  function add(parent, tag, text, cls = "") {
    const child = document.createElement(tag);
    child.className = cls;
    if (text != null) child.textContent = text;
    return parent.appendChild(child);
  }
  function message(text = "") {
    el("message").textContent = text;
    el("message").hidden = !text;
  }
  function preview() {
    const s = settings();
    if (!s || state.config.routing.mode !== "auto") return;
    const { rows, winner } = rankModels(state.config, tier(), data, state.health);
    const subscription = s.billing === "subscription";
    const price = n => n == null ? "—" : subscription ? n + "%" : "$" + n;
    el("min").value = s.minimum[minimumTier()];
    el("min").disabled = tier() === "L0";
    el("help").textContent = (subscription ? "按每任务占用的配额百分比估算，余额未知或不足时不参与推荐。" :
      "按美元估算基准成本，无法代表实际账单。") + " L0 共用 L1 最低分。选型不会切换 CLI 的计费方式。";
    el("pick").textContent = rows.length === 0 ? "还没有候选。添加可用的模型档位，手填评分与成本，或关联已同步的 AA 数据。" :
      winner ? (s.mode === "auto" ? "自动派工预览" : s.mode === "suggest" ? "仅建议" : "预览 · 选型已关闭") +
        "  ·  " + tier() + "  →  " + display(winner) + "  ·  选型分 " + winner.utility +
        (state.health ? "" : "  ·  待检测环境") : "没有合适的候选，保留原派工配置。";
    const list = el("rows");
    list.innerHTML = "";
    for (const row of rows) {
      const card = add(list, "article", null, "rank-row" + (winner === row ? " best" : ""));
      const head = add(card, "header");
      add(head, "strong", display(row));
      add(head, "span", row.blocked || (winner === row ? "推荐" : row.alternative ? "存在更优档" : "备选"),
        "badge " + (winner === row ? "badge-ok" : row.alternative ? "badge-warn" : "badge-muted"));
      const edit = add(head, "button", "编辑", "btn btn-secondary btn-sm");
      edit.type = "button";
      edit.addEventListener("click", () => open(row));
      const metrics = add(card, "div", null, "rank-metrics");
      for (const [title, text] of [
        [row.source === "aa" ? "AA 初始分" : "手动初始分", row.base],
        ["校准分 / 选型分", (row.score ?? "—") + " / " + (row.utility ?? "—")],
        [subscription ? "消耗 / 剩余" : (row.usd_source !== "aa" ? "美元 / 任务" : "AA 美元 / 任务"),
          price(row.cost) + (subscription ? " / " + price(row.remaining) : "")],
        [row.samples ? "首次均耗时" : "耗时参考", row.seconds == null ? "—" : row.seconds + " 秒"],
        ["一次通过 / 验收", row.passed + " / " + row.samples],
      ]) {
        const box = add(metrics, "div");
        add(box, "span", title, "meta-text");
        add(box, "b", text ?? "—");
      }
      const alt = rows.find(x => x.key === row.alternative);
      if (alt) {
        const saved = Number((row.cost - alt.cost).toFixed(6));
        const delta = Number((alt.score - row.score).toFixed(2));
        add(card, "div", "可替换为 " + display(alt) + " · 校准分 +" + delta + " · 每任务节省 " + price(saved) +
          (row.seconds == null ? " · 双方耗时未知" : " · 快 " + Number((row.seconds - alt.seconds).toFixed(2)) + " 秒"), "rank-note");
      }
      const notes = [...(row.position || []), row.strengths, row.note,
        row.samples ? "返工后通过 " + row.reworked + " · 未通过 " + (row.samples - row.passed - row.reworked) : "",
        row.slug ? "AA · " + row.slug : "",
        row.aa_cost > 0 && row.aa_score != null ? "AA 指数 / 美元 " + (row.aa_score / row.aa_cost).toFixed(1) : ""].filter(Boolean);
      if (notes.length) add(card, "div", notes.join("  ·  "), "rank-note");
    }
  }

  function render() {
    const s = settings();
    get("model-board").hidden = !s || state.config.routing.mode !== "auto";
    if (get("model-board").hidden) return;
    el("mode").value = s.mode;
    el("billing").value = s.billing;
    const catalog = data?.catalog;
    el("status").textContent = (catalog ? "v" + catalog.version + " · " + catalog.models.length + " 个档位 · " +
      new Date(catalog.updated).toLocaleDateString("zh-CN") : "未同步") +
      (data && !data.key_configured ? " · 设置 AA_API_KEY 后重启宿主" : "");
    el("sync").disabled = busy || !data?.key_configured;
    el("refresh").disabled = busy;
    preview();
    if (!data && !busy) load(false);
  }
  async function load(sync) {
    if (busy) return;
    busy = true;
    render();
    message(sync ? "正在同步 AA，可能消耗数据 API 额度…" : "");
    try {
      const res = await app.callServerTool({ name: sync ? "sync_model_catalog" : "get_model_data",
        arguments: sync ? { confirm: true } : {} });
      const payload = extractStructured(res);
      if (res.isError || !payload?.stats) throw Error(payload?.error || "读取榜单失败");
      data = payload;
      message(data.warnings?.join(" · ") || (sync ? "AA 快照已更新" : ""));
      if (!el("editor").hidden) options(el("slug").value);
    } catch (err) {
      data ??= { stats: {} };
      message(err.message);
    } finally {
      busy = false;
      render();
    }
  }
  function options(slug) {
    const select = el("slug");
    select.innerHTML = "";
    add(select, "option", "不关联 · 手动评分").value = "";
    const models = data?.catalog?.models ?? [];
    for (const m of models) add(select, "option", m.name + " · " + (m.score ?? "—") + " 分 · " + m.slug).value = m.slug;
    if (slug && !models.some(m => m.slug === slug)) add(select, "option", "快照中未找到 " + slug).value = slug;
    select.value = slug;
  }
  function presets() {
    const worker = el("worker").value;
    const list = el("presets");
    list.innerHTML = "";
    for (const id of state.presets?.[worker + "_models"] || []) if (id) add(list, "option", id).value = id;
    el("effort").disabled = worker !== "codex";
    if (el("effort").disabled) el("effort").value = "";
  }
  function close() {
    editing = undefined;
    el("editor").hidden = true;
    message();
  }
  function open(row) {
    editing = row?.key;
    deleting = false;
    message();
    const worker = state.config.worker.default_worker;
    const item = settings().models.find(m => modelKey(m) === editing) ?? { worker, model: state.config.worker[worker].model };
    el("editor").hidden = false;
    el("editor-title").textContent = editing ? "编辑候选档位" : "添加候选档位";
    el("remove").hidden = !editing;
    el("remove").textContent = "移除档位";
    el("worker").value = item.worker;
    el("id").value = item.model || "";
    el("enabled").checked = item.enabled !== false;
    for (const field of ["effort", "strengths", "note", ...numeric]) el(field).value = item[field] ?? "";
    presets();
    options(item.slug || "");
    el("editor").scrollIntoView?.({ block: "nearest" });
  }
  function apply(remove = false) {
    const s = settings();
    const models = s.models.filter(m => modelKey(m) !== editing);
    if (!remove) {
      const item = { worker: el("worker").value, model: el("id").value.trim(), enabled: el("enabled").checked };
      for (const field of ["effort", "strengths", "note", "slug"]) item[field] = el(field).value.trim();
      for (const field of numeric) item[field] = el(field).value === "" ? null : Number(el(field).value);
      models.push(item);
    }
    try { s.models = normalizeSelection({ ...s, models }).models; }
    catch (err) { message(err.message); return; }
    close();
    render();
    scheduleSave();
  }

  for (const field of ["mode", "billing"]) el(field).addEventListener("change", () => {
    settings()[field] = el(field).value;
    render();
    scheduleSave();
  });
  el("min").addEventListener("change", () => {
    const s = settings();
    const minimum = { ...s.minimum, [minimumTier()]: Number(el("min").value) };
    try {
      if (el("min").value === "") throw Error();
      s.minimum = normalizeSelection({ ...s, minimum }).minimum;
      message();
      scheduleSave();
    } catch { message("最低分需为 0–100，且 L1 ≤ L2 ≤ L3"); }
    preview();
  });
  el("tier").addEventListener("change", preview);
  el("worker").addEventListener("change", () => {
    presets();
    el("id").value = state.config.worker[el("worker").value].model;
  });
  el("add").addEventListener("click", () => open());
  el("apply").addEventListener("click", () => apply());
  el("remove").addEventListener("click", () => {
    if (deleting) return apply(true);
    deleting = true;
    el("remove").textContent = "确认移除";
  });
  el("cancel").addEventListener("click", close);
  el("refresh").addEventListener("click", () => load(false));
  el("sync").addEventListener("click", () => load(true));
  el("link").addEventListener("click", async () => {
    const url = "https://artificialanalysis.ai/data-api";
    try { if ((await app.openLink({ url }))?.isError) throw Error(); }
    catch { message(url); }
  });
  return { render, preview, close };
}
