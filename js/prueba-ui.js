/** Página de prueba local de ui.js. No importa db/auth ni llama a Supabase. */
import {
  initializeUI, subscribeTheme, setTheme, notify, confirmAction,
  formatMoney, parseMoneyInput, formatDateTime, withBusyButton,
  bindConnectionIndicator, disposeUI,
} from './ui.js';

const $ = (id) => document.getElementById(id);
const labels = { light: 'Claro', dark: 'Oscuro', system: 'Sistema' };
let tasks = 0;

function formatExample() {
  try {
    const cents = parseMoneyInput($('money-input').value);
    $('money-input').removeAttribute('aria-invalid');
    $('money-result').textContent = formatMoney(cents);
    $('cents-result').textContent = String(cents);
  } catch (error) {
    $('money-input').setAttribute('aria-invalid', 'true');
    $('money-result').textContent = 'Revisa el importe';
    $('cents-result').textContent = '—';
    notify(error.message, { kind: 'error' });
  }
}

try {
  initializeUI({ locale: 'es-ES', timeZone: 'Europe/Madrid' });
  bindConnectionIndicator($('network'));
  subscribeTheme((theme) => {
    document.querySelectorAll('input[name="theme"]').forEach((input) => { input.checked = input.value === theme.mode; });
    $('theme-result').textContent = `Preferencia: ${labels[theme.mode]}. Aspecto actual: ${labels[theme.resolved].toLowerCase()}.`;
  });
  document.querySelectorAll('input[name="theme"]').forEach((input) => {
    input.addEventListener('change', () => { if (input.checked) setTheme(input.value); });
  });
  const messages = {
    info: 'Este es un mensaje informativo de prueba.',
    success: 'La prueba del aviso se ha completado.',
    warning: 'Este aviso de atención se cierra con la ×.',
    error: 'Este es un error de ejemplo. No se ha realizado ninguna operación.',
  };
  document.querySelectorAll('[data-notice]').forEach((button) => {
    button.addEventListener('click', () => notify(messages[button.dataset.notice], { kind: button.dataset.notice }));
  });
  $('test-confirm').addEventListener('click', async () => {
    try {
      const accepted = await confirmAction({
        title: '¿Confirmar esta prueba?',
        message: 'Solo comprobaremos tu respuesta. No se borrará ni modificará ningún dato del TPV.',
        confirmLabel: 'Confirmar prueba', danger: true,
      });
      $('confirm-result').textContent = accepted ? 'Has confirmado la prueba. No se modificaron datos.' : 'Prueba cancelada. No se modificaron datos.';
    } catch (error) { notify(error.message, { kind: 'error' }); }
  });
  $('test-money').addEventListener('click', formatExample);
  $('money-input').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') { event.preventDefault(); formatExample(); }
  });
  $('test-busy').addEventListener('click', async (event) => {
    try {
      await withBusyButton(event.currentTarget, async () => {
        await new Promise((resolve) => setTimeout(resolve, 900));
        tasks += 1;
        $('task-result').textContent = `Tareas de ejemplo terminadas: ${tasks}`;
      }, { label: 'Probando…' });
    } catch (error) { notify(error.message, { kind: 'error' }); }
  });
  formatExample();
  $('date-result').textContent = formatDateTime(new Date());
  $('test-controls').disabled = false;
  $('boot').hidden = true;
} catch (error) {
  $('boot').textContent = `No se pudo iniciar la interfaz. ${error.message}`;
}

window.addEventListener('pagehide', disposeUI);
window.addEventListener('pageshow', (event) => { if (event.persisted) window.location.reload(); });
