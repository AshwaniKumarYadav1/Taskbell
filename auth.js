// Shared by login.html and signup.html. The form's data-mode says which one this is.
const $ = id => document.getElementById(id);
const form = $('authForm');
const mode = form.dataset.mode; // 'login' or 'signup'
const params = new URLSearchParams(location.search);
const wantsPro = params.get('plan') === 'pro';
const SERVER_DOWN = 'Accounts need the Taskbell server. In a terminal in this folder run "npm start", then open http://localhost:3000';

// Keep ?plan=pro when switching between the two pages, and say so on sign-up.
if(wantsPro){
  $('otherLink').href += '?plan=pro';
  if(mode === 'signup') $('lede').textContent = 'Create your account, then finish upgrading to Pro.';
}

document.querySelectorAll('.showpw').forEach(b => b.addEventListener('click', () => {
  const input = $(b.dataset.for);
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  if($('confirm')) $('confirm').type = input.type;
  b.textContent = show ? 'Hide' : 'Show';
  b.setAttribute('aria-pressed', show);
}));

function showError(msg, field){
  $('error').textContent = msg;
  $('error').hidden = false;
  form.querySelectorAll('[aria-invalid]').forEach(el => el.removeAttribute('aria-invalid'));
  if(field){ $(field).setAttribute('aria-invalid', 'true'); $(field).focus(); }
}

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
  try {
    const res = await fetch('/api/' + mode, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({email, password})
    });
    // A reply that isn't JSON means this page came from something other than server.js (e.g. Live Server).
    if(!(res.headers.get('content-type') || '').includes('application/json')) return showError(SERVER_DOWN);
    const data = await res.json().catch(() => ({}));
    if(!res.ok) return showError(data.error || 'Something went wrong. Try again.');
    location.href = '/app' + (wantsPro ? '?upgrade=1' : '');
  } catch {
    showError('Could not reach the Taskbell server. ' + SERVER_DOWN);
  } finally {
    $('submit').disabled = false;
    $('submit').textContent = mode === 'signup' ? 'Create account' : 'Sign in';
  }
});
