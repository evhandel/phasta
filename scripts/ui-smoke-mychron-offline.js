// Injected OFFLINE_TEST_CONFIG is supplied by offline-mychron-test.py.
// Executed by the native shell in WKWebView, never by an external HTTP client.
const config = OFFLINE_TEST_CONFIG;
const report = {ok: false, operation: config.operation, simulation: config.simulation,
  started: new Date().toISOString(), jobs: [], limitations: [
    'Wi-Fi association is manual; CoreWLAN scan/join is not tested.',
    'Successful TCP transfer alone does not prove UDP reply reception.'
  ]};
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const banner = document.createElement('div');
banner.style.cssText = 'position:fixed;inset:0 0 auto;z-index:99999;padding:16px;background:#16324a;color:white;font:16px system-ui';
document.body.append(banner);
const say = text => { banner.textContent = 'Локальный тест MyChron: ' + text; };
const api = async (path, body) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch('/api/v1/' + path, {
      signal: controller.signal,
      ...(body === undefined ? {} : {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)})
    });
    const value = await response.json();
    if (!response.ok) throw Error(`HTTP ${response.status}: ${JSON.stringify(value)}`);
    return value;
  } finally { clearTimeout(timer); }
};
let activeJob;
try {
  say('запуск приложения');
  const deadline = Date.now() + 30000;
  while (!document.getElementById('libraryLoading')?.hidden) {
    if (Date.now() > deadline) throw Error('Библиотека не загрузилась за 30 секунд');
    await pause(100);
  }
  report.health = await api('health');
  if (!report.health.ok) throw Error('Backend health failed');
  // Network enumeration failure must not prevent a known manual IP test.
  try { report.network = await api('network'); }
  catch (error) { report.networkError = String(error); }
  if (config.operation !== 'startup') {
    const routes = {discovery: 'discovery', list: 'devices/list', download: 'downloads'};
    if (!routes[config.operation]) throw Error('Unknown test operation');
    const body = config.operation === 'discovery' ? {full: false} :
      {host: config.host, ...(config.operation === 'download' ? {names: [config.recording]} : {})};
    const submitted = await api(routes[config.operation], body);
    activeJob = submitted.job.id;
    report.jobs.push(submitted.job);
    const end = Date.now() + config.timeoutSeconds * 1000;
    while (true) {
      const job = await api('jobs/' + activeJob);
      const last = report.jobs[report.jobs.length - 1];
      if (job.status !== last.status || job.progress !== last.progress || job.message !== last.message)
        report.jobs.push(job);
      say(`${job.message || job.status} (${Math.round(100 * job.progress)}%)`);
      if (['completed', 'failed', 'cancelled', 'interrupted'].includes(job.status)) {
        report.job = job;
        activeJob = undefined;
        if (job.status !== 'completed') throw Error(JSON.stringify(job.error || job.message));
        report.result = job.result;
        break;
      }
      if (Date.now() > end) throw Error('Превышено время этапа: ' + config.timeoutSeconds + ' секунд');
      await pause(500);
    }
  }
  report.sessions = await api('sessions');
  if (config.operation === 'download') {
    if (report.result?.errors?.length) throw Error(JSON.stringify(report.result.errors));
    if (!report.result?.sessions?.length || report.result.sessions.some(s => s.status !== 'ready'))
      throw Error('Запись скачана, но анализ не завершён: см. результат задания');
  }
  report.ok = true;
  say('этап завершён; вернитесь в окно Терминала');
} catch (error) {
  report.error = String(error);
  if (activeJob) {
    try { report.cancellation = await api('jobs/' + activeJob + '/cancel', {}); }
    catch (cancelError) { report.cancellationError = String(cancelError); }
  }
  say('ошибка сохранена; вернитесь в окно Терминала');
}
report.finished = new Date().toISOString();
return report;
