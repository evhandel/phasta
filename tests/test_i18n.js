const assert=require('node:assert/strict');
const test=require('node:test');
const fs=require('node:fs');
const I=require('../web/i18n.js');
const catalog=require('../web/i18n-shell.js');

test('English is the default and unknown codes fall back to English',()=>{
 assert.equal(I.language,'en');assert.equal(I.locale,'en-GB');
 assert.equal(I.setLanguage(undefined),'en');assert.equal(I.setLanguage('de'),'en');
 assert.equal(I.setLanguage('ru'),'ru');I.setLanguage('en');
});
test('English uses karting and motorsport vocabulary, and Russian remains available',()=>{
 I.setLanguage('en');
 for(const [ru,en] of [['Въездной','Out lap'],['Выездной','In lap'],['Трек / конфигурация','Circuit / layout'],['Шины','Tyres'],['Спортивный','Race kart'],['К лучшему, с','Gap to best, s'],['заезд в боксы','in-lap'],['выезд','out-lap']])assert.equal(I.t(ru),en);
 I.setLanguage('ru');assert.equal(I.t('Въездной'),'Въездной');assert.equal(I.locale,'ru-RU');
});
test('Parameters preserve arbitrary user content without translating or interpolating it again',()=>{
 I.setLanguage('en');
 const userText='<script>Своя трасса {0}</script>';
 assert.equal(I.tag`Круг ${7} · ${userText}`,'Lap 7 · '+userText);
 assert.equal(I.t('My custom tyre'),'My custom tyre');
 assert.equal(I.t('Сессии'),'Sessions');
 I.setLanguage('ru');
});
test('Every explicitly annotated shell label and accessible attribute has an English translation',()=>{
 const html=fs.readFileSync(require.resolve('../web/app.html'),'utf8');
 const keys=[...html.matchAll(/data-i18n(?:-aria-label|-placeholder|-title)?="([^"]+)"/g)].map(m=>m[1].replaceAll('&quot;','"').replaceAll('&#x27;',"'").replaceAll('&amp;','&'));
 assert.ok(keys.length>100);
 const missing=keys.filter(key=>!Object.hasOwn(catalog.en,key));assert.deepEqual(missing,[]);
});
test('Sign-in, Keychain and community errors from the backend have English translations',()=>{
 const messages=new Set();
 for(const file of ['app_core/community_auth.py','app_backend/community.py','app_backend/native.py']){
  const source=fs.readFileSync(require.resolve('../'+file),'utf8');
  for(const m of source.matchAll(/CommunityError\(\s*"([^"]+)"/g))messages.add(m[1]);
  for(const m of source.matchAll(/":\s*"([^"]*[А-Яа-яЁё][^"]*)",?\n/g))messages.add(m[1]);
  for(const m of source.matchAll(/else\s+"([^"]*[А-Яа-яЁё][^"]*)"/g))messages.add(m[1]);
 }
 assert.ok(messages.has('Вход отменён или время ожидания истекло.'));
 assert.ok(messages.has('Не удалось открыть системный браузер.'));
 const missing=[...messages].filter(key=>/[А-Яа-яЁё]/.test(key)&&!Object.hasOwn(catalog.en,key));assert.deepEqual(missing,[]);
 for(const prefix of ['Ошибка доступа к связке ключей macOS ','Сервис обмена вернул ошибку '])assert.ok(Object.hasOwn(catalog.en,prefix));
});
test('Only annotated text and attributes are updated; user input values are untouched',()=>{
 const label={dataset:{i18n:'Шины'},textContent:'Шины'};
 const input={value:'Мои шины',getAttribute:()=> 'Марка / модель',setAttribute:(key,value)=>input[key]=value};
 const root={querySelectorAll:selector=>selector==='[data-i18n]'?[label]:selector==='[data-i18n-placeholder]'?[input]:[]};
 I.setLanguage('en');I.apply(root);assert.equal(label.textContent,'Tyres');assert.equal(input.placeholder,'Make / model');assert.equal(input.value,'Мои шины');I.setLanguage('ru');
});
