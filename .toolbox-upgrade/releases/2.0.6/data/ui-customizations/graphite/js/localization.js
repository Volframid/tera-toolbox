'use strict';

// Bind only the original UI markup. Module metadata and log output are never
// scanned or translated; dynamically created UI text calls t() explicitly.
window.ToolboxLocale = (() => {
  const messages = window.ToolboxBridge.bootstrap.messages;
  const languages = ['ar', 'ba', 'de', 'en', 'es', 'it', 'pl', 'pt-BR', 'ru', 'tr', 'zh'];
  const bindings = [];
  let language = 'en';
  function normalize(value) {
    return languages.find(id => id.toLowerCase() === String(value || '').toLowerCase()) || 'en';
  }
  const hasOwn = Object.prototype.hasOwnProperty;
  const templateCache = new Map();
  function compileTemplate(base) {
    let tpl = templateCache.get(base);
    if (tpl !== undefined) return tpl;
    const parts = [];
    const names = [];
    const tokens = [];
    const re = /\{(\w+)\}/g;
    let last = 0, match;
    while ((match = re.exec(base)) !== null) {
      parts.push(base.slice(last, match.index));
      names.push(match[1]);
      tokens.push(match[0]);
      last = match.index + match[0].length;
    }
    if (names.length === 0) {
      tpl = null;
    } else {
      parts.push(base.slice(last));
      tpl = { parts, names, tokens };
    }
    if (templateCache.size < 512) templateCache.set(base, tpl);
    return tpl;
  }
  function t(key, values) {
    let base;
    if (language === 'en') {
      base = typeof key === 'string' ? key : String(key);
    } else {
      const entry = messages[key];
      const translated = entry && entry[language];
      base = translated ? String(translated) : (typeof key === 'string' ? key : String(key));
    }
    if (!values || base.indexOf('{') === -1) return base;
    const tpl = compileTemplate(base);
    if (tpl === null) return base;
    const { parts, names, tokens } = tpl;
    let out = parts[0];
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      out += (hasOwn.call(values, name) ? String(values[name]) : tokens[i]) + parts[i + 1];
    }
    return out;
  }
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      return node.parentElement && !node.parentElement.closest('script,style,svg') && messages[node.nodeValue.trim()] ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
    }
  });
  while (walker.nextNode()) {
    const node = walker.currentNode, value = node.nodeValue, key = value.trim();
    bindings.push(() => { if (node.isConnected) node.nodeValue = value.replace(key, () => t(key)); });
  }
  for (const element of document.querySelectorAll('[title],[aria-label],[placeholder]')) {
    for (const attribute of ['title','aria-label','placeholder']) {
      const key = element.getAttribute(attribute);
      if (messages[key]) bindings.push(() => { if (element.isConnected) element.setAttribute(attribute, t(key)); });
    }
  }
  function setLanguage(value) {
    language = normalize(value);
    document.documentElement.lang = language === 'ba' ? 'bs' : language;
    document.documentElement.dir = language === 'ar' ? 'rtl' : 'ltr';
    bindings.forEach(apply => apply());
    return language;
  }
  const saved = window.ToolboxBridge.bootstrap.config.uilanguage || 'en';
  setLanguage(saved);
  return Object.freeze({ t, setLanguage, normalize, languages: Object.freeze(languages.slice()), get language() { return language; } });
})();
