export const SUPABASE_CONFIG = Object.freeze({
    url: 'https://pgizgjxvcgwwrfvgawoe.supabase.co',
    publishableKey: 'sb_publishable_YTJBPO0AaOs0-ZSBiQp_Cw_buj9NYKn',
});

export function getSupabaseConfig(config = SUPABASE_CONFIG) {
    if (!config || typeof config.url !== "string" || typeof config.publishableKey !== "string") {
        throw new Error("La configuración de Supabase debe contener url y publishableKey.");
    }
    const url = config.url.trim();
    const publishableKey = config.publishableKey.trim();
    if (!url || !publishableKey || url.startsWith("PEGA_") || publishableKey.startsWith("PEGA_")) {
        throw new Error("Completa la Project URL y la Publishable key en js/config.js.");
    }
    let parsed;
    try {
        parsed = new URL(url);
    } catch {
        throw new Error("Project URL no válida. Copia la URL del proyecto desde Connect en Supabase.");
    }
    if (!url.startsWith("https://") || parsed.protocol !== "https:" || !/^[a-z0-9-]+\.supabase\.co$/.test(parsed.hostname) || parsed.username || parsed.password || parsed.port || parsed.pathname !== "/" || parsed.search || parsed.hash) {
        throw new Error("Usa la Project URL raíz: https://IDENTIFICADOR.supabase.co, sin /rest/v1 ni enlaces del panel.");
    }
    if (!/^sb_publishable_[A-Za-z0-9_-]+$/.test(publishableKey)) {
        throw new Error("Usa la Publishable key que empieza por sb_publishable_. No uses claves secretas, service_role ni tokens de sesión.");
    }
    return Object.freeze({
        url: parsed.origin,
        publishableKey: publishableKey
    });
}
