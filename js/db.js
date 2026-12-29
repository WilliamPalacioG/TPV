import { getSupabaseConfig } from "./config.js";

const SDK_URL = "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.121.0/+esm";

const REQUEST_TIMEOUT_MS = 15e3;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let clientPromise = null;

export class DatabaseError extends Error {
    constructor(message, code = "DATABASE_ERROR", {retryable: retryable = false, status: status = null} = {}) {
        super(message);
        this.name = "DatabaseError";
        this.code = code;
        this.retryable = retryable;
        this.status = status;
    }
}

function readableError(error) {
    if (error instanceof DatabaseError) return error;
    const rawCode = String(error?.code || "");
    const code = /^[a-z0-9_]{1,60}$/i.test(rawCode) ? rawCode : "DATABASE_ERROR";
    const status = typeof error?.status === "number" ? error.status : null;
    if (code === "invalid_credentials") {
        return new DatabaseError("Correo o contraseña incorrectos. Usa la cuenta creada en Authentication → Users.", code);
    }
    if (code === "email_not_confirmed") {
        return new DatabaseError("El correo no está confirmado. Revisa tu usuario en Supabase Auth y la opción Auto confirm user.", code);
    }
    if ([ "over_request_rate_limit", "over_email_send_rate_limit", "too_many_requests" ].includes(code) || status === 429) {
        return new DatabaseError("Demasiados intentos. Espera unos minutos antes de volver a probar.", "RATE_LIMIT");
    }
    if (code === "PGRST202" || code === "42883") {
        return new DatabaseError("No se encuentra una función del TPV. Comprueba que config.js apunta a SWP-TPV y que sus migraciones están aplicadas.", "MISSING_RPC");
    }
    if (code === "PGRST116") {
        return new DatabaseError("El negocio no está disponible para esta cuenta. Revisa su vinculación y permisos.", "NO_BUSINESS_ACCESS");
    }
    if (code === "42501") {
        return new DatabaseError("La cuenta no tiene permiso para esta operación. Comprueba su rol y que esté activa.", "PERMISSION_DENIED");
    }
    if (code === "40001") {
        return new DatabaseError("Otro equipo modificó estos datos. Recarga antes de corregir o reenviar la operación.", "CONFLICTO_VERSION");
    }
    if ([ "P0001", "22023", "55000" ].includes(code)) {
        return new DatabaseError(String(error.message || "El servidor rechazó la operación.").slice(0, 500), code);
    }
    if (status === 401 || [ "session_not_found", "refresh_token_not_found", "bad_jwt", "session_expired" ].includes(code)) {
        return new DatabaseError("La sesión o la clave pública no son válidas. Comprueba config.js e inicia sesión de nuevo.", "SESSION_INVALID");
    }
    if (error instanceof TypeError || error?.name === "AbortError" || error?.name === "AuthRetryableFetchError" || status === 0 || status !== null && status >= 500 || !rawCode && /failed to fetch|fetch failed|networkerror|load failed|aborted/i.test(String(error?.message || ""))) {
        return new DatabaseError("No se pudo contactar con Supabase. Revisa internet, la URL y si el proyecto está activo.", "NETWORK", {
            retryable: true
        });
    }
    return new DatabaseError("No se pudo completar la petición a Supabase. Revisa la conexión y los permisos del proyecto.", code, {
        status: status
    });
}

async function timedFetch(input, init = {}) {
    const controller = new AbortController;
    const upstreamSignal = init.signal || (typeof Request !== "undefined" && input instanceof Request ? input.signal : null);
    const forwardAbort = () => controller.abort();
    if (upstreamSignal?.aborted) controller.abort(); else upstreamSignal?.addEventListener("abort", forwardAbort, {
        once: true
    });
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
        return await fetch(input, {
            ...init,
            signal: controller.signal
        });
    } finally {
        clearTimeout(timer);
        upstreamSignal?.removeEventListener("abort", forwardAbort);
    }
}

function publicUser(user) {
    return user ? Object.freeze({
        id: user.id,
        email: user.email || ""
    }) : null;
}

export function getConnectionInfo() {
    try {
        const config = getSupabaseConfig();
        return Object.freeze({
            url: config.url,
            host: new URL(config.url).host
        });
    } catch (error) {
        throw new DatabaseError(error.message, "CONFIG");
    }
}

export async function getClient() {
    if (!clientPromise) {
        clientPromise = (async () => {
            let config;
            try {
                config = getSupabaseConfig();
            } catch (error) {
                throw new DatabaseError(error.message, "CONFIG");
            }
            let sdk;
            try {
                sdk = await (import(SDK_URL));
            } catch {
                throw new DatabaseError("No se pudo cargar el SDK de Supabase. Revisa internet o el bloqueo de cdn.jsdelivr.net y recarga la página.", "SDK_LOAD");
            }
            return sdk.createClient(config.url, config.publishableKey, {
                db: {
                    schema: "public"
                },
                auth: {
                    persistSession: true,
                    autoRefreshToken: true,
                    detectSessionInUrl: false,
                    storageKey: `swp-tpv:${new URL(config.url).hostname}:auth:v1`
                },
                global: {
                    fetch: timedFetch
                }
            });
        })().catch(error => {
            clientPromise = null;
            throw readableError(error);
        });
    }
    return clientPromise;
}

export async function testConnection() {
    await getClient();
    const {url: url, publishableKey: publishableKey} = getSupabaseConfig();
    let response;
    try {
        response = await timedFetch(`${url}/auth/v1/settings`, {
            method: "GET",
            headers: {
                apikey: publishableKey,
                Accept: "application/json"
            },
            credentials: "omit",
            cache: "no-store"
        });
    } catch (error) {
        throw readableError(error);
    }
    if (response.status === 401 || response.status === 403) {
        throw new DatabaseError("Supabase rechazó la clave pública. Copia la Publishable key completa del mismo proyecto que la URL.", "API_KEY");
    }
    if (!response.ok) {
        throw new DatabaseError("Supabase no está disponible. Comprueba la URL y el estado del proyecto en el panel.", "PROJECT_UNAVAILABLE", {
            status: response.status
        });
    }
    let settings;
    try {
        settings = await response.json();
    } catch {
        throw new DatabaseError("La URL no devolvió una respuesta válida de Supabase Auth.", "INVALID_RESPONSE");
    }
    if (!settings?.external || typeof settings.external !== "object") {
        throw new DatabaseError("La respuesta no corresponde a Supabase Auth. Comprueba la Project URL.", "INVALID_RESPONSE");
    }
    return Object.freeze({
        connected: true,
        host: new URL(url).host,
        emailEnabled: settings.external.email === true
    });
}

export async function signIn(email, password) {
    if (typeof email !== "string" || !email.trim() || typeof password !== "string" || !password.length) {
        throw new DatabaseError("Introduce tu correo y contraseña.", "CREDENTIALS_REQUIRED");
    }
    const client = await getClient();
    try {
        const previous = await client.auth.getSession();
        if (previous.error) throw previous.error;
        if (previous.data.session) {
            const {error: logoutError} = await client.auth.signOut({
                scope: "local"
            });
            if (logoutError) throw logoutError;
        }
        const {data: data, error: error} = await client.auth.signInWithPassword({
            email: email.trim(),
            password: password
        });
        if (error) throw error;
        if (!data.user) throw new DatabaseError("No se recibió el usuario autenticado.", "INVALID_RESPONSE");
        return publicUser(data.user);
    } catch (error) {
        throw readableError(error);
    }
}

export async function signOut() {
    const client = await getClient();
    const {error: error} = await client.auth.signOut({
        scope: "local"
    });
    if (error) throw readableError(error);
}

export async function getCurrentUser() {
    const client = await getClient();
    try {
        const {data: sessionData, error: sessionError} = await client.auth.getSession();
        if (sessionError) throw sessionError;
        if (!sessionData.session) return null;
        const {data: data, error: error} = await client.auth.getUser();
        if (error) throw error;
        return publicUser(data.user);
    } catch (error) {
        throw readableError(error);
    }
}

export async function getMyAccess() {
    const client = await getClient();
    const user = await getCurrentUser();
    if (!user) throw new DatabaseError("Inicia sesión para consultar el acceso al TPV.", "LOGIN_REQUIRED");
    try {
        const {data: data, error: error} = await client.rpc("tpv_get_my_access");
        if (error) throw error;
        if (!data || data.user_id !== user.id || !Array.isArray(data.businesses)) {
            throw new DatabaseError("La sesión cambió o el servidor devolvió datos inesperados. Vuelve a verificar el acceso.", "SESSION_CHANGED");
        }
        return {
            user: user,
            businesses: data.businesses
        };
    } catch (error) {
        throw readableError(error);
    }
}

export async function verifyBusinessAccess(businessId) {
    const access = await getMyAccess();
    const membership = access.businesses.find(business => business.id === businessId);
    if (!membership) throw new DatabaseError("Esta cuenta no está vinculada activamente a ese negocio. Revisa el UID utilizado al ejecutar seed.sql.", "NO_BUSINESS_ACCESS");
    const client = await getClient();
    const permissions = Array.isArray(membership.permissions) ? membership.permissions : [];
    const businessQuery = client.from("tpv_businesses").select("id,display_name,currency,timezone,theme").eq("id", businessId).single();
    const categoriesQuery = permissions.includes("catalog.read") ? client.from("tpv_categories").select("id", {
        count: "exact",
        head: true
    }).eq("business_id", businessId) : Promise.resolve({
        count: null,
        error: null
    });
    const registersQuery = permissions.includes("cash.read") ? client.from("tpv_cash_registers").select("id", {
        count: "exact",
        head: true
    }).eq("business_id", businessId) : Promise.resolve({
        count: null,
        error: null
    });
    try {
        const [business, categories, registers] = await Promise.all([ businessQuery, categoriesQuery, registersQuery ]);
        for (const result of [ business, categories, registers ]) if (result.error) throw result.error;
        return {
            user: access.user,
            business: {
                ...membership,
                ...business.data,
                permissions: permissions
            },
            counts: {
                categories: categories.count,
                registers: registers.count
            },
            isAdministrator: [ "settings.manage", "users.manage", "roles.manage" ].every(p => permissions.includes(p))
        };
    } catch (error) {
        throw readableError(error);
    }
}

export async function onSessionChange(listener) {
    if (typeof listener !== "function") throw new TypeError("Se esperaba una función.");
    const client = await getClient();
    const {data: data} = client.auth.onAuthStateChange((event, session) => {
        listener({
            event: event,
            user: publicUser(session?.user)
        });
    });
    return () => data.subscription.unsubscribe();
}

export async function executeOperation({operationId: operationId, businessId: businessId, deviceId: deviceId, expectedActorId: expectedActorId, command: command, payload: payload, clientCreatedAt: clientCreatedAt = null}) {
    if (![ operationId, businessId, deviceId, expectedActorId ].every(id => typeof id === "string" && UUID.test(id)) || typeof command !== "string" || !command || !payload || typeof payload !== "object" || Array.isArray(payload)) {
        throw new DatabaseError("La operación necesita UUID de operación, negocio, equipo y usuario esperado, comando y payload.", "INVALID_OPERATION");
    }
    const client = await getClient();
    let dispatched = false;
    try {
        const {data: sessionData, error: sessionError} = await client.auth.getSession();
        if (sessionError) throw sessionError;
        const accessToken = sessionData.session?.access_token;
        if (!accessToken) throw new DatabaseError("La sesión cambió antes de enviar la operación.", "SESSION_CHANGED");
        const {data: identity, error: identityError} = await client.auth.getUser(accessToken);
        if (identityError) throw identityError;
        if (identity.user?.id !== expectedActorId) {
            throw new DatabaseError("La cuenta cambió. La operación no se enviará con otra identidad.", "SESSION_CHANGED");
        }
        const query = client.rpc("tpv_execute", {
            p_operation_id: operationId,
            p_business_id: businessId,
            p_device_id: deviceId,
            p_command: command,
            p_payload: payload,
            p_client_created_at: clientCreatedAt
        }).setHeader("Authorization", "Bearer " + accessToken);
        dispatched = true;
        const {data: data, error: error, status: status} = await query;
        if (error) throw {
            ...error,
            status: status
        };
        if (!data || data.operation_id !== operationId) {
            throw new DatabaseError("No se pudo confirmar el resultado. Conserva la misma operationId para consultar o reintentar el comando.", "RESULT_UNCONFIRMED", {
                retryable: true
            });
        }
        return data;
    } catch (error) {
        const translated = readableError(error);
        translated.outcomeUnknown = dispatched && translated.retryable;
        throw translated;
    }
}

async function readRpc(name, args) {
    const client = await getClient();
    try {
        const {data: data, error: error} = await client.rpc(name, args);
        if (error) throw error;
        return data;
    } catch (error) {
        throw readableError(error);
    }
}

export function getOrderQuote(businessId, orderId) {
    return readRpc("tpv_get_order_quote", {
        p_business_id: businessId,
        p_order_id: orderId
    });
}

export function getCashTotals(businessId, sessionId) {
    return readRpc("tpv_get_cash_totals", {
        p_business_id: businessId,
        p_session_id: sessionId
    });
}
