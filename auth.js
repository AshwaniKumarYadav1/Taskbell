// Shared by login.html and signup.html. The form's data-mode says which one this is.
const $ = id => document.getElementById(id);
const form = $('authForm');
const mode = form.dataset.mode; // 'login' or 'signup'
const params = new URLSearchParams(location.search);
const wantsPro = params.get('plan') === 'pro';
const SERVER_DOWN = 'Accounts need the Taskbell server. In a terminal in this folder run "npm start", then open http://localhost:3000';
const LABEL = mode === 'signup' ? 'Create account' : 'Sign in';

// Keep ?plan=pro when switching between the two pages, and say so.
if(wantsPro){
  $('otherLink').href += '?plan=pro';
  $('lede').textContent = mode === 'signup'
    ? 'Create your account, then finish upgrading to Pro.'
    : 'Sign in, then finish upgrading to Pro.';
}

// Show / hide password (also reveals the confirm field on sign-up).
document.querySelectorAll('.pw-toggle').forEach(b => b.addEventListener('click', () => {
  const input = $(b.dataset.for);
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  if($('confirm')) $('confirm').type = input.type;
  b.textContent = show ? 'Hide' : 'Show';
  b.setAttribute('aria-pressed', show);
  b.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
}));

// Password strength (sign-up only).
function strength(pw){
  if(pw.length < 8) return 0;
  let score = 1;
  if(pw.length >= 12) score++;
  if(/[a-z]/.test(pw) && /[A-Z]/.test(pw)) score++;
  if(/\d/.test(pw)) score++;
  if(/[^A-Za-z0-9]/.test(pw)) score++;
  return Math.min(score, 4);
}
if($('strengthBar')){
  const TEXT = ['Use 8 or more characters. Longer is stronger.', 'Weak: try making it longer.', 'Okay: add numbers or symbols.', 'Good password.', 'Strong password.'];
  $('password').addEventListener('input', () => {
    const pw = $('password').value;
    const s = strength(pw);
    const bar = $('strengthBar');
    bar.style.width = pw ? Math.max(s, 0.5) * 25 + '%' : '0';
    bar.className = s >= 3 ? 'good' : s === 2 ? 'ok' : '';
    $('strengthText').textContent = pw ? TEXT[s] : TEXT[0];
  });
}

function showError(msg, field){
  $('errorText').textContent = msg;
  $('error').hidden = false;
  form.querySelectorAll('[aria-invalid]').forEach(el => el.removeAttribute('aria-invalid'));
  if(field){ $(field).setAttribute('aria-invalid', 'true'); $(field).focus(); }
}
form.addEventListener('input', e => {
  if(e.target.getAttribute('aria-invalid')) e.target.removeAttribute('aria-invalid');
});

form.addEventListener('submit', async e => {
  e.preventDefault();
  const email = $('email').value.trim();
  const password = $('password').value;

  if(!email || !$('email').checkValidity()) return showError('Enter a valid email address.', 'email');
  if(!password) return showError('Enter your password.', 'password');
  if(mode === 'signup'){
    if(password.length < 8) return showError('Password must be at least 8 characters.', 'password');
    if(password !== $('confirm').value) return showError('The passwords do not match.', 'confirm');
  }
  if(location.protocol === 'file:') return showError(SERVER_DOWN);

  $('error').hidden = true;
  $('submit').disabled = true;
  $('submit').textContent = mode === 'signup' ? 'Creating account…' : 'Signing in…';
  let done = false;
  try {
    const res = await fetch('/api/' + mode, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({email, password})
    });
    // A reply that isn't JSON means this page came from something other than server.js (e.g. Live Server).
    if(!(res.headers.get('content-type') || '').includes('application/json')) return showError(SERVER_DOWN);
    const data = await res.json().catch(() => ({}));
    if(!res.ok) return showError(data.error || 'Something went wrong. Try again.', res.status === 409 ? 'email' : null);
    done = true;
    location.href = '/app' + (wantsPro ? '?upgrade=1' : '');
  } catch {
    showError('Could not reach the Taskbell server. ' + SERVER_DOWN);
  } finally {
    if(!done){ $('submit').disabled = false; $('submit').textContent = LABEL; }
  }
});
