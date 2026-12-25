const STATUS_META = {
  created: { label: "已创建", cls: "badge-muted" },
  worked: { label: "已施工", cls: "badge-info" },
  worker_failed: { label: "施工失败", cls: "badge-err" },
  gate_passed: { label: "门禁通过", cls: "badge-ok" },
  gate_failed: { label: "门禁拦截", cls: "badge-err" },
  integrated: { label: "已合入", cls: "badge-ok" },
  cleaned: { label: "已清理", cls: "badge-muted" },
  untracked: { label: "未登记", cls: "badge-warn" },
};

function statusBadge(document, status) {
  const meta = STATUS_META[status] || { label: status || "未知", cls: "badge-muted" };
  const span = document.createElement("span");
  span.className = `badge ${meta.cls}`;
  span.textContent = meta.label;
  return span;
}

function makeEl(document, tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined && text !== null) el.textContent = String(text);
  return el;
}

export function createRunsPanel({ get, app, extractStructured, formatClock, document }) {
  let loading = false;
  let busyPath = null;
  let latest = null;

  function setMessage(text, isError = false) {
    const el = get("runs-message");
    if (!el) return;
    if (!text) {
      el.hidden = true;
      el.textContent = "";
      return;
    }
    el.hidden = false;
    el.className = isError ? "alert alert-danger" : "meta-text";
    el.textContent = text;
  }

  async function pruneItem(item, force) {
    if (busyPath) return;
    busyPath = item.worktree_path;
    render();
    setMessage("");
    try {
      const args = { worktree_path: item.worktree_path, confirm: true };
      if (item.repo_dir) args.repo_dir = item.repo_dir;
      if (force) args.force = true;
      const res = await app.callServerTool({ name: "prune_orphan_worktree", arguments: args });
      const data = extractStructured(res);
      if (res.isError || !data?.ok) {
        throw new Error(data?.error || res.content?.[0]?.text || "清理失败");
      }
      setMessage(`已清理：${item.folder_name || item.worktree_path}`);
      await refresh(true);
    } catch (err) {
      setMessage(`清理失败：${err.message || err}`, true);
    } finally {
      busyPath = null;
      render();
    }
  }

  function renderWorktrees(items) {
    const list = get("worktrees-list");
    if (!list) return;
    list.innerHTML = "";

    const countEl = get("worktrees-count");
    if (countEl) countEl.textContent = `${items.length} 个`;

    if (!items.length) {
      list.appendChild(makeEl(document, "div", "empty-hint", "磁盘临时目录当前没有活跃或残留的 Council 工作树。"));
      return;
    }

    for (const item of items) {
      const row = makeEl(document, "article", "worktree-row");
      const head = makeEl(document, "div", "run-head");
      const titleGroup = makeEl(document, "div", "run-title-group");
      titleGroup.appendChild(makeEl(document, "strong", "run-name", item.folder_name || item.worktree_path));
      titleGroup.appendChild(statusBadge(document, item.tracked_status));
      if (item.dirty) {
        titleGroup.appendChild(makeEl(document, "span", "badge badge-warn", "有未提交改动"));
      }
      if (!item.valid_git) {
        titleGroup.appendChild(makeEl(document, "span", "badge badge-err", "脱离仓库"));
      }
      head.appendChild(titleGroup);

      const actions = makeEl(document, "div", "run-actions");
      const disabled = Boolean(busyPath);
      if (item.valid_git && !item.dirty) {
        const cleanBtn = makeEl(document, "button", "btn btn-secondary btn-sm", busyPath === item.worktree_path ? "清理中..." : "安全清理");
        cleanBtn.type = "button";
        cleanBtn.disabled = disabled;
        cleanBtn.addEventListener("click", () => pruneItem(item, false));
        actions.appendChild(cleanBtn);
      }
      const forceBtn = makeEl(document, "button", "btn btn-ghost btn-sm is-danger", "强制清理");
      forceBtn.type = "button";
      forceBtn.disabled = disabled;
      forceBtn.title = "丢弃未合并/未提交内容并强制移除该临时工作树";
      forceBtn.addEventListener("click", () => pruneItem(item, true));
      actions.appendChild(forceBtn);
      head.appendChild(actions);
      row.appendChild(head);

      const meta = makeEl(document, "div", "run-meta");
      const parts = [];
      if (item.repo_name) parts.push(`仓库：${item.repo_name}`);
      if (item.branch_name) parts.push(`分支：${item.branch_name}`);
      if (item.mtime) parts.push(`修改：${formatClock(item.mtime)}`);
      meta.textContent = parts.join(" · ") || item.worktree_path;
      row.appendChild(meta);

      row.appendChild(makeEl(document, "code", "path-code", item.worktree_path));
      list.appendChild(row);
    }
  }

  function renderRuns(items) {
    const list = get("runs-list");
    if (!list) return;
    list.innerHTML = "";

    const countEl = get("runs-count");
    if (countEl) countEl.textContent = `${items.length} 条`;

    if (!items.length) {
      list.appendChild(makeEl(document, "div", "empty-hint", "尚无工单运行记录。执行 create_worktree 后会自动记入账本。"));
      return;
    }

    for (const run of items) {
      const card = makeEl(document, "article", "run-card");
      const head = makeEl(document, "div", "run-head");
      const titleGroup = makeEl(document, "div", "run-title-group");
      titleGroup.appendChild(makeEl(document, "strong", "run-name", `${run.repo_name || "仓库"} / ${run.worker_name || run.id}`));
      titleGroup.appendChild(statusBadge(document, run.status));
      if (run.exists_on_disk) {
        titleGroup.appendChild(makeEl(document, "span", "badge badge-info", "磁盘保留中"));
      }
      head.appendChild(titleGroup);
      head.appendChild(makeEl(document, "span", "meta-text", run.updated_at ? formatClock(run.updated_at) : ""));
      card.appendChild(head);

      const meta = makeEl(document, "div", "run-meta");
      const details = [];
      if (run.branch_name) details.push(`分支：${run.branch_name}`);
      if (run.provider) details.push(`力工：${run.provider}${run.model ? ` (${run.model})` : ""}`);
      if (typeof run.changed_files === "number" && run.changed_files > 0) details.push(`改动：${run.changed_files} 文件`);
      if (run.gate) {
        const gateText = run.gate.passed
          ? `门禁通过 (${run.gate.commands_passed}/${run.gate.commands_total})`
          : `门禁拦截 (越界 ${run.gate.violations}, 命令 ${run.gate.commands_passed}/${run.gate.commands_total})`;
        details.push(gateText);
      }
      if (run.integrated_commit) details.push(`提交：${String(run.integrated_commit).slice(0, 8)}`);
      meta.textContent = details.join(" · ") || run.id;
      card.appendChild(meta);

      list.appendChild(card);
    }
  }

  function render() {
    if (!latest) return;
    const timeEl = get("runs-updated");
    if (timeEl && latest.checked_at) timeEl.textContent = `更新于 ${formatClock(latest.checked_at)}`;
    renderWorktrees(latest.worktrees_on_disk || []);
    renderRuns(latest.runs || []);
  }

  async function refresh(keepMessage = false) {
    if (loading) return;
    loading = true;
    const btn = get("btn-runs-refresh");
    if (btn) {
      btn.disabled = true;
      btn.textContent = "刷新中...";
    }
    if (!keepMessage) setMessage("");
    try {
      const res = await app.callServerTool({ name: "list_council_runs", arguments: {} });
      const data = extractStructured(res);
      if (res.isError || !data) {
        throw new Error(data?.error || "无法读取运行账本");
      }
      latest = data;
      render();
    } catch (err) {
      setMessage(`读取运行看板失败：${err.message || err}`, true);
    } finally {
      loading = false;
      if (btn) {
        btn.disabled = false;
        btn.textContent = "刷新看板";
      }
    }
  }

  const refreshBtn = get("btn-runs-refresh");
  if (refreshBtn) {
    refreshBtn.addEventListener("click", () => refresh(false));
  }

  return { refresh, render };
}
