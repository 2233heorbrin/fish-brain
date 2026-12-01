/* 鱼的脑 · 记忆工作台视图（正式插件）
 * 默认只读：数据来源 /api/fish-brain/events-projection 的 memory region，契约不变。
 * 可选本地：当 /api/fish-brain/memory/capabilities 返回 enabled 且宿主给出可信空间时，
 * 用户可在空间浮层明确选择本地项目空间；此时列表/详情/来源/历史/保存/纠错走新 memory API。
 * 两种数据源不混查；浏览器不自报身份提权，可信 caller 由宿主 resolveTrustedCaller 解析。
 * 不把演示条目当用户记忆：只读模式列表完全来自真实投影，无内置示例数据。 */
(function () {
  'use strict'
  var ENDPOINT = '/api/fish-brain/events-projection'
  var SCHEMA = 'fish-brain-events-projection-v1'
  var MEM_BASE = '/api/fish-brain/memory'
  // 来源性质（sourceKind）与内容类型（contentType）是两套不同维度，不混用。
  var SOURCE_KIND_LABEL = {
    user_stated: '用户明确表达',
    system_extracted: '系统提炼',
    model_inferred: '模型推断'
  }

  var $ = function (id) { return document.getElementById(id) }
  var app = $('app')
  var mem = $('mem')
  if (!app || !mem) return

  var S = {
    view: 'brain',
    source: 'readonly', // readonly | local
    nodes: [],
    binding: null,
    sel: null,
    query: '',
    time: 'all',
    kind: 'all',
    status: 'all',
    person: 'all',  // 稳定 personId；'all' 表示不筛选
    topic: 'all',   // 规范化主题标签；'all' 表示不筛选
    people: [],     // /people 返回的空间内人物（{personId,displayName,count}）
    topics: [],     // /topics 返回的空间内主题（{label,count}）
    facets: { people: [], topics: [] },
    sessionId: null, // 父窗口通过 postMessage 注入的当前会话 id
    lastQueryVia: null, // post | get+fallback，验收探针可观察
    loadState: 'idle', // idle | loading | ok | empty | nomatch | error | conflict | unbound
    errorMessage: '',
    detailOpen: false,
    memEnabled: false,
    capabilities: null,   // /capabilities 完整响应；session.messagePreview 决定是否显示来源消息选择
    sessionContext: null, // /session/context 解析出的宿主会话身份（sessionId/sessionCreatedAt/isSeeded…）
    bindingFacts: null,   // /session/context.binding 解析出的服务端绑定事实，不取当前查看范围
    bindingRevision: null,// GET /revision 取到的当前 registry revision，绑定写操作的 expectedRevision
    bindingCreatedAt: null,// 最近一次 bind/rebind 返回的 binding.createdAt，供 rebind/unbind 的 expectedCreatedAt
    viewMode: 'manage',   // manage（可写） | view（space-view 只读浏览，走 /view/*）
    drawerPage: 'manage', // manage（记忆管理） | switch（同一抽屉内的更换记忆插件查看页）
    reqEpoch: 0,          // 请求代际号：会话/范围切换或新请求发起时递增，迟到响应不得覆盖新状态
    msgPreview: { beforeSeq: null, nextBeforeSeq: null, hasMore: false, messages: [], loading: false },
    selectedMessage: null,// 用户在来源消息选择器中选中的一条（{seq,messageId,role,time,excerpt}）
    distill: {            // 待确认候选：与正式记忆分开展示，确认前不参与回答
      status: null,       // /distill/status 的 status 对象（来源/模型适配器可用性）
      candidates: [],     // 当前空间的 pending 候选
      loadState: 'idle',  // idle | loading | ok | empty | error
      error: '',
      selectedId: null,
      seq: 0              // 候选列表局部序号，防止两次候选读取互相覆盖
    },
    spaces: [],
    spaceId: null,
    spaceName: ''
  }

  // 统一带会话上下文的请求：宿主注入的 sessionId 只通过 HTTP 头传递；
  // 浏览器里出现的身份字段一律不参与授权。
  function memFetch(url, opts) {
    var init = opts || {}
    var headers = {}
    if (init.headers) Object.keys(init.headers).forEach(function (k) { headers[k] = init.headers[k] })
    if (S.sessionId) headers['x-dsh-session-id'] = S.sessionId
    return fetch(url, Object.assign({}, init, { headers: headers }))
  }

  // 请求代际号：会话切换、范围切换、每次本地加载都递增；迟到响应若代际落后必须丢弃。
  // 这是真实网络乱序保护，不依赖 VM 里的 epoch 断言。
  function bumpEpoch() { S.reqEpoch += 1; return S.reqEpoch }

  function normalizeTopic(value) {
    return String(value || '').trim().replace(/^#+/, '').replace(/\s+/g, ' ').toLocaleLowerCase()
  }

  // 主路径按契约 POST /query（body 带 personIds/topics 数组，服务端精确筛选）。
  // 当前 adapter 仅注册 GET /query 时回退为标量服务端筛选 + personId/topic 精确相等兜底；
  // 兜底不是文本模糊匹配，只按稳定 ID / 规范化标签相等过滤。
  async function queryRemote(body) {
    try {
      var resp = await memFetch(MEM_BASE + '/query', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
      })
      if (resp.ok) {
        var data = await resp.json()
        if (data && data.ok === true) {
          S.lastQueryVia = 'post'
          return { data: data, via: 'post' }
        }
      }
    } catch (_) { /* 回退到 GET */ }
    var q = new URLSearchParams({ spaceId: body.spaceId })
    if (body.query) q.set('query', body.query)
    if (body.kind && body.kind !== 'all') q.set('kind', body.kind)
    if (body.status && body.status !== 'all') q.set('status', body.status)
    if (body.time && body.time !== 'all') q.set('time', body.time)
    var r2 = await memFetch(MEM_BASE + '/query?' + q.toString(), { cache: 'no-store' })
    var d2 = await r2.json()
    if (!d2 || d2.ok !== true) throw new Error(d2 && d2.message ? d2.message : 'HTTP ' + r2.status)
    var ids = body.personIds && body.personIds.length ? body.personIds.map(String) : null
    var labels = body.topics && body.topics.length ? body.topics.map(normalizeTopic) : null
    if (ids || labels) {
      d2.items = (d2.items || []).filter(function (row) {
        var m = row.memory || {}
        if (ids && !(m.peopleRefs || []).some(function (ref) { return ids.indexOf(String(ref.personId)) !== -1 })) return false
        if (labels && !(m.topics || []).some(function (label) { return labels.indexOf(normalizeTopic(label)) !== -1 })) return false
        return true
      })
    }
    S.lastQueryVia = 'get+fallback'
    return { data: d2, via: 'get+fallback' }
  }

  function el(tag, cls, text) {
    var n = document.createElement(tag)
    if (cls) n.className = cls
    if (text !== undefined && text !== null) n.textContent = String(text)
    return n
  }
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild) }
  function fmtTime(iso) {
    if (!iso) return '—'
    var d = new Date(iso)
    if (isNaN(d.getTime())) return String(iso)
    try {
      return new Intl.DateTimeFormat('zh-CN', {
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', hour12: false
      }).format(d)
    } catch (_) { return String(iso) }
  }
  function safeRef(ref) {
    if (!ref) return '—'
    var parts = String(ref).replace(/\\/g, '/').split('/').filter(Boolean)
    return parts.slice(-2).join('/') || String(ref)
  }
  function firstLine(s) {
    return String(s || '').split('\n').find(function (x) { return x.trim() }) || ''
  }
  function originLabel(type) {
    return SOURCE_KIND_LABEL[type] || (type ? String(type) : '未知')
  }
  function adapterLabel(value) {
    if (value === undefined || value === null || value === '') return '未知'
    if (typeof value === 'object') {
      if (value.name) return String(value.name)
      if (value.adapter) return String(value.adapter)
      if (value.type) return String(value.type)
      return '已配置'
    }
    return String(value)
  }
  function distillStatusText() {
    var st = S.distill.status
    if (!st) return '适配器状态未获取'
    var a = st.adapters || {}
    return '来源=' + adapterLabel(a.source) + ' · 模型=' + adapterLabel(a.model) + (st.available === true ? ' · 可用' : ' · 当前不可用')
  }
  function distillPendingCount() {
    return S.distill.candidates.filter(function (c) { return c && c.status === 'pending' }).length
  }
  function refreshDrawerIfOpen() {
    var dw = $('memDrawer')
    if (dw && dw.hidden === false) renderDrawer()
  }

  // ---------- 视图切换 ----------
  function setView(view, opts) {
    if (view !== 'brain' && view !== 'memory') view = 'brain'
    S.view = view
    Array.prototype.forEach.call(app.querySelectorAll('.app-tab'), function (t) {
      var on = t.getAttribute('data-view') === view
      t.classList.toggle('is-on', on)
      t.setAttribute('aria-selected', on ? 'true' : 'false')
    })
    Array.prototype.forEach.call(app.querySelectorAll('.app-view'), function (v) {
      v.classList.toggle('is-on', v.getAttribute('data-view') === view)
    })
    if (view === 'memory') {
      if (S.loadState === 'idle' || S.loadState === 'error') load()
      else renderAll()
    } else {
      try { window.dispatchEvent(new Event('resize')) } catch (_) {}
    }
    if (!(opts && opts.silent) && history.replaceState) {
      try { history.replaceState(null, '', '?view=' + view) } catch (_) {}
    }
  }

  // ---------- 能力探测（本地核心默认关闭） ----------
  async function probeCapabilities() {
    try {
      var resp = await fetch(MEM_BASE + '/capabilities', { cache: 'no-store' })
      if (!resp.ok) return
      var cap = await resp.json()
      S.capabilities = cap || null
      S.memEnabled = !!(cap && cap.enabled)
      if (S.memEnabled) {
        await loadSpaces()
        await Promise.all([loadSessionContext(), loadRevision()])
      }
    } catch (_) { S.memEnabled = false }
  }

  async function loadSpaces() {
    try {
      var resp = await fetch(MEM_BASE + '/spaces', { cache: 'no-store' })
      var data = await resp.json()
      if (data && data.ok && Array.isArray(data.spaces)) S.spaces = data.spaces
      else S.spaces = []
    } catch (_) { S.spaces = [] }
  }

  // 会话上下文来自 /session/context：只返回宿主已授权的会话身份与服务端绑定事实。
  // binding.status=active/unbound/none 由服务端判定；浏览器当前查看范围不冒充绑定目标。
  async function loadSessionContext() {
    var epoch = S.reqEpoch
    try {
      var resp = await memFetch(MEM_BASE + '/session/context', { cache: 'no-store' })
      var data = await resp.json()
      if (epoch !== S.reqEpoch) return
      S.sessionContext = (data && data.ok && data.session) ? data.session : null
      S.bindingFacts = (data && data.ok && data.binding) ? data.binding : null
    } catch (_) {
      if (epoch === S.reqEpoch) {
        S.sessionContext = null
        S.bindingFacts = null
      }
    }
  }

  // 绑定写操作的 expectedRevision 必须先取当前值；冲突时给出可读提示并刷新。
  async function loadRevision() {
    var epoch = S.reqEpoch
    try {
      var resp = await memFetch(MEM_BASE + '/revision', { cache: 'no-store' })
      var data = await resp.json()
      if (epoch !== S.reqEpoch) return
      if (data && data.ok) S.bindingRevision = data.revision
    } catch (_) { /* 保留上一次已知值 */ }
  }

  // 宿主是否支持从当前会话按需拉消息：由 capabilities.session.messagePreview 决定。
  function messagePreviewEnabled() {
    return !!(S.capabilities && S.capabilities.session && S.capabilities.session.messagePreview)
  }

  function chooseSource(source, spaceId, spaceName, opts) {
    // 范围切换：递增代际号，使仍在路上的旧请求响应全部作废。
    bumpEpoch()
    S.source = source
    S.spaceId = spaceId || null
    S.spaceName = spaceName || ''
    S.sel = null
    S.loadState = 'idle'
    S.selectedMessage = null
    S.msgPreview = { beforeSeq: null, nextBeforeSeq: null, hasMore: false, messages: [], loading: false }
    S.distill.candidates = []
    S.distill.status = null
    S.distill.loadState = 'idle'
    S.distill.error = ''
    S.distill.selectedId = null
    // view：space-view 只读浏览；manage：可写管理。切到非本地空间时回到管理态。
    S.viewMode = (source === 'local' && opts && opts.view) ? 'view' : 'manage'
    $('memSpacePop').hidden = true
    $('memSpace').setAttribute('aria-expanded', 'false')
    updateSourceButton()
    load()
    if (S.source === 'local' && S.spaceId) loadDistillData()
  }
  // 进入/退出 space-view 只读浏览（沿用本地空间选择，不改数据源区分）。
  function setViewMode(mode) {
    if (S.source !== 'local') { toast('请先选择一个本地项目空间'); return }
    S.viewMode = (mode === 'view') ? 'view' : 'manage'
    S.sel = null
    S.distill.selectedId = null
    bumpEpoch()
    updateSourceButton()
    renderAll()
    load()
    if (S.spaceId) loadDistillData()
  }
  function updateSourceButton() {
    var b = $('memSpace')
    var search = $('memSearch')
    var badge = document.querySelector('.app-ro')
    var isView = (S.source === 'local' && S.viewMode === 'view')
    if (S.source === 'local') {
      b.textContent = '当前范围：' + (S.spaceName || '本地空间') + (isView ? ' · 只读浏览 ▾' : ' · 切换 ▾')
      if (search) { search.placeholder = isView ? '浏览本地空间记忆（只读）…' : '搜索本地空间记忆…'; search.setAttribute('aria-label', isView ? '浏览本地空间记忆（只读）' : '搜索本地空间记忆') }
      if (badge) {
        badge.textContent = isView ? '查看模式 · 只读' : '本地核心 · 可写'
        badge.classList.toggle('is-local', !isView)
        badge.classList.toggle('is-view', isView)
      }
      if ($('memPerson')) $('memPerson').disabled = false
      if ($('memTopic')) $('memTopic').disabled = false
    } else {
      b.textContent = '当前范围：只读投影 · 切换 ▾'
      if (search) { search.placeholder = '搜索只读投影记忆…'; search.setAttribute('aria-label', '搜索只读投影记忆') }
      if (badge) { badge.textContent = '只读投影'; badge.classList.remove('is-local'); badge.classList.remove('is-view') }
      if ($('memPerson')) $('memPerson').disabled = true
      if ($('memTopic')) $('memTopic').disabled = true
    }
  }

  // ---------- 数据加载 ----------
  async function load() {
    if (S.source === 'local') return loadLocal()
    S.loadState = 'loading'
    renderList()
    try {
      var resp = await fetch(ENDPOINT, { cache: 'no-store' })
      if (!resp.ok) throw new Error('HTTP ' + resp.status)
      var data = await resp.json()
      if (!data || data.schema !== SCHEMA) throw new Error('schema mismatch')
      if (data.interface && data.interface.readOnly === false) {
        S.loadState = 'conflict'
        renderAll()
        return
      }
      var region = (data.regions || []).find(function (r) { return r.id === 'memory' })
      var nodes = region && Array.isArray(region.nodes) ? region.nodes : []
      S.nodes = nodes.slice()
      S.binding = data.binding || null
      var kinds = {}, statuses = {}
      S.nodes.forEach(function (n) {
        if (n.kind) kinds[n.kind] = 1
        if (n.status) statuses[n.status] = 1
      })
      fillSelect($('memKind'), Object.keys(kinds), '全部类型')
      fillSelect($('memStatus'), Object.keys(statuses), '全部状态')
      S.loadState = S.nodes.length ? 'ok' : 'empty'
      if (S.nodes.length && S.nodes.every(function (n) { return !n.summaryZh })) {
        S.loadState = 'conflict'
      }
    } catch (err) {
      S.loadState = 'error'
      S.errorMessage = String(err && err.message ? err.message : err)
    }
    renderAll()
  }

  // space-view 只读浏览：走 GET /view/list（scope=space-view），从不写。
  // 复用与 /query 相同的筛选语义，但只接受 GET 只读路由。
  async function viewQuery(body) {
    var q = new URLSearchParams({ spaceId: body.spaceId })
    if (body.query) q.set('query', body.query)
    if (body.kind && body.kind !== 'all') q.set('kind', body.kind)
    if (body.status && body.status !== 'all') q.set('status', body.status)
    if (body.time && body.time !== 'all') q.set('time', body.time)
    if (body.personIds && body.personIds.length) q.set('personIds', body.personIds.join(','))
    if (body.topics && body.topics.length) q.set('topics', body.topics.join(','))
    var resp = await memFetch(MEM_BASE + '/view/list?' + q.toString(), { cache: 'no-store' })
    var data = await resp.json()
    if (!data || data.ok !== true) throw new Error(data && data.code ? data.code + ': ' + (data.message || '') : 'HTTP ' + resp.status)
    S.lastQueryVia = 'view'
    return { data: data, via: 'view' }
  }

  // 把 memory API 行映射为渲染器使用的 node 形状；本地模式展示真实正文。
  function localNode(row) {
    var m = row.memory || {}, s = row.source || {}
    return {
      id: m.memoryId,
      titleZh: m.title || '未命名记忆',
      summaryZh: m.body || '',
      kind: m.sourceKind || '—',
      status: m.status || 'active',
      at: m.formedAt || m.createdAt,
      sourceRef: s.sourceId || m.sourceId,
      sourceSha256: s.contentHash || m.sourceHash,
      privacyClass: 'local',
      relationRefs: [],
      _m: m,
      _s: s
    }
  }

  // 人物/主题下拉来自真实 /people /topics：personId 是稳定标识，displayName 只用于显示；
  // 同名不同人按不同 personId 保留为不同条目，不按名字合并。
  async function loadRefOptions(epoch) {
    if (epoch === undefined) epoch = S.reqEpoch
    var q = new URLSearchParams({ spaceId: S.spaceId })
    var peopleData = { ok: false, people: [] }
    var topicsData = { ok: false, topics: [] }
    try { peopleData = await (await memFetch(MEM_BASE + '/people?' + q.toString(), { cache: 'no-store' })).json() } catch (_) {}
    if (epoch !== S.reqEpoch) return
    try { topicsData = await (await memFetch(MEM_BASE + '/topics?' + q.toString(), { cache: 'no-store' })).json() } catch (_) {}
    if (epoch !== S.reqEpoch) return
    var seen = {}
    S.people = (peopleData.people || []).map(function (p) {
      var id = String(p.personId || p.person_id || '')
      return {
        personId: id,
        displayName: String(p.displayName || p.display_name || id),
        count: Number(p.count || 0),
        revision: Number(p.revision || p.rev || 0) || 0
      }
    }).filter(function (p) {
      if (!p.personId || seen[p.personId]) return false
      seen[p.personId] = 1
      return true
    })
    var topicSeen = {}
    S.topics = (topicsData.topics || []).map(function (t) {
      if (typeof t === 'string') return { label: String(t), count: 0 }
      return { label: String(t.label || ''), count: Number(t.count || 0) }
    }).filter(function (t) {
      var key = normalizeTopic(t.label)
      if (!t.label || topicSeen[key]) return false
      topicSeen[key] = 1
      return true
    })
    fillRefSelect($('memPerson'), S.people.map(function (p) {
      return { value: p.personId, label: p.displayName, count: p.count }
    }), '全部人物')
    fillRefSelect($('memTopic'), S.topics.map(function (t) {
      return { value: t.label, label: t.label, count: t.count }
    }), '全部主题')
    if ($('memPerson')) $('memPerson').value = S.person
    if ($('memTopic')) $('memTopic').value = S.topic
  }

  async function loadLocal() {
    if (!S.spaceId) { S.loadState = 'unbound'; renderAll(); return }
    var epoch = bumpEpoch()
    S.loadState = 'loading'
    renderList()
    try {
      var body = { spaceId: S.spaceId }
      if (S.query) body.query = S.query
      if (S.kind !== 'all') body.kind = S.kind
      if (S.status !== 'all') body.status = S.status
      if (S.time !== 'all') body.time = S.time
      if (S.person !== 'all') body.personIds = [S.person]
      if (S.topic !== 'all') body.topics = [S.topic]
      // view 模式只读：走 /view/list；其余走管理 /query。两条路径都不在浏览器自报身份。
      var result = (S.viewMode === 'view') ? await viewQuery(body) : await queryRemote(body)
      if (epoch !== S.reqEpoch) return
      var data = result.data
      S.nodes = (data.items || []).map(localNode)
      S.facets = data.facets || { people: [], topics: [] }
      S.binding = null
      var kinds = {}, statuses = {}
      S.nodes.forEach(function (n) { if (n.kind) kinds[n.kind] = 1; if (n.status) statuses[n.status] = 1 })
      fillSelect($('memKind'), Object.keys(kinds), '全部类型')
      fillSelect($('memStatus'), Object.keys(statuses), '全部状态')
      await loadRefOptions(epoch)
      if (epoch !== S.reqEpoch) return
      S.loadState = S.nodes.length ? 'ok' : 'empty'
    } catch (err) {
      if (epoch !== S.reqEpoch) return
      S.loadState = 'error'
      S.errorMessage = String(err && err.message ? err.message : err)
    }
    if (epoch !== S.reqEpoch) return
    renderAll()
  }

  function fillSelect(sel, values, allLabel) {
    if (!sel) return
    clear(sel)
    sel.appendChild(el('option', '', allLabel)); sel.firstChild.value = 'all'
    values.sort().forEach(function (v) {
      var o = el('option', '', v); o.value = v; sel.appendChild(o)
    })
  }

  function fillRefSelect(sel, values, allLabel) {
    if (!sel) return
    clear(sel)
    var first = el('option', '', allLabel); first.value = 'all'; sel.appendChild(first)
    values.forEach(function (v) {
      var o = el('option', '', v.label + (v.count ? '（' + v.count + '）' : ''))
      o.value = v.value
      sel.appendChild(o)
    })
    sel.disabled = false
  }

  // ---------- 筛选 ----------
  function withinTime(iso, range) {
    if (range === 'all') return true
    if (!iso) return false
    var t = new Date(iso).getTime()
    if (isNaN(t)) return false
    var span = range === 'h1' ? 3600e3 : range === 'd1' ? 86400e3 : range === 'd7' ? 7 * 86400e3 : 0
    return span ? (Date.now() - t) <= span && t <= Date.now() + 60000 : true
  }
  function visibleNodes() {
    // 本地模式的筛选（含 personId/topic 精确筛选）由服务端 /query 执行；
    // 前端只使用返回的 items，不再做文本匹配或重复过滤。
    if (S.source === 'local') return S.nodes.slice()
    var q = S.query.trim().toLowerCase()
    return S.nodes.filter(function (n) {
      if (q && (firstLine(n.titleZh) + ' ' + (n.summaryZh || '')).toLowerCase().indexOf(q) === -1) return false
      if (S.time !== 'all' && !withinTime(n.at, S.time)) return false
      if (S.kind !== 'all' && n.kind !== S.kind) return false
      if (S.status !== 'all' && n.status !== S.status) return false
      return true
    })
  }

  // ---------- 渲染 ----------
  function renderAll() { renderFooter(); renderList(); renderDetail(); updateAddBtn(); refreshDrawerIfOpen() }

  function renderFooter() {
    var b = S.binding
    if (S.source === 'local') {
      $('memFootText').textContent = '来源：内置本地核心（' + (S.spaceName || S.spaceId || '本地空间') + ' · SQLite 事务）　｜　合成/本地项目数据　｜　待确认候选：' + distillPendingCount()
      return
    }
    var text = '来源：只读投影（events-projection · 脱敏摘要）　｜　自主记忆核心：未接入'
    if (b && (b.profile || b.port)) text = '来源：只读投影 · ' + (b.profile || '') + (b.port ? ' @' + b.port : '') + '（脱敏摘要）　｜　自主记忆核心：未接入'
    $('memFootText').textContent = text
  }

  function renderList() {
    var host = $('memList')
    clear(host)
    if (S.loadState === 'loading') {
      host.appendChild(stateBlock('正在读取记忆…', S.source === 'local' ? '从本地核心空间加载。' : '从只读投影加载记忆条目。'))
      return
    }
    if (S.loadState === 'error') {
      host.appendChild(stateBlock('读取失败', '无法加载记忆：' + (S.errorMessage || '未知错误') + '。未显示任何演示数据。', 'is-error'))
      return
    }
    if (S.loadState === 'conflict') {
      host.appendChild(stateBlock('投影不完整', '只读投影缺少可展示的记忆摘要，未冒称完整内容。请稍后重试。', 'is-warn'))
      return
    }
    if (S.loadState === 'unbound') {
      host.appendChild(stateBlock('空间未绑定', '当前调用者没有可信的空间上下文；浏览器自报身份不授予访问权限。请在已认证管理面明确选择空间。', 'is-warn'))
      return
    }
    if (S.loadState === 'empty') {
      host.appendChild(stateBlock('暂无记忆', S.source === 'local' ? '当前本地空间尚无记忆，可通过「保存记忆」新增。' : '当前只读后端没有处于 active 的记忆条目。本页不会用演示数据填充。'))
      return
    }
    var list = visibleNodes()
    if (!list.length) {
      host.appendChild(stateBlock('无匹配记忆', '当前范围内没有符合筛选条件的记忆。可调整搜索或筛选条件。'))
      return
    }
    list.forEach(function (n) {
      var b = el('button', 'mem-item' + (S.sel === n.id ? ' is-on' : ''))
      b.type = 'button'
      b.appendChild(el('span', 'mem-item-title', firstLine(n.titleZh) || '未命名记忆'))
      b.appendChild(el('span', 'mem-item-sum', n.summaryZh || '（无摘要）'))
      var meta = el('span', 'mem-item-meta')
      if (n.kind) meta.appendChild(el('span', 'mem-tag', n.kind))
      if (n.status) {
        meta.appendChild(el('span', 'mem-tag status ' + (n.status === 'active' ? 'status-active' : 'status-other'), n.status))
      }
      meta.appendChild(el('span', 'sep', '·'))
      meta.appendChild(el('span', '', fmtTime(n.at)))
      b.appendChild(meta)
      b.addEventListener('click', function () { select(n.id) })
      host.appendChild(b)
    })
  }

  function stateBlock(title, desc, cls) {
    var box = el('div', 'mem-state' + (cls ? ' ' + cls : ''))
    box.appendChild(el('h3', '', title))
    box.appendChild(el('p', '', desc))
    return box
  }

  function select(id) {
    S.sel = id
    S.distill.selectedId = null
    S.detailOpen = true
    $('memBody').classList.add('show-detail')
    renderList()
    renderDetail()
  }

  function currentNode() {
    return S.nodes.find(function (n) { return n.id === S.sel }) || null
  }

  function renderDetail() {
    var host = $('memDetail')
    clear(host)
    if (S.distill.selectedId) { renderDistillDetail(host); return }
    var n = currentNode()
    if (!n) {
      var e = el('div', 'd-empty')
      e.appendChild(el('h3', '', '选择一条记忆查看详情'))
      e.appendChild(el('p', '', S.source === 'local' ? '本地空间展示真实正文、来源与修改历史。' : '详情来自只读投影的脱敏摘要；原文正文、来源定位与纠错写入当前均未接入。'))
      host.appendChild(e)
      return
    }
    var h = el('div', 'd-h')
    h.appendChild(el('h2', '', firstLine(n.titleZh) || '未命名记忆'))
    if (n.kind) h.appendChild(el('span', 'd-kind', n.kind))
    host.appendChild(h)

    var sec = el('div', 'd-sec')
    sec.appendChild(el('h5', '', S.source === 'local' ? '正文' : '摘要（脱敏）'))
    sec.appendChild(el('div', 'd-summary' + (n.summaryZh ? '' : ' is-missing'), n.summaryZh || (S.source === 'local' ? '正文为空' : '只读投影未提供摘要；原文正文不返回。')))
    host.appendChild(sec)

    var meta = el('div', 'd-sec')
    meta.appendChild(el('h5', '', '属性'))
    // 来源性质与内容类型是两套维度：前者来自 sourceKind，后者来自 contentType。
    // 只读投影未提供这两字段时如实标未知，不把来源性质冒充记忆类型。
    meta.appendChild(kv('来源性质', SOURCE_KIND_LABEL[n.kind] || (n.kind && n.kind !== '—' ? n.kind : '未知')))
    meta.appendChild(kv('内容类型', (n._m && n._m.contentType) || '未知'))
    meta.appendChild(kv('状态', n.status || '—'))
    meta.appendChild(kv('记录时间', fmtTime(n.at), true))
    meta.appendChild(kv('来源', safeRef(n.sourceRef), true))
    if (n.sourceSha256) meta.appendChild(kv('来源指纹', String(n.sourceSha256).slice(0, 12), true))
    if (n._m) {
      meta.appendChild(kv('保留策略', n._m.retention || '—'))
      meta.appendChild(kv('参与回答', n._m.participateInAnswers ? '是' : '否'))
      meta.appendChild(kv('当前版本', 'r' + (n._m.revision || 1)))
    } else {
      meta.appendChild(kv('隐私级别', n.privacyClass || 'redacted'))
    }
    host.appendChild(meta)

    var src = el('div', 'd-sec')
    src.appendChild(el('h5', '', '来源摘录与形成记录'))
    src.appendChild(el('div', 'd-quote', S.source === 'local' ? (n._s && n._s.text ? n._s.text : '（来源原文未提供）') : (n.summaryZh || '（只读投影未提供可展示的来源摘录）')))
    var hist = el('div', 'd-hist')
    hist.style.marginTop = '10px'
    if (S.source === 'local') {
      renderHistoryInline(hist, n.id)
    } else {
      var row = el('div', 'd-hist-row')
      row.appendChild(el('span', 'd-hist-time', fmtTime(n.at)))
      row.appendChild(el('span', 'd-hist-desc', '记录时间（只读投影提供）'))
      hist.appendChild(row)
      var row2 = el('div', 'd-hist-row')
      row2.appendChild(el('span', 'd-hist-time', '—'))
      row2.appendChild(el('span', 'd-hist-desc', '原文与独立修改历史未接入；来源性质当前只读契约不提供。'))
      hist.appendChild(row2)
    }
    src.appendChild(hist)
    host.appendChild(src)

    var act = el('div', 'd-sec')
    act.appendChild(el('h5', '', '操作'))
    var acts = el('div', 'd-actions')
    var viewBtn = el('button', 'd-btn', '查看来源')
    viewBtn.type = 'button'
    viewBtn.addEventListener('click', function () { toast('来源：' + safeRef(n.sourceRef) + (n._s ? ' · 指纹 ' + String(n.sourceSha256 || '').slice(0, 12) : '（只读，不返回原文正文）')) })
    acts.appendChild(viewBtn)
    var fixBtn = el('button', 'd-btn', '纠错')
    fixBtn.type = 'button'
    var writable = (S.source === 'local' && S.viewMode !== 'view')
    if (writable) {
      fixBtn.disabled = false
      fixBtn.addEventListener('click', function () { openCorrection(n) })
    } else {
      fixBtn.disabled = true
      fixBtn.title = S.viewMode === 'view' ? '查看模式（只读）不发起写请求' : '当前只读契约无写入能力'
      acts.appendChild(el('span', 'mem-pop-badge', S.viewMode === 'view' ? '查看模式 · 只读' : '纠错写入未接入'))
    }
    acts.appendChild(fixBtn)
    // 参与回答是独立于保留策略的开关：详情页必须能双向切换，且切换是真实
    // revision 写（服务端记录 participation 历史），不是改前端显示。
    if (S.source === 'local' && n._m) {
      var participationBtn = el('button', 'd-btn', n._m.participateInAnswers ? '停止参与' : '参与回答')
      participationBtn.type = 'button'
      if (writable) {
        participationBtn.addEventListener('click', function () { openParticipation(n) })
      } else {
        participationBtn.disabled = true
        participationBtn.title = '查看模式（只读）不发起写请求'
      }
      acts.appendChild(participationBtn)
    }
    act.appendChild(acts)
    host.appendChild(act)
  }

  // ---------- 待确认候选详情 ----------
  function currentDistillCandidate() {
    return S.distill.candidates.find(function (c) { return c && c.candidateId === S.distill.selectedId }) || null
  }
  function renderDistillDetail(host) {
    var c = currentDistillCandidate()
    if (!c) {
      var e = el('div', 'd-empty')
      e.appendChild(el('h3', '', '候选已不在当前列表'))
      e.appendChild(el('p', '', '这条候选可能已确认、已拒绝或随范围切换被移出；列表已按服务端结果刷新。'))
      host.appendChild(e)
      return
    }
    var ref = c.sourceRef || {}
    var reasons = (c.reasonCodes || []).join(' · ') || '无'
    var h = el('div', 'd-h')
    h.appendChild(el('h2', '', firstLine(c.title) || '未命名候选'))
    h.appendChild(el('span', 'd-kind', '待确认候选'))
    host.appendChild(h)

    host.appendChild(el('div', 'mem-pop-note', '候选不是正式记忆；查看不会产生写入。确认后才走正式保存路径并写来源与历史。'))

    var sec = el('div', 'd-sec')
    sec.appendChild(el('h5', '', '候选正文'))
    sec.appendChild(el('div', 'd-summary' + (c.body ? '' : ' is-missing'), c.body || '（候选正文为空）'))
    host.appendChild(sec)

    var meta = el('div', 'd-sec')
    meta.appendChild(el('h5', '', '候选属性'))
    meta.appendChild(kv('来源性质', originLabel(c.originType)))
    meta.appendChild(kv('目标空间', c.spaceId || S.spaceId || '—'))
    meta.appendChild(kv('状态', c.status || 'pending'))
    meta.appendChild(kv('候选修订', 'r' + (c.revision || 1)))
    meta.appendChild(kv('形成原因', reasons, true))
    meta.appendChild(kv('来源指纹', String(c.sourceHash || '').slice(0, 12) || '—', true))
    meta.appendChild(kv('候选编号', String(c.candidateId || '').slice(0, 16) || '—', true))
    host.appendChild(meta)

    var src = el('div', 'd-sec')
    src.appendChild(el('h5', '', '原文来源指针'))
    src.appendChild(kv('会话', ref.sessionId || '—', true))
    src.appendChild(kv('事件序号', ref.eventSeq === undefined || ref.eventSeq === null ? '—' : ('#' + ref.eventSeq)))
    src.appendChild(kv('消息', ref.messageId || '—', true))
    src.appendChild(kv('角色', ref.role || '—'))
    src.appendChild(kv('事件时间', fmtTime(ref.eventTime), true))
    src.appendChild(el('div', 'd-quote', ref.excerpt || '（候选未提供来源摘录）'))
    host.appendChild(src)

    var act = el('div', 'd-sec')
    act.appendChild(el('h5', '', '候选操作'))
    var acts = el('div', 'd-actions')
    var viewBtn = el('button', 'd-btn', '查看来源')
    viewBtn.type = 'button'
    viewBtn.addEventListener('click', function () {
      toast('候选来源：' + (ref.sessionId || '—') + ' · #' + (ref.eventSeq === undefined ? '—' : ref.eventSeq) + ' · ' + (ref.messageId || '—') + ' · ' + (ref.role || '—'))
    })
    acts.appendChild(viewBtn)
    var writable = (S.source === 'local' && S.viewMode !== 'view' && c.status === 'pending')
    var confirmBtn = el('button', 'd-btn', '编辑并确认')
    confirmBtn.type = 'button'
    var rejectBtn = el('button', 'd-btn', '拒绝候选')
    rejectBtn.type = 'button'
    if (writable) {
      confirmBtn.addEventListener('click', function () { openDistillConfirmForm(c) })
      rejectBtn.addEventListener('click', function () { distillReject(c) })
    } else {
      confirmBtn.disabled = true
      rejectBtn.disabled = true
      confirmBtn.title = '查看模式（只读）不发起写请求'
      rejectBtn.title = '查看模式（只读）不发起写请求'
      acts.appendChild(el('span', 'mem-pop-badge', S.viewMode === 'view' ? '查看模式 · 只读' : '候选状态已结束'))
    }
    acts.appendChild(confirmBtn)
    acts.appendChild(rejectBtn)
    act.appendChild(acts)
    host.appendChild(act)
  }

  function renderHistoryInline(host, memoryId) {
    var epoch = S.reqEpoch
    var path = S.viewMode === 'view' ? '/view/history' : '/history'
    host.appendChild(el('div', 'd-hist-row', '正在读取历史…'))
    memFetch(MEM_BASE + path + '?spaceId=' + encodeURIComponent(S.spaceId) + '&memoryId=' + encodeURIComponent(memoryId), { cache: 'no-store' })
      .then(function (r) { return r.json() })
      .then(function (data) {
        if (epoch !== S.reqEpoch) return
        clear(host)
        var rows = data && data.ok ? data.history : []
        if (!rows.length) { host.appendChild(el('div', 'd-hist-row', '暂无历史记录')); return }
        rows.forEach(function (h) {
          var row = el('div', 'd-hist-row')
          row.appendChild(el('span', 'd-hist-time', 'r' + h.revision))
          row.appendChild(el('span', 'd-hist-desc', (h.operation || '记录') + (h.reason ? ' · ' + h.reason : '') + ' · ' + fmtTime(h.recordedAt)))
          host.appendChild(row)
        })
      })
      .catch(function () { if (epoch !== S.reqEpoch) return; clear(host); host.appendChild(el('div', 'd-hist-row', '历史读取失败')) })
  }

  function kv(k, v, mono) {
    var row = el('div', 'd-kv')
    row.appendChild(el('span', 'k', k))
    row.appendChild(el('span', 'v' + (mono ? ' mono' : ''), v))
    return row
  }

  function toast(msg) {
    var t = $('memToast')
    t.textContent = msg
    t.hidden = false
    clearTimeout(toast._t)
    toast._t = setTimeout(function () { t.hidden = true }, 3200)
  }

  // ---------- 本地保存 / 纠错表单 ----------
  function ensureAddBtn() {
    if ($('memAdd')) return $('memAdd')
    var actions = app.querySelector('.mem-head-actions')
    if (!actions) return null
    var b = el('button', 'mem-manage', '保存记忆')
    b.id = 'memAdd'
    b.type = 'button'
    b.hidden = true
    b.addEventListener('click', function () { openSaveForm() })
    actions.insertBefore(b, actions.firstChild)
    return b
  }
  function updateAddBtn() {
    var b = ensureAddBtn()
    if (b) {
      b.hidden = !(S.source === 'local' && S.viewMode !== 'view')
      if (b.hidden) b.disabled = true
      else b.disabled = false
    }
  }

  function modal(title, build) {
    var wrap = el('div', 'mem-modal')
    var mask = el('div', 'mem-mask')
    mask.addEventListener('click', function () { wrap.remove() })
    var box = el('div', 'mem-modal-box')
    var head = el('div', 'dw-head')
    head.appendChild(el('h2', '', title))
    var close = el('button', 'dw-close', '×')
    close.type = 'button'
    close.addEventListener('click', function () { wrap.remove() })
    head.appendChild(close)
    box.appendChild(head)
    var body = el('div', 'mem-modal-body')
    build(body, wrap)
    box.appendChild(body)
    wrap.appendChild(mask)
    wrap.appendChild(box)
    mem.appendChild(wrap)
    return wrap
  }
  function field(parent, label, tag, attrs) {
    parent.appendChild(el('label', 'mem-field-label', label))
    var input = el(tag, 'mem-field-input')
    if (attrs && attrs.placeholder) input.placeholder = attrs.placeholder
    if (attrs && attrs.value !== undefined) input.value = attrs.value
    if (tag === 'textarea') input.rows = attrs && attrs.rows ? attrs.rows : 4
    if (tag === 'select') {
      ;(attrs.options || []).forEach(function (o) {
        var opt = el('option', '', o.label); opt.value = o.value; input.appendChild(opt)
      })
      if (attrs && attrs.value !== undefined) input.value = attrs.value
    }
    parent.appendChild(input)
    return input
  }

  // 来源消息选择器：从当前会话按需拉消息（/session/messages），用户选一条作为来源。
  // 只在 capabilities.session.messagePreview=true 且处于会话范围时提供；后端无能力不臆造。
  var MESSAGE_LIMIT = 20
  function buildSourceRef(msg) {
    // 服务端校验只用 source.text（此处为完整会话原文），verification:'host' 才触发严格核验。
    // 选中的消息 excerpt 原样放进 source.text 与 sourceRef.excerpt；eventTime 仅作留痕主张。
    var sc = S.sessionContext || {}
    return {
      verification: 'host',
      sessionId: sc.sessionId || S.sessionId,
      sessionCreatedAt: sc.sessionCreatedAt || undefined,
      eventSeq: msg.seq,
      messageId: msg.messageId,
      role: msg.role,
      excerpt: msg.excerpt || '',
      eventTime: msg.time || undefined
    }
  }

  // inSave: 保存表单里挂到 body 的 selectedRef 容器；返回 {text,ref} 或直接改写 source。
  function addSourceMessagePicker(body, state, onPicked) {
    if (!messagePreviewEnabled()) {
      body.appendChild(el('div', 'mem-pop-note', '当前宿主未提供会话消息预览能力，不能从会话选择来源；来源请手工填写。'))
      return
    }
    var box = el('div', 'mem-field-sec')
    box.appendChild(el('label', 'mem-field-label', '来源消息（从当前会话选择）'))
    var pickBtn = el('button', 'd-btn', '从当前会话选择消息')
    pickBtn.type = 'button'
    var chosen = el('div', 'mem-pop-note', '未选择会话消息；将按手工来源（manual）保存。')
    pickBtn.addEventListener('click', function () {
      openMessagePicker(function (msg) {
        state.selectedMessage = msg
        S.selectedMessage = msg
        chosen.textContent = '已选：#' + msg.seq + ' · ' + (msg.role || '') + ' · ' + fmtTime(msg.time) + ' · ' + (msg.excerpt || '').slice(0, 60)
        if (onPicked) onPicked(msg)
      })
    })
    box.appendChild(pickBtn)
    box.appendChild(chosen)
    body.appendChild(box)
  }

  function openMessagePicker(onPick) {
    var epoch = S.reqEpoch
    S.msgPreview = { beforeSeq: null, nextBeforeSeq: null, hasMore: false, messages: [], loading: false }
    modal('从当前会话选择消息', function (body, wrap) {
      body.appendChild(el('div', 'mem-pop-note', '仅列出当前已授权会话的消息（按需拉取，不读全平台历史）。核验说明：角色/性质由消息 role 决定，真实事件时间与指纹由服务端生成，浏览器主张的时间仅留痕。'))
      var list = el('div', 'mem-msg-list')
      body.appendChild(list)
      var moreBtn = el('button', 'd-btn', '加载更早')
      moreBtn.type = 'button'
      moreBtn.hidden = true
      body.appendChild(moreBtn)

      function renderRows() {
        clear(list)
        if (!S.msgPreview.messages.length) {
          list.appendChild(el('div', 'd-hist-row', '当前会话暂无可选消息'))
          return
        }
        S.msgPreview.messages.forEach(function (m) {
          var row = el('button', 'mem-msg-item')
          row.type = 'button'
          row.appendChild(el('span', 'mem-msg-seq', '#' + m.seq))
          row.appendChild(el('span', 'mem-msg-role', String(m.role || '')))
          row.appendChild(el('span', 'mem-msg-time', fmtTime(m.time)))
          row.appendChild(el('span', 'mem-msg-excerpt', m.excerpt || ''))
          row.addEventListener('click', function () {
            onPick(m)
            wrap.remove()
          })
          list.appendChild(row)
        })
        moreBtn.hidden = !S.msgPreview.hasMore
        moreBtn.disabled = S.msgPreview.loading
      }

      async function loadPage(beforeSeq) {
        var e = epoch
        S.msgPreview.loading = true
        renderRows()
        try {
          var q = new URLSearchParams({ sessionId: S.sessionId || '', limit: String(MESSAGE_LIMIT) })
          if (beforeSeq !== null && beforeSeq !== undefined) q.set('beforeSeq', String(beforeSeq))
          var resp = await memFetch(MEM_BASE + '/session/messages?' + q.toString(), { cache: 'no-store' })
          var data = await resp.json()
          if (e !== S.reqEpoch) return
          if (!data || data.ok !== true) throw new Error(data && data.code ? data.code + ': ' + (data.message || '') : 'HTTP ' + resp.status)
          var incoming = (data.messages || []).slice()
          if (beforeSeq === null || beforeSeq === undefined) S.msgPreview.messages = incoming
          else S.msgPreview.messages = S.msgPreview.messages.concat(incoming)
          S.msgPreview.beforeSeq = data.beforeSeq === undefined || data.beforeSeq === null ? null : data.beforeSeq
          S.msgPreview.nextBeforeSeq = data.nextBeforeSeq === undefined || data.nextBeforeSeq === null ? null : data.nextBeforeSeq
          S.msgPreview.hasMore = !!data.hasMore
        } catch (err) {
          if (e !== S.reqEpoch) return
          list.appendChild(el('div', 'd-hist-row', '消息读取失败：' + String(err.message || err)))
        }
        S.msgPreview.loading = false
        renderRows()
      }
      moreBtn.addEventListener('click', function () {
        if (S.msgPreview.nextBeforeSeq !== null) loadPage(S.msgPreview.nextBeforeSeq)
      })
      loadPage(null)
    })
  }

  function openSaveForm() {
    if (S.viewMode === 'view') { toast('查看模式（只读）不发起写请求'); return }
    if (S.source !== 'local' || !S.spaceId) { toast('请先选择一个本地项目空间'); return }
    modal('保存记忆（本地空间）', function (body, wrap) {
      var title = field(body, '标题', 'input', { placeholder: '一句话标题' })
      var text = field(body, '来源原文', 'textarea', { placeholder: '可核实的来源原文', rows: 4 })
      var content = field(body, '正文', 'textarea', { placeholder: '记忆正文', rows: 4 })
      var kind = field(body, '来源性质', 'select', { options: [
        { value: 'user_stated', label: '用户明确表达' },
        { value: 'system_extracted', label: '系统提炼' },
        { value: 'model_inferred', label: '模型推断' }
      ] })
      var retention = field(body, '保留策略', 'select', { options: [
        { value: 'normal', label: '普通保留（允许自动归档）' },
        { value: 'pinned', label: '固定保留（不自动归档）' }
      ] })
      var participate = field(body, '参与回答', 'select', { options: [
        { value: 'no', label: '否' }, { value: 'yes', label: '是' }
      ] })
      var ext = field(body, '来源消息标识（可选）', 'input', { placeholder: '稳定的外部标识，没有则留空' })
      var personOpts = [{ value: 'all', label: '不关联人物' }].concat((S.people || []).map(function (p) {
        return { value: p.personId, label: p.displayName }
      }))
      var personField = field(body, '关联人物（当前空间）', 'select', { options: personOpts })
      var topicField = field(body, '主题标签（逗号分隔）', 'input', { placeholder: '例如：设计 评审, 架构' })
      var srcState = { selectedMessage: null }
      addSourceMessagePicker(body, srcState, function (msg) {
        // 选中会话消息后，来源原文自动填为该消息摘录，来源性质按角色推定（user→用户明确表达）。
        text.value = msg.excerpt || ''
        kind.value = String(msg.role || '').indexOf('user') === 0 ? 'user_stated' : 'system_extracted'
      })
      var actions = el('div', 'd-actions')
      var save = el('button', 'd-btn', '保存')
      save.type = 'button'
      save.addEventListener('click', async function () {
        // 提交前再核一次：表单可能在可写态打开，点击时已切成 space-view 只读。
        if (S.viewMode === 'view') { toast('查看模式（只读）不发起写请求'); return }
        if (!title.value.trim() || (!text.value.trim() && !content.value.trim())) { toast('标题与正文/来源原文不能同时为空'); return }
        var refs = []
        var chosen = personField.value
        if (chosen && chosen !== 'all') {
          var matched = (S.people || []).filter(function (p) { return p.personId === chosen })[0]
          refs = [{ personId: chosen, displayName: matched ? matched.displayName : chosen }]
        }
        var labels = topicField.value.split(/[,，]/).map(function (x) { return x.trim() }).filter(Boolean)
        var msg = srcState.selectedMessage
        var source = {
          text: text.value.trim() || content.value.trim(),
          kind: kind.value,
          externalMessageId: ext.value.trim() || undefined,
          sourceNamespace: 'ui-local'
        }
        if (msg) source.sourceRef = buildSourceRef(msg)
        var payload = {
          spaceId: S.spaceId,
          title: title.value.trim(),
          body: content.value.trim() || text.value.trim(),
          retention: retention.value,
          participateInAnswers: participate.value === 'yes',
          peopleRefs: refs,
          topics: labels,
          source: source
        }
        try {
          // 选中会话消息时走 /session/save（session scope），服务端才能做 host 来源核验；
          // 手工来源仍走 /save（management scope）。
          var path = msg ? '/session/save' : '/save'
          var resp = await memFetch(MEM_BASE + path, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload)
          })
          var data = await resp.json()
          if (data.ok !== true) throw new Error(data.code ? data.code + ': ' + (data.message || '') : (data.message || 'HTTP ' + resp.status))
          wrap.remove()
          toast(data.status === 'idempotent' ? '已存在相同来源记忆（幂等）' : '已保存到本地空间')
          S.loadState = 'idle'
          load()
        } catch (err) { toast('保存失败：' + String(err.message || err)) }
      })
      actions.appendChild(save)
      var cancel = el('button', 'd-btn', '取消')
      cancel.type = 'button'
      cancel.addEventListener('click', function () { wrap.remove() })
      actions.appendChild(cancel)
      body.appendChild(actions)
    })
  }

  function openParticipation(n) {
    if (S.viewMode === 'view') { toast('查看模式（只读）不发起写请求'); return }
    var next = !(n._m && n._m.participateInAnswers)
    modal('参与回答设置（' + firstLine(n.titleZh) + '）', function (body, wrap) {
      body.appendChild(el('div', 'mem-pop-note', next
        ? '开启后，这条记忆会在当前空间被 fish 会话按需召回，并占用返回预算；关闭后立刻停止参与。'
        : '停止参与后，这条记忆不会被 fish 会话按需召回；已生成的历史与来源仍保留。'))
      var reason = field(body, '变更原因', 'input', { value: next ? '启用参与回答' : '停止参与回答' })
      var actions = el('div', 'd-actions')
      var save = el('button', 'd-btn', next ? '确认参与' : '确认停止参与')
      save.type = 'button'
      save.addEventListener('click', async function () {
        if (S.viewMode === 'view') { toast('查看模式（只读）不发起写请求'); return }
        try {
          var resp = await memFetch(MEM_BASE + '/participation', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              spaceId: S.spaceId,
              memoryId: n.id,
              expectedRevision: n._m ? n._m.revision : 1,
              participateInAnswers: next,
              reason: reason.value.trim() || (next ? '启用参与回答' : '停止参与回答')
            })
          })
          var data = await resp.json()
          if (data.ok !== true) throw new Error(data.code + ': ' + (data.message || ''))
          wrap.remove()
          toast((next ? '已参与回答' : '已停止参与') + ' · r' + (data.memory ? data.memory.revision : '?'))
          S.loadState = 'idle'
          load()
        } catch (err) { toast('参与设置失败：' + String(err.message || err)) }
      })
      actions.appendChild(save)
      var cancel = el('button', 'd-btn', '取消')
      cancel.type = 'button'
      cancel.addEventListener('click', function () { wrap.remove() })
      actions.appendChild(cancel)
      body.appendChild(actions)
    })
  }

  function openCorrection(n) {
    if (S.viewMode === 'view') { toast('查看模式（只读）不发起写请求'); return }
    modal('纠错（' + firstLine(n.titleZh) + '）', function (body, wrap) {
      var reason = field(body, '纠错原因', 'input', { placeholder: '为什么要修改' })
      var text = field(body, '新来源原文', 'textarea', { placeholder: '可核实的新来源', rows: 3 })
      var content = field(body, '纠正后正文', 'textarea', { value: n._m ? n._m.body : n.summaryZh, rows: 4 })
      var currentIds = ((n._m && n._m.peopleRefs) || []).map(function (r) {
        return String(r && (r.personId || r.person_id) || r || '')
      }).filter(Boolean)
      var currentLabels = (n._m && n._m.topics) || []
      var personOpts = [{ value: 'all', label: '不关联人物' }].concat((S.people || []).map(function (p) {
        return { value: p.personId, label: p.displayName }
      }))
      var personField = field(body, '关联人物（当前空间）', 'select', {
        options: personOpts, value: currentIds[0] || 'all'
      })
      // 默认沿用原记忆的来源性质；没有来源性质时按旧路径 user_stated。
      var rawKind = n._m && (n._m.sourceKind || n._m.source_kind)
      var initialKind = rawKind && SOURCE_KIND_LABEL[rawKind] ? rawKind : 'user_stated'
      var kind = field(body, '来源性质', 'select', { options: [
        { value: 'user_stated', label: '用户明确表达' },
        { value: 'system_extracted', label: '系统提炼' },
        { value: 'model_inferred', label: '模型推断' }
      ], value: initialKind })
      body.appendChild(el('div', 'mem-pop-note', '助手消息不作为用户陈述；选中 assistant 消息后自动改为系统提炼。'))
      var topicField = field(body, '主题标签（逗号分隔）', 'input', { value: currentLabels.join(', ') })
      var srcState = { selectedMessage: null }
      addSourceMessagePicker(body, srcState, function (msg) {
        text.value = msg.excerpt || ''
        // 消息角色决定来源性质：user→user_stated，assistant→system_extracted。
        kind.value = String(msg.role || '').indexOf('user') === 0 ? 'user_stated' : 'system_extracted'
      })
      var actions = el('div', 'd-actions')
      var save = el('button', 'd-btn', '确认纠错')
      save.type = 'button'
      save.addEventListener('click', async function () {
        // 提交前再核一次：表单可能在可写态打开，点击时已切成 space-view 只读。
        if (S.viewMode === 'view') { toast('查看模式（只读）不发起写请求'); return }
        var refs = []
        var chosen = personField.value
        if (chosen && chosen !== 'all') {
          var matched = (S.people || []).filter(function (p) { return p.personId === chosen })[0]
          refs = [{ personId: chosen, displayName: matched ? matched.displayName : chosen }]
        }
        var labels = topicField.value.split(/[,，]/).map(function (x) { return x.trim() }).filter(Boolean)
        var msg = srcState.selectedMessage
        var source = { text: text.value.trim() || content.value.trim(), kind: kind.value, sourceNamespace: 'ui-correction' }
        if (msg) source.sourceRef = buildSourceRef(msg)
        var payload = {
          spaceId: S.spaceId,
          memoryId: n.id,
          expectedRevision: n._m ? n._m.revision : 1,
          body: content.value.trim(),
          reason: reason.value.trim(),
          peopleRefs: refs,
          topics: labels,
          source: source
        }
        try {
          var path = msg ? '/session/correct' : '/correct'
          var resp = await memFetch(MEM_BASE + path, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload)
          })
          var data = await resp.json()
          if (data.ok !== true) throw new Error(data.code + ': ' + (data.message || ''))
          wrap.remove()
          toast('已纠正到 r' + data.memory.revision)
          S.loadState = 'idle'
          load()
        } catch (err) { toast('纠错失败：' + String(err.message || err)) }
      })
      actions.appendChild(save)
      var cancel = el('button', 'd-btn', '取消')
      cancel.type = 'button'
      cancel.addEventListener('click', function () { wrap.remove() })
      actions.appendChild(cancel)
      body.appendChild(actions)
    })
  }

  // ---------- 待确认候选（手动提炼闭环） ----------
  // 候选是服务端增量提炼的产物；查看走 GET，确认/拒绝才走 POST，且只在可写管理态发起。
  function distillQuery(extra) {
    var q = new URLSearchParams({ spaceId: S.spaceId || '' })
    if (extra) Object.keys(extra).forEach(function (k) { if (extra[k]) q.set(k, extra[k]) })
    return q.toString()
  }

  async function loadDistillData() {
    if (S.source !== 'local' || !S.spaceId) return
    var epoch = S.reqEpoch
    var seq = ++S.distill.seq
    S.distill.loadState = 'loading'
    S.distill.error = ''
    renderFooter()
    refreshDrawerIfOpen()
    try {
      var resp = await memFetch(MEM_BASE + '/distill/candidates?' + distillQuery({ status: 'pending' }), { cache: 'no-store' })
      var data = await resp.json()
      if (epoch !== S.reqEpoch || seq !== S.distill.seq) return
      if (!data || data.ok !== true) throw new Error(data && (data.message || data.code) ? (data.message || data.code) : ('HTTP ' + resp.status))
      S.distill.candidates = (data.candidates || []).filter(function (c) { return c && c.status === 'pending' })
      if (S.distill.selectedId && !currentDistillCandidate()) S.distill.selectedId = null
      S.distill.loadState = S.distill.candidates.length ? 'ok' : 'empty'
    } catch (err) {
      if (epoch !== S.reqEpoch || seq !== S.distill.seq) return
      S.distill.candidates = []
      S.distill.selectedId = null
      S.distill.loadState = 'error'
      S.distill.error = String(err && err.message ? err.message : err)
    }
    if (epoch !== S.reqEpoch || seq !== S.distill.seq) return
    try {
      var extra = {}
      var sid = sessionIdForBinding()
      var sc = sessionCreatedAtForBinding()
      if (sid) extra.sessionId = sid
      if (sc) extra.sessionCreatedAt = sc
      var sresp = await memFetch(MEM_BASE + '/distill/status?' + distillQuery(extra), { cache: 'no-store' })
      var sdata = await sresp.json()
      if (epoch !== S.reqEpoch || seq !== S.distill.seq) return
      if (sdata && sdata.ok === true) S.distill.status = sdata.status || null
    } catch (_) { /* 适配器状态失败只影响展示，候选结论保持原样 */ }
    if (epoch !== S.reqEpoch || seq !== S.distill.seq) return
    renderAll()
  }

  function selectDistill(candidateId) {
    S.distill.selectedId = candidateId
    S.sel = null
    S.detailOpen = true
    $('memBody').classList.add('show-detail')
    renderAll()
    closeDrawer()
  }

  function openDistillCandidateList() {
    if (!S.distill.candidates.length) {
      toast(S.distill.loadState === 'error' ? ('候选读取失败：' + S.distill.error) : '当前空间暂无待确认候选')
      return
    }
    modal('待确认候选（' + distillPendingCount() + '）', function (body, wrap) {
      body.appendChild(el('div', 'mem-pop-note', '候选不是正式记忆；查看只读。确认/拒绝入口只在可写管理态显示，手动提炼不是自动订阅。'))
      var list = el('div', 'mem-msg-list mem-distill-list')
      S.distill.candidates.forEach(function (c) {
        var ref = c.sourceRef || {}
        var row = el('button', 'mem-msg-item mem-distill-item')
        row.type = 'button'
        row.appendChild(el('span', 'mem-msg-seq', originLabel(c.originType)))
        row.appendChild(el('span', 'mem-msg-role', 'r' + (c.revision || 1)))
        row.appendChild(el('span', 'mem-msg-time', '#' + (ref.eventSeq === undefined ? '—' : ref.eventSeq)))
        row.appendChild(el('span', 'mem-msg-excerpt', firstLine(c.title) + ' · ' + firstLine(c.body)))
        row.addEventListener('click', function () { wrap.remove(); selectDistill(c.candidateId) })
        list.appendChild(row)
      })
      body.appendChild(list)
    })
  }

  function openDistillConfirmForm(c) {
    // 入口与提交前双查：表单可能在可写态打开，点击时已切成 space-view 只读。
    if (S.viewMode === 'view') { toast('查看模式（只读）不发起写请求'); return }
    if (S.source !== 'local' || !S.spaceId || !c || c.status !== 'pending') { toast('候选状态已变化，请刷新后重试'); return }
    modal('确认候选为记忆（' + firstLine(c.title) + '）', function (body, wrap) {
      body.appendChild(el('div', 'mem-pop-note', '来源性质按最终正文重新判定：只有逐字保留用户原话时才记为「用户明确表达」；编辑或摘要会记为「系统提炼」，推断保持「模型推断」。候选原始来源性质和人工编辑说明都会保留。'))
      var title = field(body, '标题', 'input', { value: c.title || '' })
      var content = field(body, '正文', 'textarea', { value: c.body || '', rows: 6 })
      var note = field(body, '人工编辑说明（可选）', 'input', { placeholder: '例如：按原文更正错别字' })
      var actions = el('div', 'd-actions')
      var save = el('button', 'd-btn', '编辑并确认')
      save.type = 'button'
      save.addEventListener('click', async function () {
        if (S.viewMode === 'view') { toast('查看模式（只读）不发起写请求'); return }
        var edits = { title: title.value.trim(), body: content.value.trim() }
        if (!edits.title || !edits.body) { toast('标题与正文均不能为空'); return }
        var edited = edits.title !== (c.title || '') || edits.body !== (c.body || '')
        var reason = note.value.trim() || (edited ? '人工编辑后确认（来源性质按最终正文判定）' : '确认候选为记忆（未编辑）')
        try {
          var resp = await memFetch(MEM_BASE + '/distill/confirm', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ candidateId: c.candidateId, spaceId: S.spaceId, expectedRevision: c.revision, edits: edits, reason: reason })
          })
          var data = await resp.json()
          if (!data || data.ok !== true) throw new Error(data && (data.code || data.message) ? (data.code + ': ' + (data.message || '')) : ('HTTP ' + resp.status))
          wrap.remove()
          S.distill.selectedId = null
          toast(data.status === 'idempotent' ? '已确认（幂等，无第二条记录）' : ('候选已确认为记忆' + (edited ? ' · 人工编辑' : '')))
          load()
          loadDistillData()
        } catch (err) { toast('确认失败：' + String(err && err.message ? err.message : err)) }
      })
      actions.appendChild(save)
      var cancel = el('button', 'd-btn', '取消')
      cancel.type = 'button'
      cancel.addEventListener('click', function () { wrap.remove() })
      actions.appendChild(cancel)
      body.appendChild(actions)
    })
  }

  async function distillReject(c) {
    if (S.viewMode === 'view') { toast('查看模式（只读）不发起写请求'); return }
    if (S.source !== 'local' || !S.spaceId || !c || c.status !== 'pending') { toast('候选状态已变化，请刷新后重试'); return }
    try {
      var resp = await memFetch(MEM_BASE + '/distill/reject', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ candidateId: c.candidateId, spaceId: S.spaceId, expectedRevision: c.revision })
      })
      var data = await resp.json()
      if (!data || data.ok !== true) throw new Error(data && (data.code || data.message) ? (data.code + ': ' + (data.message || '')) : ('HTTP ' + resp.status))
      S.distill.selectedId = null
      toast(data.status === 'idempotent' ? '候选已拒绝（幂等）' : '候选已拒绝')
      loadDistillData()
    } catch (err) { toast('拒绝失败：' + String(err && err.message ? err.message : err)) }
  }

  async function runDistill() {
    if (S.viewMode === 'view') { toast('查看模式（只读）不发起写请求'); return }
    if (S.source !== 'local' || !S.spaceId) { toast('请先选择一个本地项目空间'); return }
    var sid = sessionIdForBinding()
    if (!sid) { toast('当前没有已授权的宿主会话，手动提炼缺少目标会话'); return }
    var body = { spaceId: S.spaceId, sessionId: sid }
    var sc = sessionCreatedAtForBinding()
    if (sc) body.sessionCreatedAt = sc
    var epoch = S.reqEpoch
    try {
      var resp = await memFetch(MEM_BASE + '/distill/run', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
      })
      var data = await resp.json()
      if (epoch !== S.reqEpoch) return
      if (!data || data.ok !== true) throw new Error(data && (data.code || data.message) ? (data.code + ': ' + (data.message || '')) : ('HTTP ' + resp.status))
      var inserted = data.inserted === undefined ? '—' : data.inserted
      var skipped = data.skipped === undefined ? '—' : data.skipped
      var nextSeq = data.nextSeq === undefined ? '—' : data.nextSeq
      toast('手动提炼完成：新增 ' + inserted + ' · 跳过 ' + skipped + ' · 下一序列 ' + nextSeq + '；这是手动触发，不是自动订阅。')
      loadDistillData()
    } catch (err) { toast('手动提炼失败：' + String(err && err.message ? err.message : err)) }
  }

  // ---------- 空间面板 ----------
  // Create a new project space through the real adapter. The host resolves the
  // trusted admin identity; browser fields never grant authority. A non-admin
  // caller receives SPACE_UNBOUND from the adapter and we surface it faithfully.
  function openCreateSpace() {
    if (S.viewMode === 'view') { toast('查看模式（只读）不发起写请求'); return }
    modal('新建项目空间', function (body, wrap) {
      var projectKey = field(body, '项目键（稳定标识）', 'input', { placeholder: '例如 proj-team-01' })
      var display = field(body, '显示名称', 'input', { placeholder: '便于识别的名称' })
      var ext = field(body, '空间标识（可选）', 'input', { placeholder: '项目内稳定空间 id，留空则单一空间' })
      var note = el('div', 'mem-pop-note', '创建需要宿主授予的可信管理身份；此处仅提交目标标识，不提升权限。')
      body.appendChild(note)
      var actions = el('div', 'd-actions')
      var save = el('button', 'd-btn', '创建空间')
      save.type = 'button'
      save.addEventListener('click', async function () {
        if (S.viewMode === 'view') { toast('查看模式（只读）不发起写请求'); return }
        if (!projectKey.value.trim()) { toast('请填写项目键'); return }
        var ref = { category: 'project', projectKey: projectKey.value.trim(), displayName: display.value.trim() || projectKey.value.trim() }
        if (ext.value.trim()) ref.externalSpaceId = ext.value.trim()
        try {
          var resp = await fetch(MEM_BASE + '/spaces/create', {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ref: ref })
          })
          var data = await resp.json()
          if (data.ok !== true) throw new Error(data.code === 'SPACE_UNBOUND' ? '无可信管理身份，不能创建空间' : (data.message || 'HTTP ' + resp.status))
          wrap.remove()
          toast('项目空间已创建')
          await loadSpaces()
          if (data.space && data.space.spaceId) chooseSource('local', data.space.spaceId, data.space.displayName)
          else renderSpacePop()
        } catch (err) { toast('创建失败：' + String(err.message || err)) }
      })
      actions.appendChild(save)
      var cancel = el('button', 'd-btn', '取消')
      cancel.type = 'button'
      cancel.addEventListener('click', function () { wrap.remove() })
      actions.appendChild(cancel)
      body.appendChild(actions)
    })
  }

  function renderSpacePop() {
    var pop = $('memSpacePop')
    clear(pop)
    pop.appendChild(el('div', 'mem-pop-h', '查看范围 / 数据源'))
    if (S.memEnabled && S.viewMode !== 'view') {
      var createBtn = el('button', 'd-btn mem-space-create', '+ 新建项目空间')
      createBtn.type = 'button'
      createBtn.addEventListener('click', function () { openCreateSpace() })
      pop.appendChild(createBtn)
    } else if (S.memEnabled && S.viewMode === 'view') {
      pop.appendChild(el('div', 'mem-pop-note', '查看模式（只读）不提供写操作：新建项目空间入口不可用。'))
    }
    var ro = el('div', 'mem-pop-item' + (S.source === 'readonly' ? ' is-on' : ''))
    ro.appendChild(el('i', ''))
    ro.appendChild(el('span', '', '只读投影（参考视图）'))
    ro.appendChild(el('span', 'mem-pop-badge', S.source === 'readonly' ? '当前' : '可选'))
    ro.addEventListener('click', function () { chooseSource('readonly') })
    pop.appendChild(ro)

    if (S.memEnabled && S.spaces.length) {
      pop.appendChild(el('div', 'mem-pop-h', '本地项目空间（内置核心）'))
      S.spaces.forEach(function (sp) {
        var row = el('div', 'mem-pop-item' + (S.source === 'local' && S.spaceId === sp.spaceId && S.viewMode === 'manage' ? ' is-on' : ''))
        row.appendChild(el('i', ''))
        row.appendChild(el('span', '', sp.displayName || sp.spaceId))
        row.appendChild(el('span', 'mem-pop-badge', S.source === 'local' && S.spaceId === sp.spaceId && S.viewMode === 'manage' ? '当前' : '可写'))
        row.addEventListener('click', function () { chooseSource('local', sp.spaceId, sp.displayName, { view: false }) })
        pop.appendChild(row)
        // 查看模式（只读）：同一空间以 space-view 只读浏览，走 /view/* 路由，绝不写。
        var vrow = el('div', 'mem-pop-item' + (S.source === 'local' && S.spaceId === sp.spaceId && S.viewMode === 'view' ? ' is-on' : ''))
        vrow.appendChild(el('i', ''))
        vrow.appendChild(el('span', '', '查看模式（只读）· ' + (sp.displayName || sp.spaceId)))
        vrow.appendChild(el('span', 'mem-pop-badge', S.source === 'local' && S.spaceId === sp.spaceId && S.viewMode === 'view' ? '当前' : '只读'))
        vrow.addEventListener('click', function () { chooseSource('local', sp.spaceId, sp.displayName, { view: true }) })
        pop.appendChild(vrow)
      })
    } else {
      var other = el('div', 'mem-pop-item disabled')
      other.appendChild(el('i', ''))
      other.appendChild(el('span', '', '本地项目空间'))
      other.appendChild(el('span', 'mem-pop-badge', S.memEnabled ? '无可信空间' : '未接入'))
      pop.appendChild(other)
    }
    var cross = el('div', 'mem-pop-item disabled')
    cross.appendChild(el('span', '', '跨空间查找'))
    cross.appendChild(el('span', 'mem-pop-badge', '未接入'))
    pop.appendChild(cross)
    pop.appendChild(el('div', 'mem-pop-note', '空间切换只选择目标，不提升授权；可信调用者与可见空间由宿主解析。无结果不扩大范围，跨空间查询未接入。'))
  }

  // ---------- 会话绑定与人物管理 ----------
  // 绑定三语义：bind / rebind / unbind 都带 expectedRevision（先 GET /revision）。
  // 当前会话身份来自 /session/context；sessionId 只作为目标，绝不因传入而偷改绑定。
  function sessionIdForBinding() {
    return (S.sessionContext && S.sessionContext.sessionId) || S.sessionId || null
  }
  function sessionCreatedAtForBinding() {
    return (S.sessionContext && S.sessionContext.sessionCreatedAt) || null
  }
  async function bindingAction(action) {
    if (S.viewMode === 'view') { toast('查看模式（只读）不发起写请求'); return }
    if (!S.spaceId) { toast('请先选择一个本地项目空间'); return }
    var sid = sessionIdForBinding()
    if (!sid) { toast('当前没有已授权的宿主会话，不能绑定'); return }
    // 刷新 expectedRevision，避免用过期的 revision 造成误冲突。
    await loadRevision()
    // 等待 revision 期间可能切成只读；这里再核一次，杜绝迟到写请求。
    if (S.viewMode === 'view') { toast('查看模式（只读）不发起写请求'); return }
    var body = {
      spaceId: S.spaceId,
      sessionId: sid,
      sessionCreatedAt: sessionCreatedAtForBinding(),
      expectedRevision: S.bindingRevision
    }
    if (S.bindingCreatedAt) body.expectedCreatedAt = S.bindingCreatedAt
    try {
      var resp = await memFetch(MEM_BASE + '/' + action, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
      })
      var data = await resp.json()
      if (data.ok !== true) {
        if (data.code === 'REVISION_CONFLICT') {
          toast('版本冲突：绑定已被其他操作更新，请重试')
          await loadRevision()
        } else {
          toast(action + ' 失败：' + (data.code ? data.code + ' · ' : '') + (data.message || ('HTTP ' + resp.status)))
        }
        renderDrawer()
        return
      }
      if (typeof data.revision === 'number') S.bindingRevision = data.revision
      if (data.binding && data.binding.createdAt) S.bindingCreatedAt = data.binding.createdAt
      if (action === 'unbind') S.bindingCreatedAt = null
      toast(action === 'bind' ? '已绑定当前会话到本空间' : (action === 'rebind' ? '已改绑到本空间' : '已解绑当前会话'))
      // 写操作改变了真实绑定事实：必须从服务端重拉 /session/context，
      // 否则抽屉仍展示写前的 bindingFacts（如解绑后还显示“已绑定”）。
      await loadSessionContext()
      renderDrawer()
    } catch (err) { toast(action + ' 失败：' + String(err.message || err)) }
  }

  function openPersonCreateForm() {
    if (S.viewMode === 'view') { toast('查看模式（只读）不发起写请求'); return }
    if (!S.spaceId) { toast('请先选择一个本地项目空间'); return }
    modal('创建人物（当前空间）', function (body, wrap) {
      var name = field(body, '显示名称', 'input', { placeholder: '人物名称' })
      var aliases = field(body, '别名（逗号分隔，可选）', 'input', { placeholder: '例如：小明, 阿明' })
      body.appendChild(el('div', 'mem-pop-note', '同名不合并：每次创建生成独立 personId；改名不丢失 ID。'))
      var actions = el('div', 'd-actions')
      var save = el('button', 'd-btn', '创建人物')
      save.type = 'button'
      save.addEventListener('click', async function () {
        if (S.viewMode === 'view') { toast('查看模式（只读）不发起写请求'); return }
        if (!name.value.trim()) { toast('请填写显示名称'); return }
        try {
          var resp = await memFetch(MEM_BASE + '/people/create', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              spaceId: S.spaceId, displayName: name.value.trim(),
              aliases: aliases.value.split(/[,，]/).map(function (x) { return x.trim() }).filter(Boolean)
            })
          })
          var data = await resp.json()
          if (data.ok !== true) throw new Error(data.code ? data.code + ': ' + (data.message || '') : 'HTTP ' + resp.status)
          wrap.remove()
          toast('人物已创建（' + (data.person && data.person.person_id || '').slice(0, 12) + '）')
          await loadRefOptions()
          renderDrawer()
        } catch (err) { toast('创建人物失败：' + String(err.message || err)) }
      })
      actions.appendChild(save)
      var cancel = el('button', 'd-btn', '取消')
      cancel.type = 'button'
      cancel.addEventListener('click', function () { wrap.remove() })
      actions.appendChild(cancel)
      body.appendChild(actions)
    })
  }

  function openPersonUpdateForm(person) {
    if (S.viewMode === 'view') { toast('查看模式（只读）不发起写请求'); return }
    if (!S.spaceId) { toast('请先选择一个本地项目空间'); return }
    modal('改名 / 别名（' + person.displayName + '）', function (body, wrap) {
      body.appendChild(el('div', 'mem-pop-note', '稳定 personId：' + person.personId + ' · 当前版本 r' + (person.revision || 0)))
      var name = field(body, '显示名称', 'input', { value: person.displayName })
      var aliases = field(body, '别名（逗号分隔）', 'input', { placeholder: '留空表示不修改别名' })
      var actions = el('div', 'd-actions')
      var save = el('button', 'd-btn', '保存修改')
      save.type = 'button'
      save.addEventListener('click', async function () {
        if (S.viewMode === 'view') { toast('查看模式（只读）不发起写请求'); return }
        try {
          var payload = {
            spaceId: S.spaceId, personId: person.personId,
            expectedRevision: person.revision || 0, displayName: name.value.trim()
          }
          var arr = aliases.value.split(/[,，]/).map(function (x) { return x.trim() }).filter(Boolean)
          if (arr.length) payload.aliases = arr
          var resp = await memFetch(MEM_BASE + '/people/update', {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload)
          })
          var data = await resp.json()
          if (data.ok !== true) {
            if (data.code === 'REVISION_CONFLICT') toast('版本冲突：人物已被其他人修改，请重新打开后再改')
            else throw new Error(data.code ? data.code + ': ' + (data.message || '') : 'HTTP ' + resp.status)
            return
          }
          wrap.remove()
          toast('人物已更新到 r' + (data.person && data.person.revision || ''))
          await loadRefOptions()
          renderDrawer()
        } catch (err) { toast('修改人物失败：' + String(err.message || err)) }
      })
      actions.appendChild(save)
      var cancel = el('button', 'd-btn', '取消')
      cancel.type = 'button'
      cancel.addEventListener('click', function () { wrap.remove() })
      actions.appendChild(cancel)
      body.appendChild(actions)
    })
  }

  function openPersonHistoryForm(person) {
    if (!S.spaceId) { toast('请先选择一个本地项目空间'); return }
    modal('人物历史（' + person.displayName + '）', function (body, wrap) {
      var list = el('div', 'mem-msg-list')
      body.appendChild(list)
      list.appendChild(el('div', 'd-hist-row', '正在读取历史…'))
      memFetch(MEM_BASE + '/people/history?spaceId=' + encodeURIComponent(S.spaceId) + '&personId=' + encodeURIComponent(person.personId), { cache: 'no-store' })
        .then(function (r) { return r.json() })
        .then(function (data) {
          clear(list)
          var rows = (data && data.ok && data.history) || []
          if (!rows.length) { list.appendChild(el('div', 'd-hist-row', '暂无历史快照')); return }
          rows.forEach(function (h) {
            var row = el('div', 'd-hist-row')
            row.appendChild(el('span', 'd-hist-time', 'r' + (h.revision || '')))
            row.appendChild(el('span', 'd-hist-desc', String(h.displayName || '') + ' · ' + fmtTime(h.recordedAt)))
            list.appendChild(row)
          })
        })
        .catch(function () { clear(list); list.appendChild(el('div', 'd-hist-row', '历史读取失败')) })
    })
  }

  // 绑定事实只来自 /session/context.binding；当前查看空间不属于绑定事实。
  function bindingFactLabel() {
    var b = S.bindingFacts || {}
    var target = b.spaceName || b.spaceId || ''
    if (b.status === 'active') return target ? (target + '（已绑定）') : '已绑定（未返回空间标识）'
    if (b.status === 'unbound') return target ? (target + ' · 已解绑（非当前有效绑定）') : '已解绑（非当前有效绑定）'
    return '未绑定'
  }

  // ---------- 记忆插件（全局设置）----------
  // 显示名称只由真实 backendId 映射；能力事实一律来自 /capabilities，
  // 不硬编码“已兼容”，不新建配置/注册表，不把测试替身或参考仓当已接入插件。
  function providerDisplayName() {
    var cap = S.capabilities || {}
    var prov = cap.provider || {}
    var backend = cap.backend || prov.backendId || ''
    if (backend === 'builtin-sqlite') return '内置本地记忆'
    return backend || '未获取已登记实现'
  }

  function renderPluginSwitch() {
    var dw = $('memDrawer')
    clear(dw)
    var head = el('div', 'dw-head')
    var back = el('button', 'd-btn d-btn-solid dw-back', '← 记忆管理')
    back.type = 'button'
    back.addEventListener('click', backToManage)
    head.appendChild(back)
    head.appendChild(el('h2', '', '更换记忆插件'))
    head.appendChild(el('span', 'dw-global-badge', '◎ 全局设置'))
    var close = el('button', 'dw-close', '×')
    close.type = 'button'
    close.addEventListener('click', closeDrawer)
    head.appendChild(close)
    dw.appendChild(head)

    dw.appendChild(el('div', 'dw-note', '更换适用于所有现有空间和以后新建的空间；各空间记忆数据、身份与召回范围仍保持隔离。'))

    var steps = el('div', 'dw-steps')
    var st1 = el('span', 'dw-step on')
    st1.appendChild(el('span', 'n', '1'))
    st1.appendChild(el('span', '', '选择插件'))
    steps.appendChild(st1)
    steps.appendChild(el('span', 'dw-step-line'))
    var st2 = el('span', 'dw-step')
    st2.appendChild(el('span', 'n', '2'))
    st2.appendChild(el('span', '', '处理记忆'))
    steps.appendChild(st2)
    steps.appendChild(el('span', 'dw-step-line'))
    var st3 = el('span', 'dw-step')
    st3.appendChild(el('span', 'n', '3'))
    st3.appendChild(el('span', '', '确认更换'))
    steps.appendChild(st3)
    dw.appendChild(steps)

    var cap = S.capabilities || {}
    var sCur = el('div', 'dw-sec mem-provider-sec')
    sCur.appendChild(el('h4', '', '当前使用'))
    var card = el('div', 'dw-cur-card')
    var curTop = el('div', 'dw-cur-top')
    curTop.appendChild(el('span', 'radio'))
    curTop.appendChild(el('span', 'dw-cur-name', providerDisplayName()))
    curTop.appendChild(el('span', 'dw-cur-state', cap.enabled ? '当前使用' : '未启用'))
    card.appendChild(curTop)
    var meta = '本地存储 · 每空间独立 SQLite，来源 / 当前版本 / 历史同事务'
    if (typeof cap.write === 'boolean') meta += '；写入' + (cap.write ? '开启' : '关闭')
    card.appendChild(el('div', 'dw-cur-meta', meta))
    sCur.appendChild(card)
    dw.appendChild(sCur)

    var sNone = el('div', 'dw-sec mem-provider-sec')
    sNone.appendChild(el('h4', '', '其他可用插件'))
    sNone.appendChild(el('div', 'dw-note', '暂无其他可用记忆插件，当前无法继续更换。'))
    dw.appendChild(sNone)

    var acts = el('div', 'd-actions')
    var cancel = el('button', 'd-btn d-btn-solid', '返回')
    cancel.type = 'button'
    cancel.addEventListener('click', backToManage)
    acts.appendChild(cancel)
    var next = el('button', 'd-btn d-btn-off', '下一步')
    next.type = 'button'
    next.disabled = true
    acts.appendChild(next)
    dw.appendChild(acts)
    dw.appendChild(el('div', 'dw-note', '下一步已禁用：暂无其他可用记忆插件，无法继续更换。'))

    try { if (back.focus) back.focus() } catch (_) {}
  }

  function openPluginSwitch() {
    S.drawerPage = 'switch'
    renderDrawer()
  }
  function backToManage() {
    S.drawerPage = 'manage'
    renderDrawer()
  }

  // ---------- 管理抽屉 ----------
  function renderDrawer() {
    if (S.drawerPage === 'switch') { renderPluginSwitch(); return }
    var dw = $('memDrawer')
    clear(dw)
    var head = el('div', 'dw-head')
    head.appendChild(el('h2', '', '记忆管理'))
    var close = el('button', 'dw-close', '×')
    close.type = 'button'
    close.addEventListener('click', closeDrawer)
    head.appendChild(close)
    dw.appendChild(head)

    var s0 = el('div', 'dw-sec')
    s0.appendChild(el('h4', '', '查看范围'))
    s0.appendChild(el('div', 'dw-space', S.source === 'local'
      ? ('本地项目空间：' + (S.spaceName || S.spaceId) + (S.viewMode === 'view' ? '（查看模式 · 只读）' : '（可写）'))
      : '只读投影默认视图（接口未提供空间隔离契约，条目来自同一默认作用域）'))
    dw.appendChild(s0)

    // 会话与绑定状态：身份与绑定事实均来自 /session/context；查看范围不参与绑定呈现。
    var sb = el('div', 'dw-sec')
    sb.appendChild(el('h4', '', '会话与绑定'))
    var sc = S.sessionContext || {}
    var bf = S.bindingFacts || {}
    var shownRevision = bf.revision != null ? bf.revision : S.bindingRevision
    sb.appendChild(dwkv('当前会话', sc.sessionId || '未获取宿主会话上下文'))
    sb.appendChild(dwkv('会话创建时间', sc.sessionCreatedAt ? fmtTime(sc.sessionCreatedAt) : '—'))
    sb.appendChild(dwkv('绑定空间', bindingFactLabel()))
    sb.appendChild(dwkv('绑定修订', shownRevision != null ? ('r' + shownRevision) : '未获取（点刷新重试）'))
    var bindActions = el('div', 'd-actions')
    if (S.viewMode === 'view') {
      sb.appendChild(el('div', 'dw-note', '查看模式（只读）不提供写操作：绑定/改绑/解绑入口不可用。'))
    } else {
      ;['bind', 'rebind', 'unbind'].forEach(function (act) {
        var btn = el('button', 'd-btn', act === 'bind' ? '绑定' : (act === 'rebind' ? '改绑' : '解绑'))
        btn.type = 'button'
        btn.addEventListener('click', function () { bindingAction(act) })
        bindActions.appendChild(btn)
      })
    }
    var refreshBtn = el('button', 'd-btn', '刷新状态')
    refreshBtn.type = 'button'
    refreshBtn.addEventListener('click', async function () {
      await Promise.all([loadSessionContext(), loadRevision()])
      renderDrawer()
    })
    bindActions.appendChild(refreshBtn)
    sb.appendChild(bindActions)
    sb.appendChild(el('div', 'dw-note', '绑定写操作带 expectedRevision；版本冲突会给出可读提示并刷新。sessionId 仅作目标，不因传入偷改绑定。'))
    dw.appendChild(sb)

    // 待确认候选：读取独立只读；确认/拒绝/手动 run 只在可写管理态给出。
    var dc = el('div', 'dw-sec mem-distill-sec')
    dc.appendChild(el('h4', '', '待确认候选（手动提炼）'))
    dc.appendChild(dwkv('当前空间', S.source === 'local' ? (S.spaceName || S.spaceId) : '请选择本地项目空间'))
    dc.appendChild(dwkv('待确认', String(distillPendingCount())))
    dc.appendChild(dwkv('适配器', distillStatusText()))
    var dacts = el('div', 'd-actions')
    if (S.source === 'local') {
      var viewC = el('button', 'd-btn', '查看待确认候选')
      viewC.type = 'button'
      viewC.addEventListener('click', openDistillCandidateList)
      dacts.appendChild(viewC)
      if (S.viewMode === 'view') {
        dc.appendChild(el('div', 'dw-note', '查看模式（只读）：候选可查看，确认/拒绝与手动提炼入口已收起。'))
      } else {
        var runC = el('button', 'd-btn', '手动提炼一次')
        runC.type = 'button'
        runC.addEventListener('click', runDistill)
        dacts.appendChild(runC)
      }
      dc.appendChild(dacts)
      if (S.distill.loadState === 'loading') {
        dc.appendChild(el('div', 'dw-note', '正在读取当前空间的待确认候选…'))
      } else if (S.distill.loadState === 'error') {
        dc.appendChild(el('div', 'dw-note', '候选读取失败：' + (S.distill.error || '未知错误') + '。正式记忆列表与写入能力保持原状。'))
      } else if (S.distill.loadState === 'empty') {
        dc.appendChild(el('div', 'dw-note', '当前空间暂无待确认候选（读取成功；确认/拒绝后会自动刷新）。'))
      } else if (S.distill.candidates.length) {
        S.distill.candidates.forEach(function (c) {
          var row = el('button', 'd-btn mem-distill-row', '查看候选 · ' + (firstLine(c.title) || '未命名候选'))
          row.type = 'button'
          row.addEventListener('click', function () { selectDistill(c.candidateId) })
          dc.appendChild(row)
        })
      }
      dc.appendChild(el('div', 'dw-note', '手动提炼是一次性入口，不是自动订阅；候选确认前不是正式记忆，也不参与回答。'))
    } else {
      dc.appendChild(el('div', 'dw-note', '候选与当前本地空间绑定。选择本地项目空间后可查看候选与手动提炼状态。'))
    }
    dw.appendChild(dc)

    // 人物管理：create / update（改名+别名）/ history，稳定 personId，同名不合并。
    var pm = el('div', 'dw-sec')
    pm.appendChild(el('h4', '', '人物管理（当前空间）'))
    if (S.spaceId) {
      if (S.viewMode === 'view') {
        pm.appendChild(el('div', 'dw-note', '查看模式（只读）不提供写操作：创建人物与改名/别名入口不可用，人物历史仍可查看。'))
      } else {
        var addP = el('button', 'd-btn', '+ 创建人物')
        addP.type = 'button'
        addP.addEventListener('click', openPersonCreateForm)
        pm.appendChild(addP)
      }
      if (S.people.length) {
        S.people.forEach(function (person) {
          var prow = el('div', 'dw-plugin')
          prow.appendChild(el('b', '', person.displayName))
          prow.appendChild(el('span', 'st', 'r' + (person.revision || 0)))
          if (S.viewMode !== 'view') {
            var edit = el('button', 'd-btn', '改名/别名')
            edit.type = 'button'
            edit.addEventListener('click', function () { openPersonUpdateForm(person) })
            prow.appendChild(edit)
          }
          var hist = el('button', 'd-btn', '历史')
          hist.type = 'button'
          hist.addEventListener('click', function () { openPersonHistoryForm(person) })
          prow.appendChild(hist)
          pm.appendChild(prow)
        })
      } else if (S.viewMode !== 'view') {
        pm.appendChild(el('div', 'dw-note', '当前空间暂无人物；创建后可在保存/纠错表单中关联。'))
      }
    } else {
      pm.appendChild(el('div', 'dw-note', '请先选择一个本地项目空间。'))
    }
    dw.appendChild(pm)

    var b = S.binding || {}
    var s1 = el('div', 'dw-sec')
    s1.appendChild(el('h4', '', '绑定与目录（可核实信息）'))
    s1.appendChild(dwkv('宿主', b.profile || '未核实'))
    s1.appendChild(dwkv('端口', b.port != null ? String(b.port) : '未核实'))
    s1.appendChild(dwkv('数据目录', S.source === 'local' ? '内置本地核心（每空间独立 SQLite，路径由可信绑定解析，不在此暴露绝对路径）' : '当前接口未提供目录路径；可核实来源指针：events-projection · region=memory'))
    s1.appendChild(dwkv('写入', S.source === 'local' ? '开启（本地项目空间，来源+当前版本+历史同事务）' : '关闭（readOnly / writebackMode=off）'))
    dw.appendChild(s1)

    var s2 = el('div', 'dw-sec mem-provider-sec')
    s2.appendChild(el('h4', '', '记忆插件 · 全局设置'))
    s2.appendChild(el('div', 'dw-note', '全局统一使用一个记忆插件，适用于所有现有空间和以后新建空间；各空间记忆数据仍独立管理。'))
    s2.appendChild(plugin('只读记忆投影（events-projection）', S.source === 'readonly', S.source === 'readonly' ? '只读来源' : '历史来源'))
    s2.appendChild(plugin('当前：' + providerDisplayName(), S.memEnabled, S.memEnabled ? '当前使用' : '未接入 / 未绑定'))
    var chg = el('button', 'd-btn d-btn-solid', '更换记忆插件')
    chg.type = 'button'
    chg.addEventListener('click', openPluginSwitch)
    s2.appendChild(chg)
    s2.appendChild(el('div', 'dw-note', '更换页仅作查看，本页不执行安装、切换插件或迁移真实数据。'))
    dw.appendChild(s2)

    var s3 = el('div', 'dw-sec')
    s3.appendChild(el('h4', '', '新记忆默认策略'))
    var radios = el('div', 'dw-radio-row')
    radios.appendChild(radio('普通保留（允许自动归档）', '保存时可逐条选择', false))
    radios.appendChild(radio('固定保留（不自动归档）', '保存时可逐条选择', false))
    s3.appendChild(radios)
    s3.appendChild(el('div', 'dw-note', '普通/固定互斥，参与回答独立；自动归档调度未实现，字段存在不等于已运行。'))
    dw.appendChild(s3)

    var s4 = el('div', 'dw-sec')
    s4.appendChild(el('h4', '', '参与回答'))
    var chk = el('div', 'dw-check')
    chk.appendChild(el('span', 'cb', ''))
    chk.appendChild(el('span', '', '新记忆默认不参与回答（逐条保存时选择）'))
    chk.appendChild(el('span', 'st', S.source === 'local' ? '逐条可设' : '未接入 / 未知'))
    s4.appendChild(chk)
    s4.appendChild(el('div', 'dw-note', '独立开关；上下文自动注入未实现，不宣称已注入模型。'))
    dw.appendChild(s4)

    var s5 = el('div', 'dw-sec')
    s5.appendChild(el('h4', '', '更多（未接入）'))
    ;['归档', '同空间合并', '删除', '跨空间查询', '自动采集', '自动订阅式提炼'].forEach(function (x) {
      s5.appendChild(el('span', 'dw-disabled', x + ' · 未接入'))
    })
    s5.appendChild(el('div', 'dw-note', '这些能力需要后续写入/调度契约；本块不实现，不做遗忘曲线与一键清空。'))
    dw.appendChild(s5)
  }

  function dwkv(k, v) {
    var row = el('div', 'dw-kv')
    row.appendChild(el('span', 'k', k))
    row.appendChild(el('span', 'v', v))
    return row
  }
  function plugin(name, on, st) {
    var row = el('div', 'dw-plugin')
    row.appendChild(el('span', 'dot' + (on ? '' : ' off'), ''))
    row.appendChild(el('b', '', name))
    row.appendChild(el('span', 'st', st))
    return row
  }
  function radio(title, sub, on) {
    var row = el('div', 'dw-radio' + (on ? ' is-on' : ''))
    row.appendChild(el('span', 'rc', ''))
    var t = el('span', 'rt')
    t.appendChild(el('b', '', title))
    t.appendChild(el('small', '', sub))
    row.appendChild(t)
    return row
  }
  function closeDrawer() {
    S.drawerPage = 'manage'
    $('memDrawer').hidden = true
    var m = $('memDrawer').previousElementSibling
    if (m && m.classList.contains('mem-mask')) m.remove()
  }
  function openDrawer() {
    S.drawerPage = 'manage'
    renderDrawer()
    var dw = $('memDrawer')
    var mask = el('div', 'mem-mask')
    mask.addEventListener('click', closeDrawer)
    dw.parentNode.insertBefore(mask, dw)
    dw.hidden = false
  }

  // ---------- 绑定事件 ----------
  Array.prototype.forEach.call(app.querySelectorAll('.app-tab'), function (t) {
    t.addEventListener('click', function () { setView(t.getAttribute('data-view')) })
  })
  // 父窗口会话标识与握手纪元：回发时携带，父窗口据此丢弃迟到响应。
  var currentSessionId = null
  var handshakeEpoch = 0
  $('memBack').addEventListener('click', function () {
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({
          type: 'fish-brain:navigate', view: 'chat',
          sessionId: currentSessionId, epoch: handshakeEpoch
        }, window.location.origin)
      }
    } catch (_) {}
  })
  $('memManage').addEventListener('click', openDrawer)
  // Esc：更换页先返回记忆管理；抽屉内其余情况关闭抽屉。模态框自行处理，不抢焦点。
  if (document.addEventListener) document.addEventListener('keydown', function (e) {
    if (!e || e.key !== 'Escape') return
    if (mem.querySelector('.mem-modal')) return
    var dw = $('memDrawer')
    if (!dw || dw.hidden) return
    if (S.drawerPage === 'switch') backToManage()
    else closeDrawer()
  })
  $('memLoc').addEventListener('click', function () {
    toast(S.source === 'local' ? '内置本地核心：每空间独立 SQLite，路径由可信绑定解析，不在此暴露绝对路径。' : '只读投影未返回数据目录路径；来源为 events-projection 的脱敏摘要，不代表已启用自主记忆核心。')
  })
  var spacePop = $('memSpacePop')
  $('memSpace').addEventListener('click', function (e) {
    e.stopPropagation()
    var showing = !spacePop.hidden
    spacePop.hidden = showing
    $('memSpace').setAttribute('aria-expanded', showing ? 'false' : 'true')
    if (!showing) renderSpacePop()
  })
  document.addEventListener('click', function (e) {
    if (!spacePop.hidden && !spacePop.contains(e.target) && e.target !== $('memSpace')) {
      spacePop.hidden = true
      $('memSpace').setAttribute('aria-expanded', 'false')
    }
  })
  var searchTimer = null
  $('memSearch').addEventListener('input', function (e) {
    S.query = e.target.value || ''
    clearTimeout(searchTimer)
    searchTimer = setTimeout(function () {
      if (S.source === 'local') { S.loadState = 'idle'; loadLocal() }
      else if (S.loadState === 'ok') {
        var list = visibleNodes()
        if (S.sel && !list.some(function (n) { return n.id === S.sel })) { S.sel = null; renderDetail() }
        renderList()
      }
    }, 180)
  })
  function onFilter(e, key) {
    S[key] = e.target.value
    if (S.source === 'local') { S.loadState = 'idle'; loadLocal() }
    else if (S.loadState === 'ok') renderList()
  }
  $('memTime').addEventListener('change', function (e) { onFilter(e, 'time') })
  $('memKind').addEventListener('change', function (e) { onFilter(e, 'kind') })
  $('memStatus').addEventListener('change', function (e) { onFilter(e, 'status') })
  $('memPerson').addEventListener('change', function (e) { onFilter(e, 'person') })
  $('memTopic').addEventListener('change', function (e) { onFilter(e, 'topic') })

  // ---------- iframe ↔ 父窗口握手 ----------
  // 只接受同源且来自父窗口的消息；回发一律使用精确 targetOrigin。
  // 会话切换时清掉旧视图上下文，旧会话的迟到响应不得覆盖当前视图。
  function onParentMessage(event) {
    try {
      if (!event || event.origin !== window.location.origin) return
      if (event.source !== window.parent) return
      var msg = event.data
      if (!msg || msg.type !== 'fish-brain:session') return
      var nextSession = (msg.sessionId === undefined || msg.sessionId === null) ? null : String(msg.sessionId)
      var nextEpoch = Number(msg.epoch || 0)
      if (nextEpoch < handshakeEpoch) return
      if (nextSession === currentSessionId && nextEpoch === handshakeEpoch) return
      currentSessionId = nextSession
      handshakeEpoch = nextEpoch
      // 会话切换递增真实网络请求代际号：迟到的旧会话响应不得覆盖新状态。
      bumpEpoch()
      S.sessionId = nextSession
      S.nodes = []
      S.sel = null
      S.loadState = 'idle'
      S.errorMessage = ''
      S.sessionContext = null
      S.bindingFacts = null
      S.bindingRevision = null
      S.bindingCreatedAt = null
      S.selectedMessage = null
      S.msgPreview = { beforeSeq: null, nextBeforeSeq: null, hasMore: false, messages: [], loading: false }
      S.distill.candidates = []
      S.distill.status = null
      S.distill.loadState = 'idle'
      S.distill.error = ''
      S.distill.selectedId = null
      renderAll()
      if (S.source === 'local' && S.spaceId) { loadLocal(); loadDistillData() }
      try {
        if (window.parent && window.parent !== window) {
          window.parent.postMessage({
            type: 'fish-brain:session-ack', sessionId: currentSessionId, epoch: handshakeEpoch
          }, window.location.origin)
        }
      } catch (_) {}
    } catch (_) {}
  }
  if (window.addEventListener) window.addEventListener('message', onParentMessage)
  function cleanupHandshake() {
    if (window.removeEventListener) window.removeEventListener('message', onParentMessage)
    if (searchTimer) clearTimeout(searchTimer)
  }
  if (window.addEventListener) window.addEventListener('pagehide', cleanupHandshake)

  // ---------- 验收探针 ----------
  try {
    window.__fishBrainMemory = {
      get state() {
        return { view: S.view, source: S.source, loadState: S.loadState, sel: S.sel, query: S.query,
          time: S.time, kind: S.kind, status: S.status, person: S.person, topic: S.topic,
          people: S.people.length, topics: S.topics.length, facets: S.facets,
          sessionId: S.sessionId, lastQueryVia: S.lastQueryVia,
          count: S.nodes.length, memEnabled: S.memEnabled, spaceId: S.spaceId, spaces: S.spaces.length,
          capabilities: S.capabilities, messagePreview: messagePreviewEnabled(),
          sessionContext: S.sessionContext, bindingFacts: S.bindingFacts, bindingRevision: S.bindingRevision,
          viewMode: S.viewMode, drawerPage: S.drawerPage, reqEpoch: S.reqEpoch,
          msgPreview: S.msgPreview, selectedMessage: S.selectedMessage,
          distill: {
            loadState: S.distill.loadState, error: S.distill.error,
            selectedId: S.distill.selectedId, status: S.distill.status,
            candidates: S.distill.candidates.slice(), pendingCount: distillPendingCount()
          } }
      },
      nodes: function () { return S.nodes.map(function (n) { return { id: n.id, title: firstLine(n.titleZh), status: n.status, kind: n.kind } }) },
      visible: function () { return visibleNodes().map(function (n) { return n.id }) },
      people: function () { return S.people.slice() },
      topics: function () { return S.topics.slice() },
      select: select,
      setView: setView,
      setViewMode: setViewMode,
      openPluginSwitch: openPluginSwitch,
      backToManage: backToManage,
      closeDrawer: closeDrawer,
      chooseSource: chooseSource,
      reload: load,
      openSaveForm: openSaveForm,
      openCorrection: openCorrection,
      openParticipation: openParticipation,
      openMessagePicker: openMessagePicker,
      bindingAction: bindingAction,
      loadDistillCandidates: loadDistillData,
      runDistill: runDistill,
      selectDistill: selectDistill,
      openDistillCandidateList: openDistillCandidateList,
      openDistillConfirmForm: openDistillConfirmForm,
      distillReject: distillReject,
      openPersonCreateForm: openPersonCreateForm,
      openPersonUpdateForm: openPersonUpdateForm,
      openPersonHistoryForm: openPersonHistoryForm,
      setSessionContext: function (s) { S.sessionContext = s; S.sessionId = (s && s.sessionId) || S.sessionId },
      spaces: function () { return S.spaces.slice() }
    }
  } catch (_) {}

  var initial = /[?&]view=memory(?:[&#]|$)/.test(location.search) ? 'memory' : 'brain'
  setView(initial, { silent: true })
  probeCapabilities()
})()
