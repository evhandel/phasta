const assert = require('node:assert/strict');
const test = require('node:test');
const I = require('../web/i18n.js');
require('../web/i18n-shell.js');
const {updateRequiredModel} = require('../web/app.js');

// The community service answered 426 (MIN_CLIENT_VERSION in phasta-cloud): the "update required" banner.
test('update-required banner text and link come only from an upgrade_required error', () => {
  assert.equal(updateRequiredModel({code:'community_error', message:'x'}), null);
  assert.equal(updateRequiredModel(undefined), null);
  I.setLanguage('ru');
  try {
    assert.deepEqual(updateRequiredModel({code:'upgrade_required', min_version:'0.4.0', update_url:'https://apps.apple.com/app/id1'}), {
      text:'Нужно обновить Phasta: эта версия больше не поддерживается сервисом сообщества. Нужна версия 0.4.0 или новее. Локальная библиотека и анализ работают как прежде.',
      url:'https://apps.apple.com/app/id1'});
    // Without a version and with an unsafe link: text only.
    assert.deepEqual(updateRequiredModel({code:'upgrade_required', min_version:'<b>', update_url:'javascript:alert(1)'}), {
      text:'Нужно обновить Phasta: эта версия больше не поддерживается сервисом сообщества. Локальная библиотека и анализ работают как прежде.',
      url:''});
    assert.equal(updateRequiredModel({code:'upgrade_required', update_url:'http://example.com'}).url, '');
  } finally { I.setLanguage('en'); }
  assert.deepEqual(updateRequiredModel({code:'upgrade_required', min_version:'0.4'}), {
    text:'Phasta needs an update: this version is no longer supported by the community service. Version 0.4 or later is required. Your local library and analysis keep working as before.',
    url:''});
});
