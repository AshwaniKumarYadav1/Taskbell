// Taskbell app page. Tasks live on the server; this file renders them and rings alarms.
const OLD_KEY = 'taskbell.v1'; // where tasks were stored before accounts existed
const $ = id => document.getElementById(id);
let tasks = [];
let me = null;
let loaded = false;
let filter = 'all';
let query = '';
let ringing = null;
let editing = null;
let audioCtx = null, beepTimer = null;
const pendingDeletes = new Map(); // task id -> timer, while "Undo" is still possible

/* ---------- Server ---------- */
async function api(method, path, body){
  const opts = {method, credentials: 'same-origin', headers: {}};
  if(method !== 'GET'){
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body || {});
  }
  let res;
  try { res = await fetch(path, opts); }
  catch { throw new Error('Could not reach Taskbell. Check your connection.'); }
  if(res.status === 401){ location.href = '/login'; throw new Error('Please sign in again.'); }
  if(!(res.headers.get('content-type') || '').includes('application/json')){
    throw new Error('This page needs the Taskbell server. In a terminal in this folder run "npm start", then open http://localhost:3000');
  }
  const data = await res.json().catch(() => null);
  if(!res.ok) throw new Error((data && data.error) || 'Something went wrong. Try again.');
  return data;
}
async function loadTasks(){ tasks = await api('GET', '/api/tasks'); loaded = true; render(); }
async function loadMe(){ me = await api('GET', '/api/me'); renderAccount(); }

/* ---------- Toasts ---------- */
const icon = name => `<svg class="ic" aria-hidden="true"><use href="#i-${name}"></use></svg>`;
function toast(text, {error = false, action = null, timeout = 4500} = {}){
  const el = document.createElement('div');
  el.className = 'toast' + (error ? ' error' : '');
  el.setAttribute('role', error ? 'alert' : 'status');
  const span = document.createElement('span');
  span.textContent = text;
  el.append(span);
  const close = () => { clearTimeout(timer); el.remove(); };
  if(action){
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'toast-action'; b.textContent = action.label;
    b.addEventListener('click', () => { action.fn(); close(); });
    el.append(b);
  }
  const x = document.createElement('button');
  x.type = 'button'; x.className = 'toast-x'; x.setAttribute('aria-label', 'Close'); x.innerHTML = icon('x');
  x.addEventListener('click', close);
  el.append(x);
  const box = $('toasts');
  box.append(el);
  while(box.children.length > 3) box.firstElementChild.remove();
  const timer = setTimeout(close, error ? Math.max(timeout, 7000) : timeout);
}

/* ---------- Dates ---------- */
const esc = s => String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const pad = n => String(n).padStart(2,'0');
const ymd = d => d.getFullYear() + '-' + pad(d.getMonth()+1) + '-' + pad(d.getDate());
const dayOffset = n => { const d = new Date(); d.setDate(d.getDate() + n); return ymd(d); };
const todayStr = () => dayOffset(0);
const hasAlarm = t => t.alarm !== '' && t.alarm != null;
const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
const ALARM_LABEL = {0:'At due time', 5:'5 min before', 15:'15 min before', 60:'1 hour before', 1440:'1 day before'};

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
function isOverdue(t){
  if(t.done || !t.date) return false;
  return t.time ? dueDate(t) < new Date() : t.date < todayStr();
}
function dayLabel(date){
  if(date === todayStr()) return 'Today';
  if(date === dayOffset(1)) return 'Tomorrow';
  if(date === dayOffset(-1)) return 'Yesterday';
  const d = new Date(date + 'T00:00');
  const opts = {weekday:'short', month:'short', day:'numeric'};
  if(d.getFullYear() !== new Date().getFullYear()) opts.year = 'numeric';
  return d.toLocaleDateString(undefined, opts);
}
function fmtDue(t){
  if(!t.date) return 'No date';
  let s = dayLabel(t.date);
  if(t.time) s += ' · ' + new Date(t.date + 'T' + t.time).toLocaleTimeString([], {hour:'numeric', minute:'2-digit'});
  return s;
}
function localStamp(d){
  return d.getFullYear() + pad(d.getMonth()+1) + pad(d.getDate()) + 'T' + pad(d.getHours()) + pad(d.getMinutes()) + '00';
}

/* ---------- Rendering ---------- */
const live = () => tasks.filter(t => !pendingDeletes.has(t.id));
function matchesFilter(t, f){
  const today = todayStr();
  if(f === 'done') return t.done;
  if(t.done) return false;
  if(f === 'today') return t.date === today || isOverdue(t);
  if(f === 'upcoming') return !!t.date && t.date > today;
  return true;
}
function byDue(a, b){
  const da = dueDate(a), db = dueDate(b);
  if(da && db) return da - db;
  if(da) return -1;
  if(db) return 1;
  return b.created - a.created;
}
function visible(){
  const q = query.trim().toLowerCase();
  const list = live().filter(t => matchesFilter(t, filter) && (!q || t.title.toLowerCase().includes(q)));
  return filter === 'done' ? list.sort((a, b) => byDue(b, a)) : list.sort(byDue);
}
function groupOf(t){
  if(!t.date) return 'someday';
  if(isOverdue(t)) return 'overdue';
  if(t.date === todayStr()) return 'today';
  if(t.date === dayOffset(1)) return 'tomorrow';
  return 'later';
}
const GROUPS = [['overdue','Overdue'], ['today','Today'], ['tomorrow','Tomorrow'], ['later','Upcoming'], ['someday','No date']];

function taskHTML(t){
  const over = isOverdue(t);
  const isToday = !t.done && !over && t.date === todayStr();
  const alarmTag = t.date && hasAlarm(t) && !t.done
    ? `<span class="tag">${icon('bell')}${t.snoozeUntil && !t.fired ? 'Snoozed' : esc(ALARM_LABEL[t.alarm] || 'Alarm')}</span>` : '';
  const calButtons = t.date
    ? `<button type="button" class="icon-btn" data-a="ics" title="Download to your calendar" aria-label="Download to your calendar">${icon('download')}</button>
       <button type="button" class="icon-btn" data-a="gcal" title="Add to Google Calendar" aria-label="Add to Google Calendar">${icon('external')}</button>` : '';
  return `<li class="task p-${esc(t.priority)}${t.done ? ' done' : ''}" data-id="${esc(t.id)}">
    <label class="check">
      <input type="checkbox" data-a="toggle" ${t.done ? 'checked' : ''} aria-label="${t.done ? 'Mark as not done' : 'Mark as done'}: ${esc(t.title)}">
      <span class="box">${icon('check')}</span>
    </label>
    <div class="task-body">
      <button type="button" class="task-title" data-a="edit" title="Edit task">${esc(t.title)}</button>
      <div class="task-meta">
        <span class="tag${over ? ' over' : isToday ? ' today' : ''}">${icon('cal')}${over ? 'Overdue · ' : ''}${esc(fmtDue(t))}</span>
        ${alarmTag}
        <span class="tag ${esc(t.priority)}"><span class="dot"></span>${esc(cap(t.priority))}</span>
      </div>
    </div>
    <div class="task-actions">
      ${calButtons}
      <button type="button" class="icon-btn" data-a="edit" title="Edit" aria-label="Edit task">${icon('edit')}</button>
      <button type="button" class="icon-btn danger" data-a="del" title="Delete" aria-label="Delete task">${icon('trash')}</button>
      <button type="button" class="icon-btn more" data-a="edit" aria-label="More options">${icon('dots')}</button>
    </div>
  </li>`;
}
function emptyHTML(){
  let ic = 'inbox', h = 'No tasks yet', p = 'Add your first task above. Give it a date and Taskbell will ring when it\'s due.';
  if(query.trim()){ ic = 'search'; h = 'No matching tasks'; p = `Nothing here matches "${esc(query.trim())}".`; }
  else if(filter === 'today'){ ic = 'sun'; h = 'Nothing due today'; p = 'Enjoy the breathing room, or plan something above.'; }
  else if(filter === 'upcoming'){ ic = 'cal'; h = 'Nothing upcoming'; p = 'Tasks with a future date will show up here.'; }
  else if(filter === 'done'){ ic = 'check'; h = 'Nothing completed yet'; p = 'Tick a task off and it will land here.'; }
  else if(live().some(t => t.done)){ ic = 'check'; h = 'All caught up!'; p = 'Every task is done. Add a new one above whenever you\'re ready.'; }
  return `<div class="empty"><div class="empty-ic">${icon(ic)}</div><h3>${h}</h3><p>${p}</p></div>`;
}
function render(){
  if(!loaded) return;
  const list = visible();
  const el = $('list');
  el.removeAttribute('aria-busy');
  if(!list.length){
    el.innerHTML = emptyHTML();
  } else if(filter === 'all' || filter === 'today'){
    el.innerHTML = GROUPS.map(([key, label]) => {
      const items = list.filter(t => groupOf(t) === key);
      if(!items.length) return '';
      return `<section class="group" aria-label="${label}">
        <h2 class="group-title${key === 'overdue' ? ' over' : ''}">${label} <span class="count">${items.length}</span></h2>
        <ul class="tasks">${items.map(taskHTML).join('')}</ul>
      </section>`;
    }).join('');
  } else {
    el.innerHTML = `<ul class="tasks">${list.map(taskHTML).join('')}</ul>`;
  }
  renderCounts();
  renderSummary();
  renderUsage();
}
function renderCounts(){
  const all = live();
  for(const f of ['all','today','upcoming','done']){
    const c = document.querySelector(`[data-count="${f}"]`);
    c.textContent = all.filter(t => matchesFilter(t, f)).length;
  }
  const overdue = all.filter(isOverdue).length;
  document.querySelector('[data-count="today"]').classList.toggle('alert-count', overdue > 0);
}
function renderSummary(){
  const h = new Date().getHours();
  $('greet').textContent = h < 5 ? 'Working late?' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
  const all = live();
  const overdue = all.filter(isOverdue).length;
  const today = all.filter(t => !t.done && t.date === todayStr() && !isOverdue(t)).length;
  const open = all.filter(t => !t.done).length;
  const parts = [];
  if(today) parts.push(`${today} due today`);
  if(overdue) parts.push(`${overdue} overdue`);
  $('summary').textContent = parts.length ? parts.join(' · ')
    : open ? `${open} open task${open === 1 ? '' : 's'}, nothing due today.`
    : 'You\'re all caught up.';
}
function renderUsage(){
  if(!me || !loaded) return;
  const limited = me.openTaskLimit != null;
  $('usage').hidden = !limited;
  if(!limited) return;
  const open = live().filter(t => !t.done).length;
  const pct = Math.min(100, Math.round(open / me.openTaskLimit * 100));
  $('usageText').textContent = `${open} of ${me.openTaskLimit} open tasks on the Free plan`;
  $('meterFill').style.width = pct + '%';
  $('meter').className = 'meter' + (pct >= 100 ? ' full' : pct >= 80 ? ' warn' : '');
}
function renderAccount(){
  $('who').textContent = me.email;
  $('avatar').textContent = me.email.charAt(0);
  $('planBadge').textContent = me.planName;
  $('planBadge').classList.toggle('pro', me.plan === 'pro');
  $('upgradeTop').hidden = me.plan === 'pro';
  $('billingLabel').textContent = me.plan === 'pro' ? (me.billing === 'demo' ? 'Switch to Free (demo)' : 'Manage billing') : 'Upgrade to Pro';
  $('feedPro').hidden = !me.calendarFeed;
  $('feedFree').hidden = me.calendarFeed;
  if(me.feedUrl) $('feedUrl').value = me.feedUrl;
  renderUsage();
}

/* ---------- Task actions ---------- */
function update(task, changes){
  const t = tasks.find(x => x.id === task.id) || task; // the list may have been refreshed since
  Object.assign(t, changes);
  render();
  return api('PATCH', '/api/tasks/' + encodeURIComponent(t.id), changes)
    .then(fresh => { Object.assign(t, fresh); render(); })
    .catch(err => { toast(err.message, {error: true}); loadTasks().catch(() => {}); });
}
function deleteLater(t){
  closeDialog($('editDialog'));
  pendingDeletes.set(t.id, setTimeout(() => commitDelete(t.id), 5000));
  render();
  toast(`Deleted "${t.title}"`, {timeout: 5000, action: {label: 'Undo', fn: () => {
    clearTimeout(pendingDeletes.get(t.id));
    pendingDeletes.delete(t.id);
    render();
  }}});
}
async function commitDelete(id){
  pendingDeletes.delete(id);
  try {
    await api('DELETE', '/api/tasks/' + encodeURIComponent(id));
    tasks = tasks.filter(x => x.id !== id);
  } catch(err){ toast(err.message, {error: true}); }
  render();
}
// If the page closes during the Undo window, still delete.
window.addEventListener('pagehide', () => {
  for(const [id, timer] of pendingDeletes){
    clearTimeout(timer);
    fetch('/api/tasks/' + encodeURIComponent(id), {method: 'DELETE', keepalive: true, headers: {'Content-Type': 'application/json'}, body: '{}'});
  }
  pendingDeletes.clear();
});

// Quick date chips
function syncChips(){
  const v = $('date').value;
  document.querySelectorAll('[data-quick]').forEach(b => b.setAttribute('aria-pressed', v !== '' && v === dayOffset(Number(b.dataset.quick))));
}
document.querySelectorAll('[data-quick]').forEach(b => b.addEventListener('click', () => {
  const d = dayOffset(Number(b.dataset.quick));
  $('date').value = $('date').value === d ? '' : d;
  syncChips();
  $('title').focus();
}));
$('date').addEventListener('input', syncChips);

$('form').addEventListener('submit', async e => {
  e.preventDefault();
  unlockAudio();
  const title = $('title').value.trim();
  if(!title){ $('title').focus(); return; }
  if($('time').value && !$('date').value){ $('date').value = todayStr(); syncChips(); } // a time alone means today
  $('addBtn').disabled = true;
  try {
    const t = await api('POST', '/api/tasks', {
      title, date: $('date').value, time: $('time').value,
      priority: $('priority').value, alarm: $('alarm').value
    });
    tasks.push(t);
    if(!matchesFilter(t, filter)){ setFilter('all'); }
    query = ''; $('search').value = '';
    render();
    const li = document.querySelector(`.task[data-id="${CSS.escape(t.id)}"]`);
    if(li){ li.classList.add('just-added'); li.scrollIntoView({block: 'nearest'}); }
    $('title').value = '';
    $('title').focus();
  } catch(err){
    toast(err.message, {error: true, action: /Free plan/.test(err.message) ? {label: 'Upgrade', fn: startCheckout} : null});
  } finally {
    $('addBtn').disabled = false;
  }
});

$('list').addEventListener('click', e => {
  const el = e.target.closest('[data-a]');
  if(!el) return;
  const id = el.closest('.task').dataset.id;
  const t = tasks.find(x => x.id === id);
  if(!t) return;
  const a = el.dataset.a;
  if(a === 'toggle'){
    const done = el.checked;
    update(t, {done});
    if(done) toast(`Completed "${t.title}"`, {action: {label: 'Undo', fn: () => update(t, {done: false})}});
  }
  if(a === 'edit') openEdit(t);
  if(a === 'del') deleteLater(t);
  if(a === 'ics') location.href = '/api/tasks/' + encodeURIComponent(id) + '.ics';
  if(a === 'gcal') window.open(googleLink(t), '_blank', 'noopener');
});

function setFilter(f){
  filter = f;
  document.querySelectorAll('#tabs .tab').forEach(x => x.setAttribute('aria-pressed', x.dataset.f === f));
}
$('tabs').addEventListener('click', e => {
  const b = e.target.closest('button[data-f]');
  if(!b) return;
  setFilter(b.dataset.f);
  render();
});
$('search').addEventListener('input', () => { query = $('search').value; render(); });

/* ---------- Edit dialog ---------- */
function openDialog(d){ closeMenu(); if(!d.open) d.showModal(); }
function closeDialog(d){ if(d.open) d.close(); }
document.querySelectorAll('dialog [data-close]').forEach(b => b.addEventListener('click', () => closeDialog(b.closest('dialog'))));
// Click on the dimmed backdrop closes a dialog (but not the alarm).
document.querySelectorAll('dialog:not(#ring)').forEach(d => d.addEventListener('click', e => { if(e.target === d) closeDialog(d); }));

function openEdit(t){
  editing = t;
  $('eTitle').value = t.title;
  $('eDate').value = t.date || '';
  $('eTime').value = t.time || '';
  $('ePriority').value = t.priority;
  $('eAlarm').value = hasAlarm(t) ? String(t.alarm) : '';
  $('eCal').hidden = !t.date;
  openDialog($('editDialog'));
  $('eTitle').focus();
}
$('editForm').addEventListener('submit', async e => {
  e.preventDefault();
  if(!editing) return;
  const title = $('eTitle').value.trim();
  if(!title){ $('eTitle').focus(); return; }
  let date = $('eDate').value;
  const time = $('eTime').value;
  if(time && !date) date = todayStr();
  $('eSave').disabled = true;
  try {
    const fresh = await api('PATCH', '/api/tasks/' + encodeURIComponent(editing.id), {
      title, date, time, priority: $('ePriority').value, alarm: $('eAlarm').value
    });
    Object.assign(editing, fresh);
    closeDialog($('editDialog'));
    render();
    toast('Task updated');
  } catch(err){ toast(err.message, {error: true}); }
  finally { $('eSave').disabled = false; }
});
$('eDelete').addEventListener('click', () => { if(editing) deleteLater(editing); });
$('eIcs').addEventListener('click', () => { if(editing) location.href = '/api/tasks/' + encodeURIComponent(editing.id) + '.ics'; });
$('eGcal').addEventListener('click', () => { if(editing) window.open(googleLink(editing), '_blank', 'noopener'); });

/* ---------- Calendar ---------- */
function googleLink(t){
  const start = dueDate(t);
  const end = new Date(start.getTime() + 30 * 60000);
  const dates = t.time ? localStamp(start) + '/' + localStamp(end)
                       : t.date.replace(/-/g,'') + '/' + localStamp(new Date(start.getTime() + 86400000)).slice(0,8);
  return 'https://calendar.google.com/calendar/render?action=TEMPLATE&text=' + encodeURIComponent(t.title) + '&dates=' + dates;
}
$('exportAll').addEventListener('click', () => {
  closeMenu();
  if(!live().some(t => t.date && !t.done)){ toast('Add a task with a date first.', {error: true}); return; }
  location.href = '/api/export.ics';
});
$('openFeed').addEventListener('click', () => openDialog($('feedDialog')));
$('feedUpgrade').addEventListener('click', startCheckout);
$('copyFeed').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText($('feedUrl').value); toast('Calendar link copied'); }
  catch { $('feedUrl').select(); toast('Press Ctrl+C (or Cmd+C) to copy the link.'); }
});
$('rotateFeed').addEventListener('click', async () => {
  if(!confirm('Make a new link? Calendars subscribed to the old link will stop updating.')) return;
  try { me = await api('POST', '/api/feed/rotate'); renderAccount(); toast('New calendar link created'); }
  catch(err){ toast(err.message, {error: true}); }
});

/* ---------- Account menu & billing ---------- */
const menu = $('userMenu');
function closeMenu(){ menu.open = false; }
document.addEventListener('click', e => { if(menu.open && !menu.contains(e.target)) closeMenu(); });
document.addEventListener('keydown', e => { if(e.key === 'Escape' && menu.open){ closeMenu(); menu.querySelector('summary').focus(); } });

async function startCheckout(){
  closeMenu();
  try { const {url} = await api('POST', '/api/billing/checkout'); location.href = url; }
  catch(err){ toast(err.message, {error: true}); }
}
$('upgradeTop').addEventListener('click', startCheckout);
$('usageUpgrade').addEventListener('click', startCheckout);
$('billing').addEventListener('click', async () => {
  closeMenu();
  if(me.plan !== 'pro') return startCheckout();
  if(me.billing === 'demo' && !confirm('Demo billing: switch this account back to Free?')) return;
  try { const {url} = await api('POST', '/api/billing/portal'); location.href = url; }
  catch(err){ toast(err.message, {error: true}); }
});
$('logout').addEventListener('click', async () => {
  try { await api('POST', '/api/logout'); } catch {} finally { location.href = '/'; }
});

$('deleteAccount').addEventListener('click', () => {
  $('delPassword').value = ''; $('delError').hidden = true;
  openDialog($('delDialog'));
  $('delPassword').focus();
});
$('delForm').addEventListener('submit', async e => {
  e.preventDefault();
  $('delSubmit').disabled = true;
  try {
    await api('DELETE', '/api/account', {password: $('delPassword').value});
    location.href = '/';
  } catch(err){
    $('delError').textContent = err.message; $('delError').hidden = false;
    $('delSubmit').disabled = false;
  }
});

/* ---------- Notifications ---------- */
function renderNotif(){
  if(!('Notification' in window)) { $('notif').hidden = true; return; }
  $('notifLabel').textContent = Notification.permission === 'granted' ? 'Notifications are on'
    : Notification.permission === 'denied' ? 'Notifications blocked' : 'Turn on notifications';
}
$('notif').addEventListener('click', async () => {
  closeMenu();
  if(Notification.permission === 'granted'){ toast('Notifications are already on.'); return; }
  if(Notification.permission === 'denied'){ toast('Notifications are blocked. Allow them in your browser\'s site settings.', {error: true}); return; }
  const result = await Notification.requestPermission();
  renderNotif();
  toast(result === 'granted' ? 'Notifications turned on' : 'Notifications were not allowed.', {error: result !== 'granted'});
});
renderNotif();

/* ---------- Alarms ---------- */
function unlockAudio(){
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if(audioCtx.state === 'suspended') audioCtx.resume();
  } catch(e){}
}
document.addEventListener('pointerdown', unlockAudio, {once:true});
document.addEventListener('keydown', unlockAudio, {once:true});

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
  for(const d of document.querySelectorAll('dialog[open]')) if(d.id !== 'ring') d.close();
  $('ringTitle').textContent = t.title;
  $('ringText').textContent = 'Due ' + fmtDue(t).replace(/^(Today|Tomorrow|Yesterday)/, m => m.toLowerCase());
  $('ring').showModal();
  $('dismiss').focus();
  document.title = '🔔 ' + t.title + ' – Taskbell';
  beep(); clearInterval(beepTimer); beepTimer = setInterval(beep, 1200);
  // Browsers only allow vibration after the person has tapped the page.
  if(navigator.vibrate && (!navigator.userActivation || navigator.userActivation.hasBeenActive)) navigator.vibrate([300,150,300]);
  if('Notification' in window && Notification.permission === 'granted'){
    try { new Notification('Taskbell reminder', {body: t.title, tag: t.id}); } catch(e){}
  }
}
function stopRinging(){
  clearInterval(beepTimer); beepTimer = null;
  closeDialog($('ring'));
  document.title = 'Your tasks – Taskbell';
  ringing = null;
  checkAlarms();
}
function dismiss(){
  const t = ringing && tasks.find(x => x.id === ringing.id);
  if(t) update(t, {fired: true, snoozeUntil: null});
  stopRinging();
}
$('dismiss').addEventListener('click', dismiss);
$('ring').addEventListener('cancel', e => { e.preventDefault(); dismiss(); }); // Escape key
$('snooze').addEventListener('click', () => {
  const t = ringing && tasks.find(x => x.id === ringing.id);
  if(t) update(t, {fired: false, snoozeUntil: Date.now() + 5 * 60000});
  stopRinging();
  toast('Snoozed for 5 minutes');
});

function checkAlarms(){
  if(ringing) return;
  const now = Date.now();
  for(const t of live()){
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

/* ---------- Keyboard shortcuts ---------- */
document.addEventListener('keydown', e => {
  if(e.ctrlKey || e.metaKey || e.altKey || document.querySelector('dialog[open]')) return;
  const typing = /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement.tagName);
  if(typing){
    if(e.key === 'Escape' && document.activeElement === $('search') && query){ query = ''; $('search').value = ''; render(); }
    return;
  }
  if(e.key === 'n' || e.key === 'N'){ e.preventDefault(); $('title').focus(); }
  if(e.key === '/'){ e.preventDefault(); $('search').focus(); }
});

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
    toast(`Moved ${r.imported} task(s) into your account.` + (r.skipped ? ` ${r.skipped} skipped (invalid, or over the Free plan limit).` : ''), {timeout: 8000});
    await loadTasks();
  } catch(err){ toast(err.message, {error: true}); }
}

/* ---------- Start ---------- */
async function start(){
  try {
    await Promise.all([loadMe(), loadTasks()]);
  } catch(err){
    $('list').removeAttribute('aria-busy');
    $('list').innerHTML = `<div class="empty"><div class="empty-ic">${icon('info')}</div><h3>Couldn't load your tasks</h3><p>${esc(err.message)}</p></div>`;
    $('summary').textContent = '';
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
    toast(me.plan === 'pro' ? 'Welcome to Pro! Unlimited tasks and calendar sync are on.' : 'Payment received. Your plan will update in a moment; refresh shortly.', {timeout: 8000});
  }
  await migrateLocalTasks();
  checkAlarms();
  setInterval(checkAlarms, 10000);
  // Pick up changes made on other devices, and keep "Overdue" labels current.
  setInterval(() => { if(!document.hidden && !editing) loadTasks().catch(() => {}); }, 60000);
  document.addEventListener('visibilitychange', () => { if(!document.hidden) loadTasks().then(checkAlarms).catch(() => {}); });
}
$('editDialog').addEventListener('close', () => { editing = null; });
start();
