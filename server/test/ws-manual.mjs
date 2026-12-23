const code = 'ws-test-' + Date.now();
// invalid code has dash; use alnum
const room = 'wstest' + Date.now().toString(36);
const base = 'http://127.0.0.1:8787';
const r = await fetch(base + '/api/rooms', { method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify({ code: room }) });
console.log('create', r.status, await r.text());
const mk = (role, userId, name) => new Promise((resolve) => {
  const ws = new WebSocket(`ws://127.0.0.1:8787/api/rooms/${room}/ws?userId=${userId}&name=${encodeURIComponent(name)}&role=${role}`);
  const msgs = [];
  ws.onmessage = (e) => { const m = JSON.parse(e.data); msgs.push(m); console.log(role, '<=', JSON.stringify(m)); };
  ws.onopen = () => resolve({ ws, msgs });
  ws.onerror = (e) => { console.log(role, 'error'); };
});
const app = await mk('app', 'app1', '房主');
const viewer = await mk('viewer', 'view1', '观众');
await new Promise(r => setTimeout(r, 200));
viewer.ws.send(JSON.stringify({ type: 'signal', to: 'app1', data: { kind: 'offer', sdp: 'v=0test' } }));
viewer.ws.send(JSON.stringify({ type: 'share-start', mode: 'p2p' }));
app.ws.send(JSON.stringify({ type: 'share-start', mode: 'p2p', sourceName: '显示器 1' }));
await new Promise(r => setTimeout(r, 200));
viewer.ws.send(JSON.stringify({ type: 'signal', to: 'nobody', data: { kind: 'offer' } }));
await new Promise(r => setTimeout(r, 200));
app.ws.send(JSON.stringify({ type: 'share-stop' }));
await new Promise(r => setTimeout(r, 200));
viewer.ws.close();
await new Promise(r => setTimeout(r, 200));
app.ws.close();
await new Promise(r => setTimeout(r, 200));
process.exit(0);
