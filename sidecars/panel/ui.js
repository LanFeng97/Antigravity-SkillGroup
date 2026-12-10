(function () {
  'use strict';

  const initialMode = document.body.dataset.viewMode === 'full' ? 'manage' : 'quick';
  let activeTab = initialMode;
  let stateData = null;
  let catalogData = null;
  let expandedGroups = new Set();
  let openPickerGroup = null;
  let confirmDeleteGroup = null;
  let dragPayload = null;
  let smartPreviewDraft = null;
  let toastTimer = null;

  // 通过探测计算后的背景亮度实时同步深浅主题，兼容宿主切换与独立调试模式
  function syncTheme() {
    const root = document.documentElement;
    if (!root) return;
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;pointer-events:none;color:var(--background, var(--sg-fallback-bg, #f8fafc))';
    root.appendChild(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    const nums = (c.match(/[\d.]+/g) || []).map(Number);
    if (nums.length < 3) return;
    const scale = c.startsWith('color(') ? 1 : 255;
    const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const theme = lum < 0.5 ? 'dark' : 'light';
    if (root.dataset.theme !== theme) {
      root.dataset.theme = theme;
    }
  }

  syncTheme();
  window.addEventListener('load', syncTheme, { once: true });
  new MutationObserver(() => syncTheme()).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['style', 'class'],
  });
  window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', syncTheme);

  const els = {
    summaryPill: document.getElementById('sg-summary-pill'),
    scopeSub: document.getElementById('sg-scope-sub'),
    tabQuick: document.getElementById('sg-tab-quick'),
    tabManage: document.getElementById('sg-tab-manage'),
    refreshBtn: document.getElementById('sg-refresh-btn'),
    scopeSelect: document.getElementById('sg-scope-select'),
    saveWsDefaultBtn: document.getElementById('sg-save-ws-default'),
    shadowBanner: document.getElementById('sg-shadow-banner'),
    shadowText: document.getElementById('sg-shadow-text'),
    unhideGlobalBtn: document.getElementById('sg-unhide-global-btn'),
    toast: document.getElementById('sg-toast'),
    quickView: document.getElementById('sg-quick-view'),
    manageView: document.getElementById('sg-manage-view'),
    quickList: document.getElementById('sg-quick-list'),
    syncBadge: document.getElementById('sg-sync-badge'),
    tokenHint: document.getElementById('sg-token-hint'),
    allOnBtn: document.getElementById('sg-btn-all-on'),
    resetDefaultsBtn: document.getElementById('sg-btn-reset-defaults'),
    rescanQuickBtn: document.getElementById('sg-btn-rescan-quick'),
    newGroupInput: document.getElementById('sg-new-group-input'),
    createGroupBtn: document.getElementById('sg-create-group-btn'),
    smartGroupBtn: document.getElementById('sg-smart-group-btn'),
    autoPrefixFamilyBtn: document.getElementById('sg-auto-prefix-family'),
    autoSourceBtn: document.getElementById('sg-auto-source'),
    autoRescanBtn: document.getElementById('sg-auto-rescan'),
    importDshBtn: document.getElementById('sg-import-dsh'),
    smartPreview: document.getElementById('sg-smart-preview'),
    defaultDropzone: document.getElementById('sg-default-dropzone'),
    defaultCount: document.getElementById('sg-default-count'),
    scanBtn: document.getElementById('sg-scan-btn'),
    defaultSearch: document.getElementById('sg-default-search'),
    defaultList: document.getElementById('sg-default-list'),
    groupCards: document.getElementById('sg-group-cards'),
  };

  function getConversationId() {
    try {
      if (window.sidecar?.conversationId) return String(window.sidecar.conversationId);
      if (window.__ANTIGRAVITY_SIDECAR_CONFIG__?.conversationId) return String(window.__ANTIGRAVITY_SIDECAR_CONFIG__.conversationId);
      const q = new URLSearchParams(window.location.search || '');
      return q.get('conversationId') || '';
    } catch {
      return '';
    }
  }

  function getToken() {
    return window.__ANTIGRAVITY_SIDECAR_CONFIG__?.token || '';
  }

  function getScopeSelection() {
    const val = els.scopeSelect.value || 'auto';
    if (val === 'global') return { scopeMode: 'global', cwd: '' };
    if (val.startsWith('ws:')) return { scopeMode: 'workspace', cwd: val.slice(3) };
    return { scopeMode: 'auto', cwd: '' };
  }

  async function apiCall(path, method = 'GET', body = null) {
    const scope = getScopeSelection();
    const convId = getConversationId();
    const fetcher = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    const headers = {};
    const token = getToken();
    if (token) headers['x-sidecar-token'] = token;

    let url = path;
    const init = { method, headers };
    if (method === 'GET') {
      const qs = new URLSearchParams();
      if (convId) qs.set('conversationId', convId);
      if (scope.scopeMode) qs.set('scopeMode', scope.scopeMode);
      if (scope.cwd) qs.set('cwd', scope.cwd);
      const suffix = qs.toString();
      if (suffix) url += (url.includes('?') ? '&' : '?') + suffix;
    } else {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify({
        conversationId: convId,
        scopeMode: scope.scopeMode,
        cwd: scope.cwd,
        ...(body || {}),
      });
    }

    const res = await fetcher(url, init);
    const rawText = await res.text();
    let data = null;
    try {
      data = rawText ? JSON.parse(rawText) : {};
    } catch {
      const hint = res.status === 404
        ? '后端接口未找到（若刚更新过插件，请重启 Antigravity 让 Sidecar 重新加载）'
        : `返回了非 JSON 响应: ${rawText.slice(0, 120)}`;
      throw new Error(`HTTP ${res.status}: ${hint}`);
    }
    if (!res.ok || data?.ok === false) {
      throw new Error(data?.error || `HTTP ${res.status}`);
    }
    return data;
  }

  function showToast(msg, ms = 3200) {
    els.toast.textContent = String(msg || '');
    els.toast.hidden = !msg;
    if (toastTimer) clearTimeout(toastTimer);
    if (msg) {
      toastTimer = setTimeout(() => { els.toast.hidden = true; }, ms);
    }
  }

  function setActiveTab(tab) {
    activeTab = tab === 'manage' ? 'manage' : 'quick';
    els.tabQuick.classList.toggle('active', activeTab === 'quick');
    els.tabManage.classList.toggle('active', activeTab === 'manage');
    els.quickView.hidden = activeTab !== 'quick';
    els.manageView.hidden = activeTab !== 'manage';
    if (activeTab === 'manage') {
      void loadCatalog();
    } else {
      void loadState();
    }
  }

  function renderHeader(data) {
    if (!data) return;
    const groups = data.groups || [];
    const onCount = groups.filter((g) => g.enabled).length;
    els.summaryPill.textContent = `${onCount}/${groups.length} 组启用`;

    const scopeStr = data.scope === 'workspace'
      ? `工作区: ${data.projectRoot}`
      : '全局模式 (~/.gemini/config/skills)';
    const srcStr = data.fromSession ? '会话定制' : (data.fromDefaults ? '默认启用' : '已保存');
    els.scopeSub.textContent = `${scopeStr} · ${srcStr}`;

    // 更新作用域下拉选项
    const prevVal = els.scopeSelect.value || 'auto';
    const opts = [
      { value: 'auto', label: data.cwd ? `自动识别 (${data.projectRoot?.split(/[\\/]/).pop()})` : '自动识别 (当前无工作区 → 全局)' },
      { value: 'global', label: '全局默认 (~/.gemini/config/skills)' },
    ];
    for (const ws of (data.recentWorkspaces || [])) {
      const val = `ws:${ws}`;
      if (!opts.some((o) => o.value === val)) {
        opts.push({ value: val, label: `工作区: ${ws}` });
      }
    }
    els.scopeSelect.innerHTML = '';
    for (const o of opts) {
      const opt = document.createElement('option');
      opt.value = o.value;
      opt.textContent = o.label;
      els.scopeSelect.appendChild(opt);
    }
    if (opts.some((o) => o.value === prevVal)) {
      els.scopeSelect.value = prevVal;
    }

    // 全局遮蔽提醒（仅工作区启用了被全局隐藏的组时显示）
    if (data.scope === 'workspace' && Number(data.shadowedByGlobalCount) > 0) {
      els.shadowText.textContent = `有 ${data.shadowedByGlobalCount} 个已启用的技能当前在全局模式中被隐藏，工作区可能需要放行。`;
      els.shadowBanner.hidden = false;
    } else {
      els.shadowBanner.hidden = true;
    }
  }

  function renderQuickView(data) {
    renderHeader(data);
    els.quickList.innerHTML = '';
    const groups = data.groups || [];
    if (groups.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'sg-muted';
      empty.textContent = '暂无分组，请切换到「分组管理」创建或导入分组。';
      els.quickList.appendChild(empty);
    }

    for (const g of groups) {
      const card = document.createElement('div');
      card.className = `sg-group-row${g.enabled ? ' is-on' : ''}`;

      const main = document.createElement('div');
      main.className = 'sg-group-row-main';

      const check = document.createElement('span');
      check.className = 'sg-check';
      check.textContent = g.enabled ? '✓' : '';

      const titleWrap = document.createElement('div');
      titleWrap.className = 'sg-row-title';
      const nameSpan = document.createElement('span');
      nameSpan.className = 'sg-row-name';
      nameSpan.textContent = g.title;
      titleWrap.appendChild(nameSpan);
      if (g.isDefault) {
        const tag = document.createElement('span');
        tag.className = 'sg-tag-def';
        tag.textContent = '默认';
        titleWrap.appendChild(tag);
      }

      const meta = document.createElement('span');
      meta.className = 'sg-row-meta';
      meta.textContent = `${g.available}/${g.members}`;

      const expBtn = document.createElement('button');
      expBtn.type = 'button';
      expBtn.className = 'sg-expand-btn';
      expBtn.textContent = expandedGroups.has(g.id) ? '收起' : '详情';
      expBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (expandedGroups.has(g.id)) expandedGroups.delete(g.id);
        else expandedGroups.add(g.id);
        renderQuickView(stateData);
      });

      main.appendChild(check);
      main.appendChild(titleWrap);
      main.appendChild(meta);
      main.appendChild(expBtn);

      main.addEventListener('click', async () => {
        const nextEnabled = groups
          .filter((item) => (item.id === g.id ? !g.enabled : item.enabled))
          .map((item) => item.id);
        await applyEnabledGroups(nextEnabled);
      });

      card.appendChild(main);

      if (expandedGroups.has(g.id)) {
        const membersBox = document.createElement('div');
        membersBox.className = 'sg-row-members';
        for (const sk of (g.skills || [])) {
          const chip = document.createElement('span');
          chip.className = 'sg-mini-chip';
          chip.textContent = sk;
          membersBox.appendChild(chip);
        }
        card.appendChild(membersBox);
      }

      els.quickList.appendChild(card);
    }

    els.syncBadge.textContent = data.synced ? `已同步 ✓ (${data.stubCount})` : `待同步 (${data.stubCount}/${data.expectStubs})`;
    els.syncBadge.className = `sg-sync-dot${data.synced ? '' : ' pending'}`;
    els.tokenHint.textContent = data.savedTokens > 0
      ? `已省约 ${(data.savedTokens / 1000).toFixed(1)}k tok/轮`
      : '全部组已开启';
  }

  function buildGroupsPayload(mutator) {
    const groupsObj = {};
    for (const g of (catalogData.groups || [])) {
      groupsObj[g.id] = { prefixes: [...(g.prefixes || [])], skills: [...(g.skills || [])] };
    }
    let defaultsArr = [...(catalogData.defaults || [])];
    const extra = mutator ? mutator(groupsObj, defaultsArr) : null;
    if (extra && Array.isArray(extra.defaults)) defaultsArr = extra.defaults;
    return {
      groups: groupsObj,
      defaults: { enabled: defaultsArr },
      ...(extra?.renamedFromTo ? { renamedFromTo: extra.renamedFromTo } : {}),
    };
  }

  async function saveCatalogMutation(mutator, msg) {
    try {
      const payload = buildGroupsPayload(mutator);
      catalogData = await apiCall('/api/groups', 'POST', payload);
      stateData = catalogData;
      renderManageView(catalogData);
      if (msg) showToast(msg);
    } catch (err) {
      showToast(`保存失败: ${err.message}`, 4500);
    }
  }

  function renderSmartPreview() {
    if (!smartPreviewDraft || !Array.isArray(smartPreviewDraft.proposals) || smartPreviewDraft.proposals.length === 0) {
      els.smartPreview.hidden = true;
      els.smartPreview.innerHTML = '';
      return;
    }

    els.smartPreview.hidden = false;
    els.smartPreview.innerHTML = '';

    const head = document.createElement('div');
    head.className = 'sg-smart-head';

    const info = document.createElement('div');
    info.className = 'sg-smart-head-info';
    const title = document.createElement('div');
    title.className = 'sg-smart-title';
    title.textContent = `智能分组预览（待归类 ${smartPreviewDraft.totalAssigned} 个技能）`;
    const meta = document.createElement('div');
    meta.className = 'sg-muted';
    const totalTok = (smartPreviewDraft.tokenUsage?.input || 0) + (smartPreviewDraft.tokenUsage?.output || 0);
    const llmPart = smartPreviewDraft.usedLlm
      ? `模型: ${smartPreviewDraft.modelUsed || 'hydrogen'}${totalTok > 0 ? ` · 约 ${totalTok} tokens` : ''}`
      : '同包离线直连（0 模型额度消耗）';
    const skipPart = smartPreviewDraft.protectedSkipped?.length
      ? ` · 已保护保留: ${smartPreviewDraft.protectedSkipped.join(', ')}`
      : '';
    meta.textContent = `${llmPart}${skipPart} · 可改组名或取消勾选`;
    info.appendChild(title);
    info.appendChild(meta);

    const actions = document.createElement('div');
    actions.className = 'sg-smart-actions';
    const applyBtn = document.createElement('button');
    applyBtn.type = 'button';
    applyBtn.className = 'sg-btn sg-btn-primary sg-btn-sm';
    applyBtn.textContent = '确认应用';
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'sg-btn sg-btn-ghost sg-btn-sm';
    cancelBtn.textContent = '取消';
    cancelBtn.addEventListener('click', () => {
      smartPreviewDraft = null;
      renderSmartPreview();
    });
    applyBtn.addEventListener('click', async () => {
      // 合并同名目标组并仅提交用户保留勾选的技能
      const mergedMap = new Map();
      for (const row of smartPreviewDraft.proposals) {
        const targetGroup = String(row.targetGroup || '').trim();
        const checked = (row.skills || []).filter((s) => s.checked).map((s) => s.name);
        if (!targetGroup || checked.length === 0) continue;
        const arr = mergedMap.get(targetGroup) || [];
        for (const n of checked) {
          if (!arr.includes(n)) arr.push(n);
        }
        mergedMap.set(targetGroup, arr);
      }
      const proposals = [...mergedMap.entries()].map(([targetGroup, skills]) => ({ targetGroup, skills }));
      if (proposals.length === 0) {
        showToast('请至少勾选一个要归类的技能');
        return;
      }
      applyBtn.disabled = true;
      cancelBtn.disabled = true;
      applyBtn.textContent = '应用中…';
      try {
        const res = await apiCall('/api/smart-group-apply', 'POST', { proposals });
        smartPreviewDraft = null;
        renderSmartPreview();
        catalogData = res;
        stateData = res;
        renderManageView(catalogData);
        showToast(`已归入 ${res.applied?.assignedCount ?? 0} 个技能（新建 ${res.applied?.createdGroups?.length ?? 0} 个组，已在当前作用域开启）`);
      } catch (err) {
        showToast(`应用失败: ${err.message}`, 4500);
        applyBtn.disabled = false;
        cancelBtn.disabled = false;
        applyBtn.textContent = '确认应用';
      }
    });
    actions.appendChild(applyBtn);
    actions.appendChild(cancelBtn);
    head.appendChild(info);
    head.appendChild(actions);
    els.smartPreview.appendChild(head);

    const list = document.createElement('div');
    list.className = 'sg-smart-list';
    for (const row of smartPreviewDraft.proposals) {
      const box = document.createElement('div');
      box.className = 'sg-smart-row';

      const rHead = document.createElement('div');
      rHead.className = 'sg-smart-row-head';
      const nameInput = document.createElement('input');
      nameInput.type = 'text';
      nameInput.maxLength = 60;
      nameInput.className = 'sg-input sg-smart-name-input';
      nameInput.value = row.targetGroup;
      nameInput.addEventListener('input', () => {
        row.targetGroup = nameInput.value;
      });

      const badge = document.createElement('span');
      badge.className = `sg-smart-badge ${row.sourceType === 'package' ? 'pkg' : 'ai'}`;
      badge.textContent = `${row.isNewGroup ? '新组' : '并入已有组'} · ${row.reason}`;
      rHead.appendChild(nameInput);
      rHead.appendChild(badge);
      box.appendChild(rHead);

      const skillsWrap = document.createElement('div');
      skillsWrap.className = 'sg-smart-skills';
      for (const sk of row.skills) {
        const lbl = document.createElement('label');
        lbl.className = 'sg-smart-check-chip';
        lbl.title = sk.description || sk.name;
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = sk.checked !== false;
        cb.addEventListener('change', () => {
          sk.checked = cb.checked;
        });
        const nm = document.createElement('span');
        nm.className = 'sg-smart-chip-name';
        nm.textContent = sk.name;
        const srcTag = document.createElement('span');
        srcTag.className = 'sg-smart-chip-src';
        srcTag.textContent = sk.sourceType === 'package' ? (sk.originLabel || '同包') : 'AI';
        lbl.appendChild(cb);
        lbl.appendChild(nm);
        lbl.appendChild(srcTag);
        skillsWrap.appendChild(lbl);
      }
      box.appendChild(skillsWrap);
      list.appendChild(box);
    }
    els.smartPreview.appendChild(list);
  }

  function renderManageView(data) {
    renderHeader(data);
    const skillMap = new Map((data.skills || []).map((s) => [s.name, s]));
    const filterText = (els.defaultSearch.value || '').trim().toLowerCase();
    const ungrouped = (data.ungrouped || []).filter((name) => {
      if (!filterText) return true;
      const sk = skillMap.get(name);
      return name.toLowerCase().includes(filterText) || String(sk?.description || '').toLowerCase().includes(filterText);
    });

    els.defaultCount.textContent = `${(data.ungrouped || []).length} 个 · 永远对模型可见`;
    els.defaultList.innerHTML = '';
    for (const name of ungrouped) {
      const sk = skillMap.get(name);
      const item = document.createElement('div');
      item.className = 'sg-default-item';
      item.draggable = true;
      item.addEventListener('dragstart', () => { dragPayload = { skill: name, fromGroup: null }; });

      const n = document.createElement('div');
      n.className = 'sg-default-item-name';
      n.textContent = name;
      const d = document.createElement('div');
      d.className = 'sg-default-item-desc';
      d.textContent = sk?.description || '';
      item.appendChild(n);
      item.appendChild(d);
      els.defaultList.appendChild(item);
    }

    // 渲染右侧组卡片
    els.groupCards.innerHTML = '';
    for (const g of (data.groups || [])) {
      const card = document.createElement('div');
      card.className = 'sg-card';
      card.addEventListener('dragover', (e) => {
        e.preventDefault();
        card.classList.add('drag-over');
      });
      card.addEventListener('dragleave', () => card.classList.remove('drag-over'));
      card.addEventListener('drop', async (e) => {
        e.preventDefault();
        card.classList.remove('drag-over');
        if (!dragPayload || dragPayload.fromGroup === g.id) return;
        const { skill, fromGroup } = dragPayload;
        dragPayload = null;
        await saveCatalogMutation((groupsObj) => {
          if (fromGroup && groupsObj[fromGroup]) {
            groupsObj[fromGroup].skills = groupsObj[fromGroup].skills.filter((s) => s !== skill);
          }
          if (!groupsObj[g.id].skills.includes(skill)) {
            groupsObj[g.id].skills.push(skill);
          }
        }, `已将 ${skill} 移入「${g.title}」`);
      });

      // 卡片头部
      const head = document.createElement('div');
      head.className = 'sg-card-head';

      const titleInput = document.createElement('input');
      titleInput.className = 'sg-input sg-card-title-input';
      titleInput.value = g.title;
      titleInput.maxLength = 60;
      titleInput.addEventListener('change', async () => {
        const nextName = titleInput.value.trim();
        if (!nextName || nextName === g.id) {
          titleInput.value = g.title;
          return;
        }
        await saveCatalogMutation((groupsObj, defaultsArr) => {
          if (groupsObj[nextName]) {
            throw new Error(`组名「${nextName}」已存在`);
          }
          const copy = groupsObj[g.id];
          delete groupsObj[g.id];
          groupsObj[nextName] = copy;
          const nextDefaults = defaultsArr.map((d) => (d === g.id ? nextName : d));
          return { defaults: nextDefaults, renamedFromTo: { from: g.id, to: nextName } };
        }, `已重命名为「${nextName}」`);
      });

      const countSpan = document.createElement('span');
      countSpan.className = 'sg-muted';
      countSpan.textContent = `${g.available}/${g.members} (~${g.tokens} tok)`;

      const curToggle = document.createElement('button');
      curToggle.type = 'button';
      curToggle.className = 'sg-toggle-pill';
      curToggle.dataset.on = String(g.enabled);
      curToggle.textContent = g.enabled ? '当前已启用' : '当前已隐藏';
      curToggle.addEventListener('click', async () => {
        const nextEnabled = (data.groups || [])
          .filter((item) => (item.id === g.id ? !g.enabled : item.enabled))
          .map((item) => item.id);
        await applyEnabledGroups(nextEnabled, true);
      });

      const defToggle = document.createElement('button');
      defToggle.type = 'button';
      defToggle.className = 'sg-toggle-pill';
      defToggle.dataset.on = String(g.isDefault);
      defToggle.textContent = g.isDefault ? '默认启用 ✓' : '默认启用';
      defToggle.addEventListener('click', async () => {
        await saveCatalogMutation((_, defaultsArr) => {
          const nextDefaults = g.isDefault
            ? defaultsArr.filter((d) => d !== g.id)
            : [...defaultsArr, g.id];
          return { defaults: nextDefaults };
        });
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      const isConfirming = confirmDeleteGroup === g.id;
      delBtn.className = `sg-btn sg-btn-sm ${isConfirming ? 'sg-btn-danger' : 'sg-btn-ghost'}`;
      delBtn.textContent = isConfirming ? '确认删除' : '删除组';
      delBtn.addEventListener('click', async () => {
        if (confirmDeleteGroup !== g.id) {
          confirmDeleteGroup = g.id;
          renderManageView(catalogData);
          return;
        }
        confirmDeleteGroup = null;
        await saveCatalogMutation((groupsObj, defaultsArr) => {
          delete groupsObj[g.id];
          return { defaults: defaultsArr.filter((d) => d !== g.id) };
        }, `已删除分组「${g.title}」，成员已退回 Default`);
      });

      head.appendChild(titleInput);
      head.appendChild(countSpan);
      head.appendChild(curToggle);
      head.appendChild(defToggle);
      head.appendChild(delBtn);
      card.appendChild(head);

      // 前缀行
      const prefixRow = document.createElement('div');
      prefixRow.className = 'sg-card-row';
      const prefixLbl = document.createElement('span');
      prefixLbl.className = 'sg-muted';
      prefixLbl.textContent = '收编前缀:';
      const prefixInput = document.createElement('input');
      prefixInput.className = 'sg-input sg-prefix-input';
      prefixInput.placeholder = '如 ue-, unreal-（逗号分隔）';
      prefixInput.value = (g.prefixes || []).join(', ');
      prefixInput.addEventListener('change', async () => {
        const nextPrefixes = prefixInput.value.split(',').map((s) => s.trim()).filter(Boolean);
        await saveCatalogMutation((groupsObj) => {
          groupsObj[g.id].prefixes = nextPrefixes;
        }, `已更新「${g.title}」前缀`);
      });
      prefixRow.appendChild(prefixLbl);
      prefixRow.appendChild(prefixInput);
      card.appendChild(prefixRow);

      // 成员 Chips
      const chips = document.createElement('div');
      chips.className = 'sg-chips';
      for (const skName of (g.skills || [])) {
        const chip = document.createElement('span');
        chip.className = 'sg-chip';
        chip.draggable = true;
        chip.addEventListener('dragstart', () => { dragPayload = { skill: skName, fromGroup: g.id }; });
        const txt = document.createElement('span');
        txt.textContent = skName;
        const xBtn = document.createElement('button');
        xBtn.type = 'button';
        xBtn.className = 'sg-chip-x';
        xBtn.textContent = '×';
        xBtn.title = '移回 Default';
        xBtn.addEventListener('click', async () => {
          await saveCatalogMutation((groupsObj) => {
            groupsObj[g.id].skills = groupsObj[g.id].skills.filter((s) => s !== skName);
          });
        });
        chip.appendChild(txt);
        chip.appendChild(xBtn);
        chips.appendChild(chip);
      }

      const addBtn = document.createElement('button');
      addBtn.type = 'button';
      addBtn.className = 'sg-btn sg-btn-sm sg-btn-ghost';
      addBtn.textContent = openPickerGroup === g.id ? '收起选择' : '+ 添加 skill';
      addBtn.addEventListener('click', () => {
        openPickerGroup = openPickerGroup === g.id ? null : g.id;
        renderManageView(catalogData);
      });
      chips.appendChild(addBtn);
      card.appendChild(chips);

      // 添加 skill 选择器
      if (openPickerGroup === g.id) {
        const picker = document.createElement('div');
        picker.className = 'sg-picker';
        const pInput = document.createElement('input');
        pInput.className = 'sg-input';
        pInput.placeholder = '输入名称或描述筛选 Default 里的 skill…';
        const pList = document.createElement('div');
        pList.className = 'sg-picker-list';

        const renderPickerRows = () => {
          const q = pInput.value.trim().toLowerCase();
          pList.innerHTML = '';
          const candidates = (data.ungrouped || []).filter((n) => {
            if (!q) return true;
            const desc = String(skillMap.get(n)?.description || '').toLowerCase();
            return n.toLowerCase().includes(q) || desc.includes(q);
          });
          for (const cand of candidates.slice(0, 60)) {
            const row = document.createElement('button');
            row.type = 'button';
            row.className = 'sg-picker-row';
            const nSpan = document.createElement('span');
            nSpan.className = 'sg-picker-name';
            nSpan.textContent = cand;
            const dSpan = document.createElement('span');
            dSpan.className = 'sg-picker-desc';
            dSpan.textContent = skillMap.get(cand)?.description || '';
            row.appendChild(nSpan);
            row.appendChild(dSpan);
            row.addEventListener('click', async () => {
              await saveCatalogMutation((groupsObj) => {
                if (!groupsObj[g.id].skills.includes(cand)) groupsObj[g.id].skills.push(cand);
              });
            });
            pList.appendChild(row);
          }
          if (candidates.length === 0) {
            const none = document.createElement('div');
            none.className = 'sg-muted';
            none.textContent = 'Default 中暂无匹配项';
            pList.appendChild(none);
          }
        };
        pInput.addEventListener('input', renderPickerRows);
        renderPickerRows();
        picker.appendChild(pInput);
        picker.appendChild(pList);
        card.appendChild(picker);
      }

      els.groupCards.appendChild(card);
    }
  }

  async function loadState() {
    try {
      stateData = await apiCall('/api/state', 'GET');
      renderQuickView(stateData);
    } catch (err) {
      showToast(`读取状态失败: ${err.message}`, 4500);
    }
  }

  async function loadCatalog() {
    try {
      catalogData = await apiCall('/api/catalog', 'GET');
      stateData = catalogData;
      renderManageView(catalogData);
    } catch (err) {
      showToast(`读取目录失败: ${err.message}`, 4500);
    }
  }

  async function applyEnabledGroups(nextEnabled, isManageView = false, persistDefault = false) {
    try {
      const res = await apiCall('/api/set', 'POST', {
        enabled: nextEnabled,
        persistAsWorkspaceDefault: persistDefault,
      });
      stateData = res.state || res;
      if (isManageView) {
        await loadCatalog();
      } else {
        renderQuickView(stateData);
      }
      showToast(persistDefault ? '已保存为当前作用域默认并对齐占位（下一条消息生效）' : '已切换技能组并对齐占位（下一条消息生效）');
    } catch (err) {
      showToast(`切换失败: ${err.message}`, 4500);
    }
  }

  async function triggerAutoGroup(mode, label) {
    try {
      catalogData = await apiCall('/api/auto-group', 'POST', { mode });
      stateData = catalogData;
      if (activeTab === 'manage') renderManageView(catalogData);
      else renderQuickView(stateData);
      showToast(`已完成：${label}`);
    } catch (err) {
      showToast(`${label}失败: ${err.message}`, 4500);
    }
  }

  // 事件绑定
  els.tabQuick.addEventListener('click', () => setActiveTab('quick'));
  els.tabManage.addEventListener('click', () => setActiveTab('manage'));
  els.refreshBtn.addEventListener('click', () => (activeTab === 'manage' ? loadCatalog() : loadState()));
  els.scopeSelect.addEventListener('change', () => (activeTab === 'manage' ? loadCatalog() : loadState()));

  els.saveWsDefaultBtn.addEventListener('click', async () => {
    if (!stateData) return;
    const enabled = (stateData.groups || []).filter((g) => g.enabled).map((g) => g.id);
    await applyEnabledGroups(enabled, activeTab === 'manage', true);
  });

  els.unhideGlobalBtn.addEventListener('click', async () => {
    if (!stateData) return;
    const enabled = (stateData.groups || []).filter((g) => g.enabled).map((g) => g.id);
    try {
      stateData = await apiCall('/api/unhide-global', 'POST', { groupIds: enabled });
      if (activeTab === 'manage') await loadCatalog();
      else renderQuickView(stateData);
      showToast('已在全局模式放行当前工作区启用的技能组');
    } catch (err) {
      showToast(`放行失败: ${err.message}`, 4500);
    }
  });

  els.allOnBtn.addEventListener('click', async () => {
    if (!stateData) return;
    await applyEnabledGroups((stateData.groups || []).map((g) => g.id));
  });

  els.resetDefaultsBtn.addEventListener('click', async () => {
    if (!stateData) return;
    await applyEnabledGroups(stateData.defaults || []);
  });

  els.rescanQuickBtn.addEventListener('click', () => triggerAutoGroup('rescan-prefixes', '按前缀收编'));
  els.scanBtn.addEventListener('click', () => loadCatalog());
  els.defaultSearch.addEventListener('input', () => catalogData && renderManageView(catalogData));

  els.createGroupBtn.addEventListener('click', async () => {
    const name = els.newGroupInput.value.trim();
    if (!name || !catalogData) return;
    await saveCatalogMutation((groupsObj) => {
      if (groupsObj[name]) throw new Error(`组名「${name}」已存在`);
      groupsObj[name] = { prefixes: [], skills: [] };
    }, `已创建分组「${name}」`);
    els.newGroupInput.value = '';
  });

  els.smartGroupBtn.addEventListener('click', async () => {
    els.smartGroupBtn.disabled = true;
    const prevText = els.smartGroupBtn.textContent;
    els.smartGroupBtn.textContent = '智能分析中…';
    try {
      const plan = await apiCall('/api/smart-group-preview', 'POST', {});
      if (!plan.proposals || plan.proposals.length === 0) {
        smartPreviewDraft = null;
        renderSmartPreview();
        showToast('当前 Default 中没有可归组的技能（skill-groups 默认保留在未归组）');
      } else {
        smartPreviewDraft = {
          ...plan,
          proposals: plan.proposals.map((p) => ({
            ...p,
            skills: (p.skills || []).map((s) => ({ ...s, checked: true })),
          })),
        };
        renderSmartPreview();
      }
    } catch (err) {
      showToast(`智能分析失败: ${err.message}`, 4500);
    } finally {
      els.smartGroupBtn.disabled = false;
      els.smartGroupBtn.textContent = prevText;
    }
  });

  els.autoPrefixFamilyBtn.addEventListener('click', () => triggerAutoGroup('prefix-family', '自动分组(前缀族)'));
  els.autoSourceBtn.addEventListener('click', () => triggerAutoGroup('source', '按来源分组'));
  els.autoRescanBtn.addEventListener('click', () => triggerAutoGroup('rescan-prefixes', '按前缀收编'));
  els.importDshBtn.addEventListener('click', () => triggerAutoGroup('import-dsh', '从 DSH 同步分组'));

  // 拖回 Default 区域 = 从原组移出
  els.defaultDropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    els.defaultDropzone.classList.add('drag-over');
  });
  els.defaultDropzone.addEventListener('dragleave', () => els.defaultDropzone.classList.remove('drag-over'));
  els.defaultDropzone.addEventListener('drop', async (e) => {
    e.preventDefault();
    els.defaultDropzone.classList.remove('drag-over');
    if (!dragPayload || !dragPayload.fromGroup) return;
    const { skill, fromGroup } = dragPayload;
    dragPayload = null;
    await saveCatalogMutation((groupsObj) => {
      if (groupsObj[fromGroup]) {
        groupsObj[fromGroup].skills = groupsObj[fromGroup].skills.filter((s) => s !== skill);
      }
    }, `已将 ${skill} 移回 Default`);
  });

  setActiveTab(initialMode);
})();
