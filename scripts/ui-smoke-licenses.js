// Run in the native shell with --ui-smoke-licenses (no backend or network).
const require = (condition, message) => { if (!condition) throw new Error(message); };
require(location.protocol === 'file:', 'Licenses must load from the bundle');
require(['ru', 'en'].includes(document.documentElement.lang), 'Missing language');
require(document.querySelectorAll('section').length >= 20, 'Component list missing');
for (const name of ['Python', 'Cython', 'homebrew-openssl@3', 'homebrew-sqlite', 'MyChron Wi-Fi upstream']) {
  require([...document.querySelectorAll('h2')].some(h => h.textContent.startsWith(name)), `Missing ${name}`);
}
require(document.body.textContent.includes('PSF'), 'Python license text missing');
require(document.querySelector('a').href === 'https://github.com/evhandel/phasta', 'Source link missing');
require(document.documentElement.scrollWidth <= innerWidth, 'Horizontal overflow');
require(performance.getEntriesByType('resource').every(r => r.name.startsWith('file:')), 'Unexpected network resource');
const first = document.querySelector('details');
first.open = true;
require(first.querySelector('pre').getBoundingClientRect().height > 0, 'Notice cannot be expanded');
first.open = false;
return {ok: true, language: document.documentElement.lang, components: document.querySelectorAll('section').length, notices: document.querySelectorAll('details').length, offline: true};
