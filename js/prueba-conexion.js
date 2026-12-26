const $ = (id) => document.getElementById(id);
const fields = $('login-fields');
let db;
let busy = false;
let ready = false;
let currentUser = null;
let epoch = 0;
let unsubscribe = null;

function message(text, kind = 'ok') {
  $('message').textContent = text;
  $('message').dataset.kind = kind;
  $('message').hidden = !text;
}

function badge(id, text, state = 'idle') {
  $(id).textContent = text;
  $(id).dataset.state = state;
}

function updateButtons() {
  fields.disabled = !ready || busy;
  $('connect-button').disabled = !ready || busy;
  $('logout-button').disabled = !ready || busy;
  $('verify-button').disabled = !ready || busy || !currentUser;
  $('business-select').disabled = busy;
  document.body.setAttribute('aria-busy', String(busy));
}

function clearAccess() {
  epoch += 1;
  $('access-content').hidden = true;
  $('empty-access').hidden = false;
  $('business-select').replaceChildren();
  for (const id of ['business-name','role-name','role-code','currency','permission-count','category-count','register-count']) $(id).textContent = '—';
}

function clearIdentity() {
  currentUser = null;
  clearAccess();
  badge('session-state', 'Sin sesión');
  $('signed-email').textContent = 'No hay una cuenta verificada.';
  $('password').value = '';
  updateButtons();
}

async function action(work) {
  if (busy) return;
  busy = true;
  updateButtons();
  try { await work(); }
  catch (error) {
    message(error?.message || 'No se pudo completar la comprobación.', 'error');
    if (['LOGIN_REQUIRED','SESSION_INVALID','SESSION_CHANGED'].includes(error?.code)) clearIdentity();
  } finally { busy = false; updateButtons(); }
}

async function checkAccess(preferredBusiness) {
  clearAccess();
  const version = epoch;
  const access = await db.getMyAccess();
  if (epoch !== version) return false;
  currentUser = access.user;
  $('signed-email').textContent = access.user.email;
  badge('session-state', 'Sesión verificada', 'ok');
  if (!access.businesses.length) {
    throw new db.DatabaseError('Tu cuenta ha iniciado sesión, pero no está vinculada activamente a ningún negocio. Comprueba el UID usado en seed.sql y el estado del miembro.', 'NO_BUSINESS_ACCESS');
  }
  for (const business of access.businesses) {
    const option = document.createElement('option');
    option.value = business.id;
    option.textContent = business.display_name;
    $('business-select').append(option);
  }
  const businessId = access.businesses.some((b) => b.id === preferredBusiness) ? preferredBusiness : access.businesses[0].id;
  $('business-select').value = businessId;
  const report = await db.verifyBusinessAccess(businessId);
  if (epoch !== version) return false;
  const business = report.business;
  $('business-name').textContent = business.display_name;
  $('role-name').textContent = business.role?.name || 'Perfil personalizado';
  $('role-code').textContent = business.role?.code || '—';
  $('currency').textContent = business.currency;
  $('permission-count').textContent = String(business.permissions.length);
  $('category-count').textContent = report.counts.categories === null ? '—' : String(report.counts.categories);
  $('register-count').textContent = report.counts.registers === null ? '—' : String(report.counts.registers);
  $('verified-label').textContent = report.isAdministrator ? 'Administrador verificado' : 'Acceso verificado · Revisa tu perfil';
  $('empty-access').hidden = true;
  $('access-content').hidden = false;
  badge('connection-state', 'Conectado', 'ok');
  message(report.isAdministrator ? 'Conexión y acceso de administrador verificados correctamente.' : 'La conexión funciona. Esta cuenta tiene un perfil distinto al administrador completo.');
  return true;
}

async function restoreSession() {
  const user = await db.getCurrentUser();
  if (!user) { clearIdentity(); return; }
  currentUser = user;
  await checkAccess();
}

$('login-form').addEventListener('submit', (event) => {
  event.preventDefault();
  if (!ready || busy) return;
  const email = $('email').value;
  const password = $('password').value;
  $('password').value = '';
  $('password').type = 'password';
  $('toggle-password').textContent = 'Mostrar';
  $('toggle-password').setAttribute('aria-label', 'Mostrar contraseña');
  $('toggle-password').setAttribute('aria-pressed', 'false');
  void action(async () => {
    clearAccess();
    message('Verificando tu cuenta y los permisos del servidor…');
    currentUser = await db.signIn(email, password);
    $('signed-email').textContent = currentUser.email;
    badge('session-state', 'Sesión iniciada', 'ok');
    await checkAccess();
  });
});

$('toggle-password').addEventListener('click', () => {
  const visible = $('password').type === 'password';
  $('password').type = visible ? 'text' : 'password';
  $('toggle-password').textContent = visible ? 'Ocultar' : 'Mostrar';
  $('toggle-password').setAttribute('aria-label', visible ? 'Ocultar contraseña' : 'Mostrar contraseña');
  $('toggle-password').setAttribute('aria-pressed', String(visible));
});

$('connect-button').addEventListener('click', () => void action(async () => {
  badge('connection-state', 'Comprobando…');
  message('Contactando con tu proyecto Supabase…');
  try {
    const result = await db.testConnection();
    badge('connection-state', 'Conectado', 'ok');
    message(result.emailEnabled ? 'Conexión correcta. Ya puedes iniciar sesión con tu administrador.' : 'Conexión correcta. Revisa el proveedor Email en Supabase si no puedes iniciar sesión.');
  } catch (error) { badge('connection-state', 'Revisar conexión', 'error'); throw error; }
}));

$('verify-button').addEventListener('click', () => {
  const selected = $('business-select').value;
  void action(() => checkAccess(selected));
});
$('business-select').addEventListener('change', () => {
  const selected = $('business-select').value;
  void action(() => checkAccess(selected));
});
$('logout-button').addEventListener('click', () => void action(async () => {
  try { await db.signOut(); }
  finally { clearIdentity(); }
  message('Sesión cerrada en este navegador. Los demás equipos mantienen su sesión.');
}));

async function initialize() {
  if (!['http:','https:'].includes(location.protocol)) {
    $('load-help').dataset.kind = 'error';
    $('load-help').textContent = 'Abre esta página mediante Live Server o un servidor HTTP. El doble clic sobre el HTML no permite cargar los módulos correctamente.';
    return;
  }
  try {
    db = await import('./db.js');
    const info = db.getConnectionInfo();
    $('project-host').textContent = info.host;
    await db.getClient();
    unsubscribe = await db.onSessionChange(({ event, user }) => {
      if (event === 'SIGNED_OUT') clearIdentity();
      if (event === 'SIGNED_IN' && user?.id !== currentUser?.id) {
        clearIdentity();
        // Fuera del callback del SDK y sin consultas mientras otra acción está en curso.
        if (!busy) setTimeout(() => { if (!busy && ready) void action(restoreSession); }, 0);
      }
    });
    ready = true;
    $('load-help').hidden = true;
    updateButtons();
    await action(restoreSession);
  } catch (error) {
    $('load-help').dataset.kind = 'error';
    $('load-help').textContent = error?.name === 'DatabaseError' ? error.message : 'No se cargaron los módulos. Revisa que existan js/config.js y js/db.js y que la página se abra mediante un servidor HTTP.';
    updateButtons();
  }
}

window.addEventListener('pagehide', () => {
  clearIdentity();
  if (unsubscribe) unsubscribe();
});
window.addEventListener('pageshow', (event) => { if (event.persisted) location.reload(); });
void initialize();
