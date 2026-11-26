/* 鱼的脑 · 记忆工作台视图（正式插件）
 * 只读：数据来源 /api/fish-brain/events-projection 的 memory region。
 * 不写入、不切换空间、不切换插件；当前只读契约缺失的能力明确禁用并标注「未接入」。
 * 不把演示条目当用户记忆：列表完全来自真实只读投影，无内置示例数据。 */
(function () {
  'use strict'
  var ENDPOINT = '/api/fish-brain/events-projection'
  var SCHEMA = 'fish-brain-events-projection-v1'

  var $ = function (id) { return document.getElementById(id) }
  var app = $('app')
  var mem = $('mem')
  if (!app || !mem) return

  var S = {
    view: 'brain',
    nodes: [],
    binding: null,
    sel: null,
    query: '',
    time: 'all',
    kind: 'all',
    status: 'all',
    loadState: 'idle', // idle | loading | ok | empty | nomatch | error | conflict
    detailOpen: false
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
      // 星图从隐藏转为可见，通知画布重新测量尺寸（app.js 监听 window resize）
      try { window.dispatchEvent(new Event('resize')) } catch (_) {}
    }
    if (!(opts && opts.silent) && history.replaceState) {
      try { history.replaceState(null, '', '?view=' + view) } catch (_) {}
    }
  }

  // ---------- 数据加载 ----------
  async function load() {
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
      // 读取失败（个别节点摘要缺失）按「冲突」提示：字段不全，不冒称完整
      if (S.nodes.length && S.nodes.every(function (n) { return !n.summaryZh })) {
        S.loadState = 'conflict'
      }
    } catch (err) {
      S.loadState = 'error'
      S.errorMessage = String(err && err.message ? err.message : err)
    }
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
  function renderAll() { renderFooter(); renderList(); renderDetail() }

  function renderFooter() {
    var b = S.binding
    var text = '来源：只读投影（events-projection · 脱敏摘要）　｜　自主记忆核心：未接入'
    if (b && (b.profile || b.port)) text = '来源：只读投影 · ' + (b.profile || '') + (b.port ? ' @' + b.port : '') + '（脱敏摘要）　｜　自主记忆核心：未接入'
    $('memFootText').textContent = text
  }

  function renderList() {
    var host = $('memList')
    clear(host)
    if (S.loadState === 'loading') {
      host.appendChild(stateBlock('正在读取记忆…', '从只读投影加载记忆条目。'))
      return
    }
    if (S.loadState === 'error') {
      host.appendChild(stateBlock('读取失败', '无法从只读入口加载记忆：' + (S.errorMessage || '未知错误') + '。未显示任何演示数据。', 'is-error'))
      return
    }
    if (S.loadState === 'conflict') {
      host.appendChild(stateBlock('投影不完整', '只读投影缺少可展示的记忆摘要，未冒称完整内容。请稍后重试。', 'is-warn'))
      return
    }
    if (S.loadState === 'empty') {
      host.appendChild(stateBlock('暂无记忆', '当前只读后端没有处于 active 的记忆条目。本页不会用演示数据填充。'))
      return
    }
    var list = visibleNodes()
    if (!list.length) {
      host.appendChild(stateBlock('无匹配记忆', '当前只读投影范围内没有符合筛选条件的记忆。可调整搜索或筛选条件。'))
      return
    }
    list.forEach(function (n) {
      var b = el('button', 'mem-item' + (S.sel === n.id ? ' is-on' : ''))
      b.type = 'button'
      b.appendChild(el('span', 'mem-item-title', firstLine(n.titleZh) || '未命名记忆'))
      var sum = el('span', 'mem-item-sum', n.summaryZh || '（只读投影未提供摘要）')
      b.appendChild(sum)
      var meta = el('span', 'mem-item-meta')
      if (n.kind) meta.appendChild(el('span', 'mem-tag', n.kind))
      if (n.status) {
        var sm = el('span', 'mem-tag status ' + (n.status === 'active' ? 'status-active' : 'status-other'), n.status)
        meta.appendChild(sm)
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
    var n = currentNode()
    if (!n) {
      var e = el('div', 'd-empty')
      e.appendChild(el('h3', '', '选择一条记忆查看详情'))
      e.appendChild(el('p', '', '详情来自只读投影的脱敏摘要；原文正文、来源定位与纠错写入当前均未接入。'))
      host.appendChild(e)
      return
    }
    var h = el('div', 'd-h')
    var h2 = el('h2', '', firstLine(n.titleZh) || '未命名记忆')
    h.appendChild(h2)
    if (n.kind) h.appendChild(el('span', 'd-kind', n.kind))
    host.appendChild(h)

    var sec = el('div', 'd-sec')
    sec.appendChild(el('h5', '', '摘要（脱敏）'))
    sec.appendChild(el('div', 'd-summary' + (n.summaryZh ? '' : ' is-missing'), n.summaryZh || '只读投影未提供摘要；原文正文不返回。'))
    host.appendChild(sec)

    var meta = el('div', 'd-sec')
    meta.appendChild(el('h5', '', '属性'))
    meta.appendChild(kv('记忆类型', n.kind || '—'))
    meta.appendChild(kv('状态', n.status || '—'))
    meta.appendChild(kv('记录时间', fmtTime(n.at), true))
    meta.appendChild(kv('来源', safeRef(n.sourceRef), true))
    if (n.sourceSha256) meta.appendChild(kv('来源指纹', String(n.sourceSha256).slice(0, 12), true))
    meta.appendChild(kv('隐私级别', n.privacyClass || 'redacted'))
    host.appendChild(meta)

    var src = el('div', 'd-sec')
    src.appendChild(el('h5', '', '来源摘录与形成记录'))
    src.appendChild(el('div', 'd-quote', n.summaryZh || '（只读投影未提供可展示的来源摘录）'))
    var hist = el('div', 'd-hist')
    hist.style.marginTop = '10px'
    var row = el('div', 'd-hist-row')
    row.appendChild(el('span', 'd-hist-time', fmtTime(n.at)))
    row.appendChild(el('span', 'd-hist-desc', '记录时间（只读投影提供）'))
    hist.appendChild(row)
    var row2 = el('div', 'd-hist-row')
    row2.appendChild(el('span', 'd-hist-time', '—'))
    row2.appendChild(el('span', 'd-hist-desc', '原文与独立修改历史未接入；来源性质（原文 / 提炼 / 推断）当前只读契约不提供。'))
    hist.appendChild(row2)
    src.appendChild(hist)
    host.appendChild(src)

    var rel = el('div', 'd-sec')
    rel.appendChild(el('h5', '', '关联记忆'))
    var rels = Array.isArray(n.relationRefs) ? n.relationRefs : []
    if (rels.length) {
      rels.forEach(function (r) {
        var rb = el('div', 'd-rel', typeof r === 'string' ? safeRef(r) : safeRef(r && r.id))
        rel.appendChild(rb)
      })
    } else {
      rel.appendChild(el('div', 'd-rel is-empty', '当前条目未标记关联；关联检索能力未接入。'))
    }
    host.appendChild(rel)

    var act = el('div', 'd-sec')
    act.appendChild(el('h5', '', '操作'))
    var acts = el('div', 'd-actions')
    var viewBtn = el('button', 'd-btn', '查看来源')
    viewBtn.type = 'button'
    viewBtn.addEventListener('click', function () { toast('来源位置：' + safeRef(n.sourceRef) + '（只读，不返回原文正文）') })
    acts.appendChild(viewBtn)
    var fixBtn = el('button', 'd-btn', '纠错')
    fixBtn.type = 'button'; fixBtn.disabled = true; fixBtn.title = '当前只读契约无写入能力'
    acts.appendChild(fixBtn)
    acts.appendChild(el('span', 'mem-pop-badge', '纠错写入未接入'))
    act.appendChild(acts)
    host.appendChild(act)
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
    toast._t = setTimeout(function () { t.hidden = true }, 2600)
  }

  // ---------- 空间面板 ----------
  function renderSpacePop() {
    var pop = $('memSpacePop')
    clear(pop)
    pop.appendChild(el('div', 'mem-pop-h', '查看范围（只读展示，无空间隔离契约）'))
    var cur = el('div', 'mem-pop-item is-on')
    cur.appendChild(el('i', ''))
    var cs = el('span', '', '只读投影（当前视图）')
    cur.appendChild(cs)
    cur.appendChild(el('span', 'mem-pop-badge', '当前'))
    pop.appendChild(cur)
    var other = el('div', 'mem-pop-item disabled')
    other.appendChild(el('i', ''))
    other.appendChild(el('span', '', '其他空间'))
    other.appendChild(el('span', 'mem-pop-badge', '未接入'))
    pop.appendChild(other)
    var cross = el('div', 'mem-pop-item disabled')
    cross.appendChild(el('span', '', '跨空间查找'))
    cross.appendChild(el('span', 'mem-pop-badge', '未接入'))
    pop.appendChild(cross)
    pop.appendChild(el('div', 'mem-pop-note', '当前只读投影不提供空间隔离与跨空间查询契约，空间切换与跨空间查找均不可用。本页不切换到任何未接入的后端。'))
  }

  // ---------- 管理抽屉 ----------
  function renderDrawer() {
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
    s0.appendChild(el('div', 'dw-space', '只读投影默认视图（接口未提供空间隔离契约，条目来自同一默认作用域）'))
    dw.appendChild(s0)

    var b = S.binding || {}
    var s1 = el('div', 'dw-sec')
    s1.appendChild(el('h4', '', '绑定与目录（可核实信息）'))
    s1.appendChild(dwkv('宿主', b.profile || '未核实'))
    s1.appendChild(dwkv('端口', b.port != null ? String(b.port) : '未核实'))
    s1.appendChild(dwkv('数据目录', '当前接口未提供目录路径；可核实来源指针：events-projection · region=memory'))
    s1.appendChild(dwkv('写入', '关闭（readOnly / writebackMode=off）'))
    dw.appendChild(s1)

    var s2 = el('div', 'dw-sec')
    s2.appendChild(el('h4', '', '记忆插件'))
    s2.appendChild(plugin('只读记忆投影（events-projection）', true, '当前'))
    s2.appendChild(plugin('自主记忆核心 / 外部后端', false, '候选 · 未接入'))
    s2.appendChild(el('div', 'dw-note', '候选后端在当前只读契约下不可切换；本页不执行安装、切换或写入。'))
    dw.appendChild(s2)

    var s3 = el('div', 'dw-sec')
    s3.appendChild(el('h4', '', '新记忆默认策略（接口未提供配置）'))
    var radios = el('div', 'dw-radio-row')
    radios.appendChild(radio('普通保留（允许自动归档）', '接口未返回策略配置，未接入 / 未知', false))
    radios.appendChild(radio('固定保留（不自动归档）', '接口未返回策略配置，未接入 / 未知', false))
    s3.appendChild(radios)
    s3.appendChild(el('div', 'dw-note', '两项为独立功能口径展示，只读接口未返回实际配置，均不预勾为已生效。已有记忆逐条设置；固定保留不等于每次注入。'))
    dw.appendChild(s3)

    var s4 = el('div', 'dw-sec')
    s4.appendChild(el('h4', '', '参与回答'))
    var chk = el('div', 'dw-check')
    var cb = el('span', 'cb', '')
    chk.appendChild(cb)
    chk.appendChild(el('span', '', '新记忆默认参与回答'))
    chk.appendChild(el('span', 'st', '未接入 / 未知'))
    s4.appendChild(chk)
    s4.appendChild(el('div', 'dw-note', '独立开关，与保留策略互斥项分开；只读接口未返回实际配置，不预勾为已开启。'))
    dw.appendChild(s4)

    var s5 = el('div', 'dw-sec')
    s5.appendChild(el('h4', '', '更多（未接入）'))
    ;['归档', '停止参与', '同空间合并', '删除'].forEach(function (x) {
      s5.appendChild(el('span', 'dw-disabled', x + ' · 未接入'))
    })
    s5.appendChild(el('div', 'dw-note', '这些操作需要写入契约；当前只读视图全部禁用，且不做遗忘曲线、不提供一键清空。'))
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
    $('memDrawer').hidden = true
    var m = $('memDrawer').previousElementSibling
    if (m && m.classList.contains('mem-mask')) m.remove()
  }
  function openDrawer() {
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
  $('memBack').addEventListener('click', function () {
    try { window.parent && window.parent.postMessage({ type: 'fish-brain:navigate', view: 'chat' }, '*') } catch (_) {}
  })
  $('memManage').addEventListener('click', openDrawer)
  $('memLoc').addEventListener('click', function () { toast('只读投影未返回数据目录路径；来源为 events-projection 的脱敏摘要，不代表已启用自主记忆核心。') })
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
  $('memSearch').addEventListener('input', function (e) {
    S.query = e.target.value || ''
    if (S.loadState === 'ok') {
      var list = visibleNodes()
      if (S.sel && !list.some(function (n) { return n.id === S.sel })) { S.sel = null; renderDetail() }
      renderList()
    }
  })
  $('memTime').addEventListener('change', function (e) { S.time = e.target.value; if (S.loadState === 'ok') renderList() })
  $('memKind').addEventListener('change', function (e) { S.kind = e.target.value; if (S.loadState === 'ok') renderList() })
  $('memStatus').addEventListener('change', function (e) { S.status = e.target.value; if (S.loadState === 'ok') renderList() })

  // ---------- 只读验收探针 ----------
  try {
    window.__fishBrainMemory = {
      get state() {
        return { view: S.view, loadState: S.loadState, sel: S.sel, query: S.query, time: S.time, kind: S.kind, status: S.status, count: S.nodes.length }
      },
      nodes: function () { return S.nodes.map(function (n) { return { id: n.id, title: firstLine(n.titleZh), status: n.status, kind: n.kind } }) },
      visible: function () { return visibleNodes().map(function (n) { return n.id }) },
      select: select,
      setView: setView,
      reload: load
    }
  } catch (_) {}

  var initial = /[?&]view=memory(?:[&#]|$)/.test(location.search) ? 'memory' : 'brain'
  setView(initial, { silent: true })
})()
