const labels = {
  key_missing: "缺少 GEMINI_API_KEY", auth_failed: "认证失败，请检查 API 密钥及访问权限",
  rate_limited: "额度不足或请求受限", timeout: "请求超时", invalid_response: "返回格式异常",
  service_error: "服务暂不可用", network_error: "网络连接失败",
};

function describe(result) {
  if (!result) return "";
  if (!["compared", "low_confidence"].includes(result.status)) {
    return labels[result.status] || "未获得有效评估";
  }
  const risk = { low: "低", elevated: "中", high: "高", unknown: "未知" }[result.risk];
  const style = { precise: "精确施工", investigate: "先调查", review: "先预审" }[result.execution];
  const parts = [`建议 ${result.tier}`, `置信度 ${Math.round(result.confidence * 100)}%`, `风险${risk}`, style];
  if (result.needs_review) parts.push("主控复核");
  parts.push(`${result.duration_ms} ms`);
  if (result.input_tokens != null) parts.push(`${result.input_tokens} 输入 tokens`);
  return parts.join(" · ");
}

export function createDecisionPanel({ get, state, app, extractStructured, scheduleSave, formatClock }) {
  let info;
  let testing = false;
  const feedback = text => {
    get("decision-feedback").textContent = text;
    get("decision-feedback").hidden = !text;
  };
  function render(payload) {
    if (payload) info = payload;
    const routing = state.config?.routing;
    const auto = routing?.mode === "auto";
    get("routing-calibration").hidden = !auto;
    if (!auto) return;
    get("routing-l0").checked = Boolean(routing.l0_enabled);
    get("routing-decision").checked = Boolean(routing.decision_enabled);
    const key = get("decision-key");
    key.textContent = info?.key_configured ? "已检测到密钥" : "待配置密钥";
    key.className = info?.key_configured ? "badge badge-info" : "badge badge-muted";
    get("decision-setup").hidden = Boolean(info?.key_configured);
    const saved = state.savedConfig?.routing;
    get("decision-test").disabled = testing || !info?.key_configured || !routing.decision_enabled ||
      !saved?.decision_enabled || saved?.mode !== "auto";
    const summary = get("decision-summary");
    const last = info?.latest;
    summary.hidden = !last;
    if (last) {
      const rate = info.samples ? `近 ${info.samples} 次有效对照中，${info.matches} 次与主控初判一致` : "暂无有效对照";
      summary.textContent = `${rate}\n最近一次 ${formatClock(last.checked_at)} · 主控 ${last.requested_tier} → 本地建议 ${last.local_tier ?? last.effective_tier} → 实际 ${last.effective_tier}\n${describe(last)}`;
    }
  }
  for (const [id, name] of [["routing-l0", "l0_enabled"], ["routing-decision", "decision_enabled"]]) {
    get(id).addEventListener("change", () => {
      if (state.config?.routing.mode !== "auto") return;
      state.config.routing[name] = get(id).checked;
      feedback("");
      render();
      scheduleSave();
    });
  }
  get("decision-refresh").addEventListener("click", async () => {
    const btn = get("decision-refresh");
    btn.disabled = true;
    try {
      const res = await app.callServerTool({ name: "get_council_config", arguments: {} });
      const status = extractStructured(res)?.decision;
      if (!status || res.isError) throw new Error();
      render(status);
      feedback(status.latest ? "记录已刷新" : "暂无对照记录");
    } catch {
      feedback("读取记录失败，请检查插件连接。");
    } finally {
      btn.disabled = false;
    }
  });
  get("decision-test").addEventListener("click", async () => {
    if (get("decision-test").disabled || testing) return;
    testing = true;
    render();
    feedback("正在测试固定的 L2 示例…");
    try {
      const res = await app.callServerTool({ name: "test_decision_connection", arguments: { confirm: true } });
      const result = extractStructured(res);
      if (res.isError || !result?.status) throw new Error();
      feedback("L2 示例 · " + describe(result));
    } catch {
      feedback("示例测试失败，请确认配置已保存。");
    } finally {
      testing = false;
      render();
    }
  });
  get("decision-link").addEventListener("click", async () => {
    const url = "https://aistudio.google.com/apikey";
    try {
      if ((await app.openLink({ url }))?.isError) throw new Error();
    } catch {
      feedback("请在浏览器中访问 " + url);
    }
  });
  return { render };
}
