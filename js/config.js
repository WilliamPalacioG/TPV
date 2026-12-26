/**
 * SWP TPV — Configuración pública de conexión.
 * Guarda este archivo en la carpeta js/ de tu proyecto web.
 *
 * CAMBIA SOLO LOS DOS VALORES DE ABAJO, conservando las comillas.
 * Ambos se copian del proyecto SWP-TPV en Supabase > Connect.
 * La clave elegida debe ser Publishable key: empieza por sb_publishable_.
 * Si no aparece, revisa Settings > API Keys y crea las claves modernas.
 *
 * Este archivo será visible en GitHub Pages. Nunca pongas aquí una clave
 * sb_secret_, service_role, una contraseña, un JWT de sesión o una conexión SQL.
 * Los accesos dependen del inicio de sesión, RLS y las funciones SQL instaladas.
 * Nombre del bar, logo, precios y usuarios se configuran en la base de datos.
 */

export const SUPABASE_CONFIG = Object.freeze({
  url: 'https://pgizgjxvcgwwrfvgawoe.supabase.co',
  publishableKey: 'sb_publishable_YTJBPO0AaOs0-ZSBiQp_Cw_buj9NYKn',
});

/**
 * Devuelve los valores normalizados para el futuro módulo db.js.
 * Comprueba el formato localmente; no hace peticiones ni autentica la clave.
 * La conexión real se probará al crear el cliente Supabase en db.js.
 * La importación de este archivo por sí sola no inicia ninguna conexión.
 *
 * Se admite la URL estándar del proyecto alojado en Supabase (*.supabase.co)
 * y la clave pública moderna. Una clave anon antigua no sirve en este archivo.
 */
export function getSupabaseConfig(config = SUPABASE_CONFIG) {
  if (
    !config ||
    typeof config.url !== 'string' ||
    typeof config.publishableKey !== 'string'
  ) {
    throw new Error('La configuración de Supabase debe contener url y publishableKey.');
  }

  const url = config.url.trim();
  const publishableKey = config.publishableKey.trim();

  if (!url || !publishableKey || url.startsWith('PEGA_') || publishableKey.startsWith('PEGA_')) {
    throw new Error('Completa la Project URL y la Publishable key en js/config.js.');
  }

  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('Project URL no válida. Copia la URL del proyecto desde Connect en Supabase.');
  }

  if (
    !url.startsWith('https://') ||
    parsed.protocol !== 'https:' ||
    !/^[a-z0-9-]+\.supabase\.co$/.test(parsed.hostname) ||
    parsed.username || parsed.password || parsed.port ||
    parsed.pathname !== '/' || parsed.search || parsed.hash
  ) {
    throw new Error('Usa la Project URL raíz: https://IDENTIFICADOR.supabase.co, sin /rest/v1 ni enlaces del panel.');
  }

  if (!/^sb_publishable_[A-Za-z0-9_-]+$/.test(publishableKey)) {
    throw new Error('Usa la Publishable key que empieza por sb_publishable_. No uses claves secretas, service_role ni tokens de sesión.');
  }

  // Los mensajes de error nunca incluyen el valor de una clave introducida.
  return Object.freeze({ url: parsed.origin, publishableKey });
}
