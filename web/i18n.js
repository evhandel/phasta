/* SPDX-License-Identifier: GPL-3.0-or-later */
(function (global) {
  'use strict';
  const dictionaries = {ru:Object.create(null), en:Object.create(null)};
  let language = 'en';
  function register(catalog) {
    for (const code of ['ru','en']) Object.assign(dictionaries[code], catalog[code] || {});
  }
  function t(key, params = {}) {
    const pattern = dictionaries[language][key] ?? dictionaries.ru[key] ?? key;
    return String(pattern).replace(/\{([\w]+)\}/g, (match, name) => Object.prototype.hasOwnProperty.call(params,name) ? String(params[name]) : match);
  }
  function tag(strings, ...values) {
    const key = strings.reduce((result, part, index) => result + (index ? '{'+(index-1)+'}' : '') + part, '');
    return t(key, values);
  }
  // Plural forms in one key separated by "|": RU — "1 круг|2 круга|5 кругов", EN — "1 lap|2 laps".
  // The form is chosen by the UI language rules (Intl.PluralRules); extra forms are not needed.
  function plural(count, key, params = {}) {
    const forms = t(key, {count, ...params}).split('|');
    const category = new Intl.PluralRules(language === 'ru' ? 'ru-RU' : 'en-GB').select(count);
    const index = language === 'ru' ? ({one:0, few:1}[category] ?? 2) : (category === 'one' ? 0 : 1);
    return forms[Math.min(index, forms.length - 1)];
  }
  function setLanguage(code) {
    language = code === 'ru' ? 'ru' : 'en';
    if (typeof document !== 'undefined') document.documentElement.lang = language;
    return language;
  }
  function apply(root = document) {
    for (const node of root.querySelectorAll('[data-i18n]')) node.textContent=t(node.dataset.i18n);
    for (const attribute of ['aria-label','placeholder','title']) {
      for (const node of root.querySelectorAll('[data-i18n-'+attribute+']')) node.setAttribute(attribute,t(node.getAttribute('data-i18n-'+attribute)));
    }
  }
  const api = {register,t,tag,plural,setLanguage,apply,get language(){return language;},get locale(){return language==='en'?'en-GB':'ru-RU';}};
  if (typeof module !== 'undefined' && module.exports) module.exports=api;
  global.LapScopeI18n=api;
})(typeof window !== 'undefined' ? window : globalThis);
