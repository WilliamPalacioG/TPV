import * as db from "./db.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ADMIN_PERMISSIONS = [ "settings.manage", "users.manage", "roles.manage" ];

let options = {
    refreshIntervalMs: 6e4,
    staleAfterMs: 12e4
};

let snapshot;

let started = false;

let initialization = null;

let stopSessionListener = null;

let timer = null;

let staleTimer = null;

let queuedRefresh = null;

let generation = 0;

let intent = 0;

let lifecycle = 0;

let authJobs = 0;

let authQueue = Promise.resolve();

let pendingRefresh = null;

let preferenceUser = null;

let host = "";

const listeners = new Set;

export class AuthError extends Error {
    constructor(message, code) {
        super(message);
        this.name = "AuthError";
        this.code = code;
    }
}

function freeze(value) {
    if (value && typeof value === "object" && !Object.isFrozen(value)) {
        Object.values(value).forEach(freeze);
        Object.freeze(value);
    }
    return value;
}

function empty(status = "idle", error = null, user = null) {
    return {
        status: status,
        user: user,
        businesses: [],
        business: null,
        permissions: [],
        checkedAt: null,
        refreshing: false,
        error: error
    };
}

function errorInfo(error) {
    return {
        code: error?.code || "AUTH_ERROR",
        message: error?.message || "No se pudo verificar el acceso."
    };
}

function online() {
    return typeof navigator === "undefined" || navigator.onLine !== false;
}

function visible() {
    return typeof document === "undefined" || document.visibilityState !== "hidden";
}

function fresh() {
    return snapshot?.status === "authenticated" && online() && snapshot.checkedAt !== null && Date.now() >= snapshot.checkedAt && Date.now() - snapshot.checkedAt < options.staleAfterMs;
}

function emit(next) {
    clearTimeout(staleTimer);
    staleTimer = null;
    snapshot = freeze(next);
    if (snapshot.status === "authenticated") {
        staleTimer = setTimeout(() => {
            if (snapshot.status === "authenticated" && !fresh()) {
                emit(empty(online() ? "stale" : "offline", {
                    code: "ACCESS_STALE",
                    message: "El acceso necesita una comprobación actualizada del servidor."
                }));
            }
        }, Math.max(1, snapshot.checkedAt + options.staleAfterMs - Date.now() + 1));
    }
    for (const listener of listeners) {
        try {
            listener(getAuthState());
        } catch {}
    }
    return getAuthState();
}

snapshot = freeze(empty());

export function getAuthState() {
    if (snapshot.status === "authenticated" && !fresh()) {
        return freeze(empty(online() ? "stale" : "offline", {
            code: online() ? "ACCESS_STALE" : "OFFLINE",
            message: online() ? "Vuelve a verificar los permisos antes de continuar." : "Sin conexión. El acceso está pendiente de verificación."
        }));
    }
    return snapshot;
}

export function subscribeAuth(listener) {
    if (typeof listener !== "function") throw new TypeError("Se esperaba una función.");
    listeners.add(listener);
    try {
        listener(getAuthState());
    } catch {}
    return () => listeners.delete(listener);
}

function preferenceKey(userId) {
    return `swp-tpv:${host}:business:${userId}`;
}

function readPreference(userId) {
    try {
        const id = sessionStorage.getItem(preferenceKey(userId));
        return id && UUID.test(id) ? id : null;
    } catch {
        return null;
    }
}

function savePreference(userId, businessId) {
    preferenceUser = userId;
    try {
        sessionStorage.setItem(preferenceKey(userId), businessId);
    } catch {}
}

function clearPreference() {
    if (preferenceUser) {
        try {
            sessionStorage.removeItem(preferenceKey(preferenceUser));
        } catch {}
    }
    preferenceUser = null;
}

function normalizeAccess(access) {
    if (!access?.user || !UUID.test(access.user.id) || !Array.isArray(access.businesses)) {
        throw new AuthError("La respuesta de acceso no tiene el formato esperado.", "INVALID_ACCESS");
    }
    const businesses = access.businesses.map(b => {
        if (!b || !UUID.test(b.id) || !b.role || !UUID.test(b.role.id) || !Array.isArray(b.permissions)) {
            throw new AuthError("La respuesta de un negocio no tiene el formato esperado.", "INVALID_ACCESS");
        }
        return {
            id: b.id,
            display_name: String(b.display_name || ""),
            currency: String(b.currency || "EUR"),
            timezone: String(b.timezone || "Europe/Madrid"),
            role: {
                id: b.role.id,
                code: String(b.role.code || ""),
                name: String(b.role.name || "")
            },
            permissions: [ ...new Set(b.permissions.filter(p => typeof p === "string")) ].sort()
        };
    });
    return {
        user: {
            id: access.user.id,
            email: String(access.user.email || "")
        },
        businesses: businesses
    };
}

function applyAccess(access, explicitId = null) {
    const {user: user, businesses: businesses} = normalizeAccess(access);
    const previousId = snapshot.user?.id === user.id ? snapshot.business?.id : null;
    const wanted = explicitId || previousId || readPreference(user.id);
    preferenceUser = user.id;
    let selected = wanted ? businesses.find(b => b.id === wanted) : null;
    if (!wanted && businesses.length === 1) selected = businesses[0];
    if (!businesses.length) {
        return emit({
            ...empty("no_access", {
                code: "NO_BUSINESS_ACCESS",
                message: "Tu cuenta no tiene acceso activo a ningún negocio. Revisa la vinculación del usuario y su rol."
            }, user),
            checkedAt: Date.now()
        });
    }
    if (!selected) {
        return emit({
            ...empty("business_required", {
                code: "BUSINESS_REQUIRED",
                message: "Selecciona expresamente un negocio al que tengas acceso."
            }, user),
            businesses: businesses,
            checkedAt: Date.now()
        });
    }
    savePreference(user.id, selected.id);
    return emit({
        status: "authenticated",
        user: user,
        businesses: businesses,
        business: selected,
        permissions: [ ...selected.permissions ],
        checkedAt: Date.now(),
        refreshing: false,
        error: null
    });
}

function applyFailure(error) {
    const info = errorInfo(error);
    if ([ "LOGIN_REQUIRED", "SESSION_INVALID", "SESSION_CHANGED" ].includes(info.code)) {
        clearPreference();
        return emit(empty("anonymous", info.code === "LOGIN_REQUIRED" ? null : info));
    }
    return emit(empty(!online() || info.code === "NETWORK" ? "offline" : "error", info));
}

async function performRefresh({explicitId: explicitId = null, invalidate: invalidate = false} = {}) {
    if (!online()) {
        generation += 1;
        return emit(empty("offline", {
            code: "OFFLINE",
            message: "Sin conexión. El acceso está pendiente de verificación."
        }));
    }
    if (!explicitId && pendingRefresh?.generation === generation) return pendingRefresh.promise;
    const request = ++generation;
    if (invalidate || !fresh()) emit(empty("checking")); else emit({
        ...snapshot,
        refreshing: true,
        error: null
    });
    const work = (async () => {
        try {
            const access = await db.getMyAccess();
            if (request !== generation || !started) return getAuthState();
            return applyAccess(access, explicitId);
        } catch (error) {
            if (request !== generation || !started) return getAuthState();
            return applyFailure(error);
        } finally {
            if (pendingRefresh?.generation === request) pendingRefresh = null;
        }
    })();
    pendingRefresh = {
        generation: request,
        promise: work
    };
    return work;
}

function scheduleRefresh() {
    if (!started || authJobs || queuedRefresh !== null || !visible()) return;
    queuedRefresh = setTimeout(() => {
        queuedRefresh = null;
        if (started && !authJobs && visible()) void performRefresh();
    }, 0);
}

function sessionChanged({event: event, user: user}) {
    if (!started || authJobs) return;
    if (event === "SIGNED_OUT") {
        generation += 1;
        clearPreference();
        emit(empty("anonymous"));
        return;
    }
    if (event === "SIGNED_IN" && user?.id !== snapshot.user?.id) {
        generation += 1;
        emit(empty("checking"));
    }
    if ([ "SIGNED_IN", "TOKEN_REFRESHED", "USER_UPDATED" ].includes(event)) scheduleRefresh();
}

function wentOffline() {
    if (!started) return;
    generation += 1;
    emit(empty("offline", {
        code: "OFFLINE",
        message: "Sin conexión. El acceso está pendiente de verificación."
    }));
}

function regainedFocus() {
    if (started && !authJobs && visible()) {
        generation += 1;
        if (fresh()) emit({
            ...snapshot,
            refreshing: true,
            error: null
        }); else emit(empty(online() ? "checking" : "offline"));
        scheduleRefresh();
    }
}

export function initializeAuth(settings = {}) {
    if (initialization) return initialization;
    if (started) return Promise.resolve(getAuthState());
    const interval = settings.refreshIntervalMs ?? 6e4;
    const stale = settings.staleAfterMs ?? 12e4;
    if (!Number.isFinite(interval) || interval < 1e3 || !Number.isFinite(stale) || stale < interval) {
        return Promise.reject(new AuthError("Los intervalos de verificación no son válidos.", "INVALID_SETTINGS"));
    }
    options = {
        refreshIntervalMs: interval,
        staleAfterMs: stale
    };
    started = true;
    const launch = ++lifecycle;
    initialization = (async () => {
        try {
            host = db.getConnectionInfo().host;
            const stop = await db.onSessionChange(sessionChanged);
            if (!started || launch !== lifecycle) {
                stop();
                return getAuthState();
            }
            stopSessionListener = stop;
            window.addEventListener("offline", wentOffline);
            window.addEventListener("online", regainedFocus);
            window.addEventListener("focus", regainedFocus);
            document.addEventListener("visibilitychange", regainedFocus);
            timer = setInterval(() => {
                if (!authJobs && visible()) scheduleRefresh();
            }, options.refreshIntervalMs);
            return authJobs ? getAuthState() : await performRefresh({
                invalidate: true
            });
        } catch (error) {
            if (!started || launch !== lifecycle) return getAuthState();
            started = false;
            return emit(empty("error", errorInfo(error)));
        }
    })().finally(() => {
        if (launch === lifecycle) initialization = null;
    });
    return initialization;
}

export async function refreshAuth() {
    if (!started) return initializeAuth();
    if (initialization) await initialization;
    if (authJobs) return getAuthState();
    return performRefresh();
}

function enqueue(job) {
    authJobs += 1;
    const result = authQueue.catch(() => {}).then(job);
    authQueue = result.catch(() => {});
    return result.finally(() => {
        authJobs -= 1;
    });
}

export function login(email, password) {
    const request = ++intent;
    generation += 1;
    clearPreference();
    emit(empty("signing_in"));
    return enqueue(async () => {
        if (request !== intent) throw new AuthError("Inicio de sesión sustituido por otra acción.", "AUTH_CANCELLED");
        await initializeAuth();
        if (request !== intent) throw new AuthError("Inicio de sesión cancelado.", "AUTH_CANCELLED");
        if (!started) throw new AuthError("No se pudo inicializar la conexión.", "AUTH_NOT_READY");
        try {
            await db.signIn(email, password);
            if (request !== intent || !started) {
                await db.signOut();
                throw new AuthError("Inicio de sesión cancelado.", "AUTH_CANCELLED");
            }
            return await performRefresh({
                invalidate: true
            });
        } catch (error) {
            if (request === intent && started) {
                generation += 1;
                emit(empty(error?.code === "NETWORK" ? "offline" : "anonymous", errorInfo(error)));
            }
            throw error;
        }
    });
}

export function logout() {
    const request = ++intent;
    generation += 1;
    clearPreference();
    emit(empty("signing_out"));
    return enqueue(async () => {
        try {
            await db.signOut();
            if (request === intent) emit(empty("anonymous"));
            return getAuthState();
        } catch (error) {
            if (request === intent) emit(empty("anonymous", errorInfo(error)));
            throw error;
        }
    });
}

export async function selectBusiness(businessId) {
    await initializeAuth();
    if (authJobs) throw new AuthError("Espera a que termine el cambio de sesión.", "AUTH_BUSY");
    if (!UUID.test(businessId) || !snapshot.businesses.some(b => b.id === businessId)) {
        throw new AuthError("Selecciona uno de los negocios devueltos por el servidor.", "INVALID_BUSINESS");
    }
    const userId = snapshot.user.id;
    savePreference(userId, businessId);
    return performRefresh({
        explicitId: businessId,
        invalidate: true
    });
}

export function can(permission) {
    return typeof permission === "string" && fresh() && snapshot.permissions.includes(permission);
}

export function canAny(permissions) {
    return Array.isArray(permissions) && permissions.some(can);
}

export function isAdministrator() {
    return ADMIN_PERMISSIONS.every(can);
}

export function requirePermission(permission) {
    if (!can(permission)) throw new AuthError("Tu acceso actual no permite esta acción. Vuelve a verificar la sesión y los permisos.", "PERMISSION_REQUIRED");
    return snapshot.business;
}

export function disposeAuth() {
    started = false;
    lifecycle += 1;
    initialization = null;
    pendingRefresh = null;
    generation += 1;
    intent += 1;
    clearInterval(timer);
    timer = null;
    clearTimeout(queuedRefresh);
    queuedRefresh = null;
    stopSessionListener?.();
    stopSessionListener = null;
    window.removeEventListener("offline", wentOffline);
    window.removeEventListener("online", regainedFocus);
    window.removeEventListener("focus", regainedFocus);
    document.removeEventListener("visibilitychange", regainedFocus);
    emit(empty());
}
