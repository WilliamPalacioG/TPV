const $ = (id) => document.getElementById(id);
let auth;
let ready = false;
let entering = false;
let manualRefresh = false;
let stopWatching = null;

const labels = {
  idle: 'Sin iniciar', checking: 'Verificando…', authenticated: 'Acceso verificado',
  anonymous: 'Sin sesión', no_access: 'Sin acceso al bar', offline: 'Sin conexión',
  error: 'Revisar acceso', stale: 'Verificación pendiente', business_required: 'Elige negocio',
  signing_in: 'Iniciando sesión…', signing_out: 'Cerrando sesión…',
};
const capabilities = [
  ['Gestionar catálogo','catalog.manage'], ['Configurar el bar','settings.manage'],
  ['Registrar cobros','payments.collect'], ['Operar y cerrar caja','cash.operate'],
  ['Gestionar usuarios','users.manage'], ['Autorizar devoluciones','payments.refund'],
];

function showFeedback(text, error = false) {
  $('feedback').textContent = text;
  $('feedback').dataset.kind = error ? 'error' : 'ok';
  $('feedback').hidden = !text;
}

function render(state) {
  const authorized = state.status === 'authenticated';
  const changing = ['signing_in','signing_out'].includes(state.status);
  const role = state.business?.role;
  $('auth-status').textContent = state.refreshing ? 'Actualizando…' : (labels[state.status] || state.status);
  $('auth-status').dataset.state = authorized ? 'ok' : (['error','no_access'].includes(state.status) ? 'error' : 'idle');
  $('auth-identity').textContent = state.user?.email || 'Sin cuenta verificada';
  $('auth-fields').disabled = !ready || entering || changing || !navigator.onLine;
  $('auth-logout').disabled = !ready || state.status === 'signing_out';
  $('auth-refresh').disabled = !ready || manualRefresh || changing || state.refreshing;
  $('business-picker').hidden = !state.businesses.length;
  const placeholder = document.createElement('option');
  placeholder.value = ''; placeholder.textContent = 'Selecciona un negocio';
  $('auth-business').replaceChildren(placeholder);
  for (const business of state.businesses) {
    const option = document.createElement('option'); option.value = business.id; option.textContent = business.display_name;
    $('auth-business').append(option);
  }
  $('auth-business').value = state.business?.id || '';
  $('auth-business').disabled = changing || state.refreshing;
  $('auth-business-info').hidden = !authorized;
  $('permission-panel').hidden = !authorized;
  $('auth-empty').hidden = authorized;
  $('auth-business-name').textContent = authorized ? state.business.display_name : '—';
  $('auth-role-name').textContent = authorized ? role.name : '—';
  $('auth-role-code').textContent = authorized ? role.code : '—';
  $('auth-currency').textContent = authorized ? state.business.currency : '—';
  $('auth-permission-count').textContent = authorized ? String(state.permissions.length) : '—';
  $('last-checked').textContent = state.checkedAt ? `Última comprobación: ${new Date(state.checkedAt).toLocaleTimeString('es-ES')}` : 'Todavía sin verificar';
  $('admin-label').textContent = auth?.isAdministrator() ? 'Administrador verificado' : 'Perfil verificado por el servidor';
  $('permission-list').replaceChildren();
  if (authorized) for (const [label, permission] of capabilities) {
    const row = document.createElement('li'); const name = document.createElement('span'); const result = document.createElement('span');
    const allowed = auth.can(permission);
    name.textContent = label; result.textContent = allowed ? 'Permitido' : 'Denegado';
    result.className = allowed ? 'badge' : 'badge denied'; result.dataset.state = allowed ? 'ok' : 'idle';
    row.append(name,result); $('permission-list').append(row);
  }
  if (!authorized) $('permission-result').textContent = 'Esta comprobación no cambia productos ni precios.';
  if (state.error) showFeedback(state.error.message, !['BUSINESS_REQUIRED','OFFLINE'].includes(state.error.code));
  else if (authorized) showFeedback('Sesión y permisos verificados con el servidor.');
  else if (state.status === 'anonymous') showFeedback('Inicia sesión con tu cuenta del TPV.');
  else if (['checking','signing_in','signing_out'].includes(state.status)) showFeedback(labels[state.status]);
}

$('auth-form').addEventListener('submit', (event) => {
  event.preventDefault();
  if (!ready || entering) return;
  const email = $('auth-email').value; const password = $('auth-password').value;
  $('auth-password').value = '';
  entering = true;
  render(auth.getAuthState());
  void auth.login(email,password).catch((error) => {
    if (error.code !== 'AUTH_CANCELLED') showFeedback(error.message,true);
  }).finally(() => { entering = false; render(auth.getAuthState()); });
});

$('auth-logout').addEventListener('click', () => {
  if (!ready) return;
  $('auth-password').value = '';
  void auth.logout().catch((error) => showFeedback(error.message,true));
});
$('auth-refresh').addEventListener('click', () => {
  if (!ready || manualRefresh) return;
  manualRefresh = true; render(auth.getAuthState());
  void auth.refreshAuth().catch((error) => showFeedback(error.message,true))
    .finally(() => { manualRefresh = false; render(auth.getAuthState()); });
});
$('auth-business').addEventListener('change', () => {
  const selected = $('auth-business').value;
  if (ready && selected) void auth.selectBusiness(selected).catch((error) => showFeedback(error.message,true));
});
$('check-catalog').addEventListener('click', () => {
  try {
    auth.requirePermission('catalog.manage');
    $('permission-result').textContent = 'Permitido: tu perfil puede gestionar el catálogo. No se ha modificado ningún dato.';
  } catch (error) { $('permission-result').textContent = error.message; }
});

async function initialize() {
  try {
    auth = await import('./auth.js');
    stopWatching = auth.subscribeAuth(render);
    const state = await auth.initializeAuth();
    ready = !['CONFIG','SDK_LOAD'].includes(state.error?.code);
    if (ready) $('boot-message').hidden = true;
    else { $('boot-message').textContent = state.error.message; $('boot-message').dataset.kind = 'error'; }
    render(auth.getAuthState());
  } catch {
    $('boot-message').textContent = 'No se pudo cargar la prueba. Conserva js/config.js y js/db.js y abre esta página con Live Server mediante HTTP/HTTPS.';
    $('boot-message').dataset.kind = 'error';
  }
}

window.addEventListener('pagehide', () => {
  ready = false;
  if (stopWatching) stopWatching();
  if (auth) { auth.disposeAuth(); render(auth.getAuthState()); }
});
window.addEventListener('pageshow', (event) => { if (event.persisted) location.reload(); });
void initialize();
