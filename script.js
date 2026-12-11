// Taskbell app page. Tasks live on the server; this file renders them and rings alarms.
const OLD_KEY = 'taskbell.v1'; // where tasks were stored before accounts existed
const $ = id => document.getElementById(id);
let tasks = [];
let me = null;
let filter = 'all';
let ringing = null;
let audioCtx = null, beepTimer = null;

/* ---------- Server ---------- */
async function api(method, path, body){
  const opts = {method, credentials: 'same-origin', headers: {}};
  if(method !== 'GET'){
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body || {});
  }
  let res;
  try { res = await fetch(path, opts); }
  catch { throw new Error('Could not reach the Taskbell server. Check your connection.'); }
  if(res.status === 401){ location.href = '/login'; throw new Error('Please sign in again.'); }
  if(!(res.headers.get('content-type') || '').includes('application/json')){
    throw new Error('This page needs the Taskbell server. In a terminal in this folder run "npm start", then open http://localhost:3000');
  }
  const data = await res.json().catch(() => null);
  if(!res.ok) throw new Error((data && data.error) || 'Something went wrong. Try again.');
  return data;
}
async function loadTasks(){ tasks = await api('GET', '/api/tasks'); render(); }
async function loadMe(){ me = await api('GET', '/api/me'); renderAccount(); }

let msgTimer = null;
function flash(text, isError){
  const el = $('msg');
  el.textContent = text;
  el.classList.toggle('error', !!isError);
  el.hidden = false;
  clearTimeout(msgTimer);
  msgTimer = setTimeout(() => { el.hidden = true; }, 6000);
}

/* ---------- Helpers ---------- */
const esc = s => String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const pad = n => String(n).padStart(2,'0');
const hasAlarm = t => t.alarm !== '' && t.alarm != null;

function dueDate(t){
  if(!t.date) return null;
  return new Date(t.date + 'T' + (t.time || '09:00'));
}
function alarmTime(t){
  if(t.snoozeUntil) return new Date(t.snoozeUntil);
  const d = dueDate(t);
  if(!d || !hasAlarm(t)) return null;
  return new Date(d.getTime() - Number(t.alarm) * 60000);
}
function fmtDue(t){
  const d = dueDate(t);
  if(!d) return 'No due date';
  let s = d.toLocaleDateString(undefined, {weekday:'short', month:'short', day:'numeric'});
  if(t.time) s += ', ' + d.toLocaleTimeString([], {hour:'numeric', minute:'2-digit'});
  return s;
}
function todayStr(){
  const n = new Date();
  return n.getFullYear() + '-' + pad(n.getMonth()+1) + '-' + pad(n.getDate());
}
function localStamp(d){
  return d.getFullYear() + pad(d.getMonth()+1) + pad(d.getDate()) + 'T' + pad(d.getHours()) + pad(d.getMinutes()) + '00';
}

/* ---------- Rendering ---------- */
function visible(){
  const today = todayStr();
  const list = tasks.filter(t => {
    if(filter === 'done') return t.done;
    if(t.done) return false;
    if(filter === 'today') return t.date === today;
    if(filter === 'upcoming') return t.date && t.date > today;
    return true;
  });
  return list.sort((a,b) => {
    const da = dueDate(a), db = dueDate(b);
    if(da && db) return da - db;
    if(da) return -1;
    if(db) return 1;
    return b.created - a.created;
  });
}
function render(){
  const list = visible();
  const now = new Date();
  $('list').innerHTML = list.length ? list.map(t => {
    const d = dueDate(t);
    const overdue = d && !t.done && d < now;
    const alarmOn = hasAlarm(t) && t.date;
    return `<li class="item ${esc(t.priority)} ${t.done ? 'done' : ''}" data-id="${esc(t.id)}">
      <input type="checkbox" ${t.done ? 'checked' : ''} data-a="toggle" aria-label="Mark done">
      <div class="body">
        <div class="title">${esc(t.title)}</div>
        <div class="meta">${overdue ? '<span class="over">Overdue</span> · ' : ''}${esc(fmtDue(t))}${alarmOn ? ' · Alarm set' : ''}</div>
        <div class="actions">
          ${t.date ? `<button data-a="ics">Add to calendar</button><button data-a="gcal">Google Calendar</button>` : ''}
          <button data-a="del">Delete</button>
        </div>
      </div>
    </li>`;
  }).join('') : `<li class="empty">${filter === 'done' ? 'Nothing completed yet.' : 'No tasks here. Add one above.'}</li>`;
  renderUsage();
}
function renderUsage(){
  if(!me) return;
  const open = tasks.filter(t => !t.done).length;
  $('usage').textContent = me.openTaskLimit == null
    ? `${open} open task${open === 1 ? '' : 's'}`
    : `${open} of ${me.openTaskLimit} open tasks on the Free plan`;
}
function renderAccount(){
  $('who').textContent = me.email;
  $('planBadge').textContent = me.planName;
  $('planBadge').classList.toggle('pro', me.plan === 'pro');
  const b = $('billing');
  b.hidden = false;
  b.textContent = me.plan === 'pro' ? (me.billing === 'demo' ? 'Switch to Free (demo)' : 'Manage billing') : 'Upgrade to Pro';
  b.classList.toggle('primary', me.plan !== 'pro');
  $('feedPanel').hidden = false;
  $('feedPro').hidden = !me.calendarFeed;
  $('feedFree').hidden = me.calendarFeed;
  if(me.feedUrl) $('feedUrl').value = me.feedUrl;
  renderUsage();
}

/* ---------- Task actions ---------- */
function update(t, changes){
  Object.assign(t, changes);
  render();
  api('PATCH', '/api/tasks/' + encodeURIComponent(t.id), changes)
    .catch(err => { flash(err.message, true); loadTasks().catch(() => {}); });
}

$('form').addEventListener('submit', async e => {
  e.preventDefault();
  unlockAudio();
  const title = $('title').value.trim();
  if(!title) return;
  $('addBtn').disabled = true;
  try {
    const t = await api('POST', '/api/tasks', {
      title, date: $('date').value, time: $('time').value,
      priority: $('priority').value, alarm: $('alarm').value
    });
    tasks.push(t);
    render();
    $('title').value = ''; $('title').focus();
  } catch(err){
    flash(err.message, true);
  } finally {
    $('addBtn').disabled = false;
  }
});

$('list').addEventListener('click', async e => {
  const el = e.target.closest('[data-a]');
  if(!el) return;
  const id = el.closest('.item').dataset.id;
  const t = tasks.find(x => x.id === id);
  if(!t) return;
  const a = el.dataset.a;
  if(a === 'toggle') update(t, {done: el.checked});
  if(a === 'ics') location.href = '/api/tasks/' + encodeURIComponent(id) + '.ics';
  if(a === 'gcal') window.open(googleLink(t), '_blank', 'noopener');
  if(a === 'del'){
    try {
      await api('DELETE', '/api/tasks/' + encodeURIComponent(id));
      tasks = tasks.filter(x => x.id !== id);
      render();
    } catch(err){ flash(err.message, true); }
  }
});

$('tabs').addEventListener('click', e => {
  const b = e.target.closest('button[data-f]');
  if(!b) return;
  filter = b.dataset.f;
  [...$('tabs').children].forEach(x => x.setAttribute('aria-pressed', x === b));
  render();
});

/* ---------- Calendar ---------- */
function googleLink(t){
  const start = dueDate(t);
  const end = new Date(start.getTime() + 30 * 60000);
  const dates = t.time ? localStamp(start) + '/' + localStamp(end)
                       : t.date.replace(/-/g,'') + '/' + localStamp(new Date(start.getTime() + 86400000)).slice(0,8);
  return 'https://calendar.google.com/calendar/render?action=TEMPLATE&text=' + encodeURIComponent(t.title) + '&dates=' + dates;
}
$('exportAll').addEventListener('click', () => {
  if(!tasks.some(t => t.date && !t.done)){ flash('Add a task with a date first.', true); return; }
  location.href = '/api/export.ics';
});
$('copyFeed').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText($('feedUrl').value); flash('Calendar link copied.'); }
  catch { $('feedUrl').select(); flash('Press Ctrl+C (or Cmd+C) to copy the link.'); }
});
$('rotateFeed').addEventListener('click', async () => {
  if(!confirm('Make a new link? Calendars subscribed to the old link will stop updating.')) return;
  try { me = await api('POST', '/api/feed/rotate'); renderAccount(); flash('New calendar link created.'); }
  catch(err){ flash(err.message, true); }
});

/* ---------- Account & billing ---------- */
async function startCheckout(){
  try { const {url} = await api('POST', '/api/billing/checkout'); location.href = url; }
  catch(err){ flash(err.message, true); }
}
$('billing').addEventListener('click', async () => {
  if(me.plan !== 'pro') return startCheckout();
  if(me.billing === 'demo' && !confirm('Demo billing: switch this account back to Free?')) return;
  try { const {url} = await api('POST', '/api/billing/portal'); location.href = url; }
  catch(err){ flash(err.message, true); }
});
$('logout').addEventListener('click', async () => {
  try { await api('POST', '/api/logout'); } finally { location.href = '/'; }
});

const delDialog = $('delDialog');
$('deleteAccount').addEventListener('click', () => {
  $('delPassword').value = ''; $('delError').hidden = true;
  delDialog.showModal();
});
$('delCancel').addEventListener('click', () => delDialog.close());
$('delForm').addEventListener('submit', async e => {
  e.preventDefault();
  try {
    await api('DELETE', '/api/account', {password: $('delPassword').value});
    location.href = '/';
  } catch(err){
    $('delError').textContent = err.message; $('delError').hidden = false;
  }
});

/* ---------- Alarms ---------- */
function unlockAudio(){
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if(audioCtx.state === 'suspended') audioCtx.resume();
  } catch(e){}
}
document.addEventListener('pointerdown', unlockAudio, {once:true});

function beep(){
  if(!audioCtx) return;
  const o = audioCtx.createOscillator(), g = audioCtx.createGain();
  o.type = 'sine'; o.frequency.value = 880;
  g.gain.setValueAtTime(0.0001, audioCtx.currentTime);
  g.gain.exponentialRampToValueAtTime(0.3, audioCtx.currentTime + 0.02);
  g.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + 0.35);
  o.connect(g); g.connect(audioCtx.destination);
  o.start(); o.stop(audioCtx.currentTime + 0.4);
}
function startRinging(t){
  ringing = t;
  $('ringText').textContent = t.title + ' (' + fmtDue(t) + ')';
  $('ring').classList.add('on');
  $('dismiss').focus();
  beep(); clearInterval(beepTimer); beepTimer = setInterval(beep, 1200);
  if(navigator.vibrate) navigator.vibrate([300,150,300]);
  if('Notification' in window && Notification.permission === 'granted'){
    try { new Notification('Reminder', {body: t.title}); } catch(e){}
  }
}
function stopRinging(){
  clearInterval(beepTimer); beepTimer = null;
  $('ring').classList.remove('on');
  ringing = null;
  checkAlarms();
}
$('dismiss').addEventListener('click', () => {
  const t = ringing && tasks.find(x => x.id === ringing.id);
  if(t) update(t, {fired: true, snoozeUntil: null});
  stopRinging();
});
$('snooze').addEventListener('click', () => {
  const t = ringing && tasks.find(x => x.id === ringing.id);
  if(t) update(t, {fired: false, snoozeUntil: Date.now() + 5 * 60000});
  stopRinging();
});

function checkAlarms(){
  if(ringing) return;
  const now = Date.now();
  for(const t of tasks){
    if(t.done || t.fired) continue;
    const at = alarmTime(t);
    if(!at) continue;
    const diff = now - at.getTime();
    if(diff >= 0 && diff < 24 * 3600 * 1000){
      startRinging(t);
      return;
    }
  }
}

$('notif').addEventListener('click', async () => {
  if(!('Notification' in window)){ flash('This browser does not support notifications.', true); return; }
  const result = await Notification.requestPermission();
  $('notif').textContent = result === 'granted' ? 'Notifications on' : 'Notifications blocked';
});
if('Notification' in window && Notification.permission === 'granted') $('notif').textContent = 'Notifications on';

/* ---------- Moving tasks saved before accounts existed ---------- */
async function migrateLocalTasks(){
  let old;
  try { old = JSON.parse(localStorage.getItem(OLD_KEY)); } catch { return; }
  if(!Array.isArray(old) || !old.length) return;
  if(!confirm(`This browser has ${old.length} task(s) saved from before you had an account. Move them into your account?`)){
    if(confirm('Discard them from this browser? Choose Cancel to be asked again next time.')) localStorage.removeItem(OLD_KEY);
    return;
  }
  try {
    const r = await api('POST', '/api/tasks/import', {tasks: old});
    localStorage.removeItem(OLD_KEY);
    flash(`Moved ${r.imported} task(s) into your account.` + (r.skipped ? ` ${r.skipped} were skipped (invalid, or over the Free plan limit).` : ''));
    await loadTasks();
  } catch(err){ flash(err.message, true); }
}

/* ---------- Start ---------- */
async function start(){
  try {
    await Promise.all([loadMe(), loadTasks()]);
  } catch(err){
    $('list').innerHTML = `<li class="empty">${esc(err.message)}</li>`;
    return;
  }
  const params = new URLSearchParams(location.search);
  if(params.has('upgraded') || params.has('upgrade')) history.replaceState(null, '', '/app');
  if(params.has('upgrade') && me.plan !== 'pro') return startCheckout();
  if(params.has('upgraded')){
    // With Stripe, the plan changes when the payment webhook arrives, which can take a few seconds.
    for(let i = 0; i < 5 && me.plan !== 'pro'; i++){
      await new Promise(r => setTimeout(r, 2000));
      await loadMe().catch(() => {});
    }
    flash(me.plan === 'pro' ? 'Welcome to Pro! You now have unlimited tasks and calendar sync.' : 'Payment received. Your plan will update shortly; refresh in a minute.');
  }
  await migrateLocalTasks();
  checkAlarms();
  setInterval(checkAlarms, 10000);
  // Pick up changes made on other devices, and keep "Overdue" labels current.
  setInterval(() => { loadTasks().catch(() => {}); }, 60000);
}
start();
