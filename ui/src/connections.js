const providers = {
  codebuddy: { title: "CodeBuddy", command: "codebuddy", url: "https://www.codebuddy.cn/docs/cli/iam" },
  codex: { title: "Codex CLI", command: "codex login", url: "https://platform.openai.com/api-keys" },
  dsh: { title: "DeepSeek DSH", url: "https://platform.deepseek.com/api_keys" },
};

const authLabels = { signed_in: "已登录", credential: "已检测到凭据", unknown: "登录待确认", stored: "桌面登录待确认" };
const testLabels = {
  connected: "连接成功", auth_missing: "未登录", auth_failed: "认证失败", model_unavailable: "模型不可用",
  rate_limited: "额度或频率受限", network_error: "网络异常", timeout: "连接超时", unexpected_reply: "响应异常",
  cli_error: "执行失败", busy: "测试进行中", changed: "配置已变更",
};

export function createConnections({ document, app, state, healthLabels, formatClock, extractStructured, onStoredAuth }) {
  const get = id => document.getElementById(id);
  const cards = new Map();
  const guide = get("auth-guide");
  let opened = null;

  function feedback(text) {
    get("auth-feedback").textContent = text;
    get("auth-feedback").hidden = !text;
  }

  function showGuide(id) {
    opened = id;
    guide.hidden = !id;
    feedback("");
    for (const [key, card] of cards) {
      get("auth-" + key).hidden = key !== id;
      card.setup.setAttribute("aria-expanded", String(key === id));
    }
    if (id) {
      get("auth-guide-title").textContent = providers[id].title + " · 登录与 API";
      guide.scrollIntoView?.({ block: "nearest" });
    }
  }

  function field(parent, tag, style, text = "") {
    const el = document.createElement(tag);
    el.className = style;
    el.textContent = text;
    parent.appendChild(el);
    return el;
  }

  function identity(worker) {
    return JSON.stringify([worker?.model, worker?.use_stored_auth, worker?.reasoning_effort]);
  }

  async function test(id, card) {
    if (card.test.disabled || card.pending || !state.config) return;
    const worker = state.config.worker[id];
    const args = { provider: id, confirm: true, expected_model: worker.model };
    if (id === "dsh") args.expected_stored_auth = worker.use_stored_auth;
    card.pending = true;
    card.result = null;
    const generation = card.generation;
    render();
    try {
      const res = await app.callServerTool({ name: "test_worker_connection", arguments: args }, { timeout: 120000 });
      const data = extractStructured(res);
      if (generation !== card.generation) return;
      if (data?.provider !== id || !data.status || (res.isError && data.ok)) throw new Error();
      card.result = data;
    } catch {
      if (generation === card.generation) {
        card.result = { status: "cli_error", note: "未取得测试结果，请检查插件连接后重试。" };
      }
    } finally {
      card.pending = false;
      render();
    }
  }

  function healthFor(id) {
    const info = state.health?.[id];
    if (id !== "dsh" || !["stored", "missing"].includes(info?.auth)) return info;
    // This local hint depends on the checkbox, without making a new CLI request.
    return state.config?.worker.dsh.use_stored_auth
      ? { ...info, ok: true, auth: "stored", status: "available", note: "已启用桌面登录态，需测试确认。" }
      : { ...info, ok: false, auth: "missing", status: "auth_missing", note: "请配置 DEEPSEEK_API_KEY 或启用桌面登录态。" };
  }

  function render() {
    const cfg = state.config;
    get("auth-stored").checked = Boolean(cfg?.worker.dsh.use_stored_auth);
    get("auth-stored").disabled = !cfg;
    for (const [id, card] of cards) {
      const worker = cfg?.worker[id];
      const info = healthFor(id);
      const current = identity(worker);
      const dirty = current !== identity(state.savedConfig?.worker[id]);
      if (card.identity !== current || card.info !== state.health?.[id]) {
        card.identity = current;
        card.info = state.health?.[id];
        card.generation++;
        card.result = null;
      }

      const result = card.result;
      const status = result?.status;
      const label = testLabels[status] || healthLabels[status];
      const ready = info?.ok || info?.status === "auth_missing";
      card.version.textContent = info?.version || "";
      card.badge.textContent = card.pending ? "测试中" : label || authLabels[info?.auth] ||
        healthLabels[info?.status] || (info ? "不可用" : "检测中");
      const tone = card.pending ? "info" : result ? (result.ok ? "ok" : "err")
        : !info ? "muted" : !info.ok ? "warn" : info.auth === "signed_in" ? "ok" : "info";
      card.badge.className = "badge badge-" + tone;
      card.model.textContent = worker?.model || "CLI 默认模型";
      card.model.title = card.model.textContent;
      const elapsed = result?.checkedAt ? " · " + formatClock(result.checkedAt) : "";
      const duration = result?.ok && result.durationMs != null ? `用时 ${(result.durationMs / 1000).toFixed(1)} 秒` : "";
      card.detail.textContent = card.pending ? "正在等待模型回复…" : dirty ? "保存配置后可测试新设置。"
        : result ? (duration || result.note) + elapsed : info?.note || "等待本机环境检测。";
      card.test.disabled = !cfg || dirty || !ready || card.pending || state.resetting;
      card.test.textContent = card.pending ? "测试中…" : result ? "重新测试" : "测试连接";
    }
  }

  for (const [id, provider] of Object.entries(providers)) {
    const row = field(get("health-grid"), "article", "health-item");
    const heading = field(row, "div", "health-name", provider.title);
    const version = field(heading, "span", "health-ver");
    const badge = field(row, "span", "badge badge-muted");
    const model = field(row, "div", "health-model");
    const detail = field(row, "div", "health-detail");
    detail.setAttribute("role", "status");
    const actions = field(row, "div", "auth-actions");
    const setup = field(actions, "button", "btn btn-ghost btn-sm", "登录与 API");
    setup.type = "button";
    setup.setAttribute("aria-controls", "auth-guide");
    setup.setAttribute("aria-expanded", "false");
    setup.addEventListener("click", () => showGuide(opened === id ? null : id));
    const run = field(actions, "button", "btn btn-secondary btn-sm");
    run.type = "button";
    run.setAttribute("aria-label", "测试 " + provider.title + " 连接");
    const card = { version, badge, model, detail, test: run, setup, generation: 0 };
    cards.set(id, card);
    run.addEventListener("click", () => test(id, card));

    get("link-" + id).addEventListener("click", async () => {
      try {
        const response = await app.openLink({ url: provider.url });
        if (response?.isError) throw new Error();
      } catch {
        if (opened === id) feedback("宿主未能打开链接。请在浏览器中访问 " + provider.url);
      }
    });
    if (provider.command) get("copy-" + id).addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(provider.command);
        if (opened === id) feedback("命令已复制，请在终端中运行。");
      } catch {
        if (opened === id) feedback("请手动复制上方的终端命令。");
      }
    });
  }

  get("auth-close").addEventListener("click", () => {
    const target = cards.get(opened);
    showGuide(null);
    target?.setup.focus?.();
  });
  get("auth-stored").addEventListener("change", () => onStoredAuth(get("auth-stored").checked));
  render();
  return { render, healthFor };
}
