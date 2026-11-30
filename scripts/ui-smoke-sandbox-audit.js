// Run only in the isolated Sandbox audit bundle with container-local evidence.
// No discovery sweep, association, cloud request or device write is performed.
const until = Date.now() + 30000;
while (!document.getElementById('libraryLoading').hidden) {
  if (Date.now() > until) throw Error('Library did not load');
  await new Promise(resolve => setTimeout(resolve, 100));
}
const probe = async path => {
  const response = await fetch(path);
  return {status: response.status, body: await response.json()};
};
const health = await probe('/api/v1/health');
if (health.status !== 200 || !health.body.ok) throw Error('Backend health failed');
return {
  ok: true, kind: 'sandbox-startup-and-network',
  health,
  sessions: await probe('/api/v1/sessions'),
  network: await probe('/api/v1/network'),
  note: 'Network enumeration only; no physical MyChron tested by this script.'
};
