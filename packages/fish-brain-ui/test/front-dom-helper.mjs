// 轻量 DOM 替身：只为在 node:test 里驱动真实 assets/js/memory.js / lib/client.js。
// 不模拟布局与样式，只保证元素树、事件与属性操作可用于验收断言。

function makeEl(tag) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    id: '',
    children: [],
    parentNode: null,
    attrs: {},
    classes: new Set(),
    style: {},
    textContent: '',
    value: '',
    placeholder: '',
    rows: 0,
    type: '',
    hidden: false,
    disabled: false,
    listeners: new Map(),
    ownerDocument: null,
    get className() { return Array.from(this.classes).join(' ') },
    set className(v) { this.classes = new Set(String(v || '').split(/\s+/).filter(Boolean)) },
    get firstChild() { return this.children[0] || null },
    get previousElementSibling() { return null },
    get classList() {
      const s = this.classes
      return {
        add: (n) => s.add(n),
        remove: (n) => s.delete(n),
        contains: (n) => s.has(n),
        toggle: (n, force) => {
          if (force === undefined) { if (s.has(n)) s.delete(n); else s.add(n) }
          else if (force) s.add(n); else s.delete(n)
          return s.has(n)
        }
      }
    },
    appendChild(c) {
      if (c.parentNode) c.parentNode.removeChild(c)
      this.children.push(c); c.parentNode = this
      // 真实 select 会自动选中第一个 option；替身在这里补齐该行为。
      if (this.tagName === 'SELECT' && !this.value && c.tagName === 'OPTION' && c.value) this.value = c.value
      return c
    },
    insertBefore(c, ref) {
      if (c.parentNode) c.parentNode.removeChild(c)
      const i = ref ? this.children.indexOf(ref) : -1
      if (i < 0) return this.appendChild(c)
      this.children.splice(i, 0, c); c.parentNode = this
      return c
    },
    removeChild(c) {
      const i = this.children.indexOf(c)
      if (i >= 0) this.children.splice(i, 1)
      c.parentNode = null
      return c
    },
    remove() { if (this.parentNode) this.parentNode.removeChild(this) },
    setAttribute(k, v) { this.attrs[k] = String(v) },
    getAttribute(k) { return this.attrs[k] === undefined ? null : this.attrs[k] },
    addEventListener(t, fn) {
      const a = this.listeners.get(t) || []
      a.push(fn); this.listeners.set(t, a)
    },
    removeEventListener(t, fn) {
      const a = this.listeners.get(t) || []
      const i = a.indexOf(fn)
      if (i >= 0) a.splice(i, 1)
    },
    dispatch(type, extra = {}) {
      const ev = Object.assign({ type, target: this, preventDefault() {}, stopPropagation() {} }, extra)
      ;(this.listeners.get(type) || []).slice().forEach((fn) => fn(ev))
    },
    querySelectorAll(sel) { return collect(this, sel) },
    querySelector(sel) { return collect(this, sel)[0] || null },
    contains(n) {
      let p = n
      while (p) { if (p === this) return true; p = p.parentNode }
      return false
    },
    getBoundingClientRect() { return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 } },
    blur() {}
  }
  return el
}

function matches(el, sel) {
  const s = String(sel || '')
  if (s.startsWith('.')) return el.classes.has(s.slice(1))
  if (s.startsWith('#')) return el.id === s.slice(1)
  return el.tagName === s.toUpperCase()
}

function collect(root, sel) {
  const out = []
  const walk = (n) => {
    for (const c of n.children) {
      if (matches(c, sel)) out.push(c)
      walk(c)
    }
  }
  walk(root)
  return out
}

export function makeDom(ids = []) {
  const doc = makeEl('#document')
  doc.createElement = (tag) => { const e = makeEl(tag); e.ownerDocument = doc; return e }
  const byId = new Map()
  for (const id of ids) {
    const e = doc.createElement('div')
    e.id = id
    byId.set(id, e)
    doc.appendChild(e)
  }
  const appRo = doc.createElement('span')
  appRo.className = 'app-ro'
  doc.appendChild(appRo)
  doc.getElementById = (id) => byId.get(id) || null
  doc.querySelector = (sel) => collect(doc, sel)[0] || null
  doc.querySelectorAll = (sel) => collect(doc, sel)
  return { doc, byId, collect, makeEl }
}

export function makeWindow(doc, extra = {}) {
  const listeners = new Map()
  const win = {
    document: doc,
    location: { origin: 'http://127.0.0.1', search: '', href: 'http://127.0.0.1/api/fish-brain/ui' },
    history: { replaceState() {} },
    addEventListener(t, fn) { const a = listeners.get(t) || []; a.push(fn); listeners.set(t, a) },
    removeEventListener(t, fn) {
      const a = listeners.get(t) || []
      const i = a.indexOf(fn)
      if (i >= 0) a.splice(i, 1)
    },
    dispatchEvent(ev) {
      const type = ev && ev.type
      ;(listeners.get(type) || []).slice().forEach((fn) => fn(ev))
      return true
    },
    listenerCount(type) { return (listeners.get(type) || []).length },
    requestAnimationFrame(fn) { return setTimeout(fn, 0) },
    cancelAnimationFrame(id) { clearTimeout(id) },
    setTimeout, clearTimeout,
    Event, URLSearchParams, URL, Request, Response,
    ...extra
  }
  win.window = win
  win.self = win
  win.globalThis = win
  return win
}
