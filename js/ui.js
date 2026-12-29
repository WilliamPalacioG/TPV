const THEME_KEY = "swp-tpv:ui:theme";

const THEMES = new Set([ "system", "light", "dark" ]);

const KINDS = new Set([ "info", "success", "warning", "error" ]);

const MAX_CENTS = 99999999999;

let settings = {
    locale: "es-ES",
    timeZone: "Europe/Madrid"
};

let started = false;

let themeMode = "system";

let media;

let toastHost;

let activeDialog = null;

let dialogNumber = 0;

const themeListeners = new Set;

const notices = new Set;

const connections = new Set;

const busyButtons = new WeakMap;

function readTheme() {
    try {
        const stored = localStorage.getItem(THEME_KEY);
        return THEMES.has(stored) ? stored : "system";
    } catch {
        return "system";
    }
}

function emitTheme() {
    const resolved = themeMode === "system" ? media.matches ? "dark" : "light" : themeMode;
    document.documentElement.dataset.theme = resolved;
    const state = getTheme();
    for (const listener of themeListeners) {
        try {
            listener(state);
        } catch {}
    }
}

function onStorage(event) {
    if (event.key === THEME_KEY || event.key === null) {
        themeMode = readTheme();
        emitTheme();
    }
}

export function configureUI({locale: locale = settings.locale, timeZone: timeZone = settings.timeZone} = {}) {
    new Intl.NumberFormat(locale);
    new Intl.DateTimeFormat(locale, {
        timeZone: timeZone
    });
    settings = {
        locale: locale,
        timeZone: timeZone
    };
    return Object.freeze({
        ...settings
    });
}

export function initializeUI(options = {}) {
    configureUI(options);
    if (started) return getTheme();
    if (!document.body) throw new Error("Inicializa la interfaz después de cargar el HTML.");
    media = window.matchMedia("(prefers-color-scheme: dark)");
    themeMode = readTheme();
    toastHost = document.createElement("section");
    toastHost.className = "swp-notices";
    toastHost.setAttribute("aria-label", "Avisos del sistema");
    document.body.append(toastHost);
    media.addEventListener("change", emitTheme);
    window.addEventListener("storage", onStorage);
    started = true;
    emitTheme();
    return getTheme();
}

export function getTheme() {
    return Object.freeze({
        mode: themeMode,
        resolved: themeMode === "system" ? media?.matches ? "dark" : "light" : themeMode
    });
}

export function setTheme(mode) {
    if (!THEMES.has(mode)) throw new TypeError("Tema no válido: usa system, light o dark.");
    initializeUI();
    themeMode = mode;
    try {
        localStorage.setItem(THEME_KEY, mode);
    } catch {}
    emitTheme();
    return getTheme();
}

export function subscribeTheme(listener) {
    if (typeof listener !== "function") throw new TypeError("Se esperaba una función.");
    initializeUI();
    themeListeners.add(listener);
    try {
        listener(getTheme());
    } catch {}
    return () => themeListeners.delete(listener);
}

export function formatMoney(cents) {
    if (!Number.isSafeInteger(cents) || Math.abs(cents) > MAX_CENTS) {
        throw new TypeError("El importe debe ser un entero de céntimos dentro del límite admitido.");
    }
    return new Intl.NumberFormat(settings.locale, {
        style: "currency",
        currency: "EUR",
        minimumFractionDigits: 2,
        maximumFractionDigits: 2
    }).format(cents / 100);
}

export function parseMoneyInput(value, {allowNegative: allowNegative = false} = {}) {
    if (typeof value !== "string") throw new TypeError("Escribe el importe como texto.");
    const match = /^(-?)(\d{1,9})(?:[,.](\d{1,2}))?$/.exec(value.trim());
    if (!match || match[1] && !allowNegative) {
        throw new TypeError("Usa un importe como 12,50, sin millares ni símbolo de euro.");
    }
    const cents = Number(match[2]) * 100 + Number((match[3] || "").padEnd(2, "0"));
    return cents === 0 ? 0 : match[1] ? -cents : cents;
}

export function formatDateTime(value, {timeZone: timeZone = settings.timeZone} = {}) {
    if (value === null || value === undefined) return "—";
    if (typeof value === "string" && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) {
        throw new TypeError("La fecha debe indicar su zona horaria, por ejemplo con Z.");
    }
    if (!(value instanceof Date) && typeof value !== "string" && typeof value !== "number") {
        throw new TypeError("Fecha no válida.");
    }
    const date = value instanceof Date ? value : new Date(value);
    if (!Number.isFinite(date.getTime())) throw new TypeError("Fecha no válida.");
    return new Intl.DateTimeFormat(settings.locale, {
        timeZone: timeZone,
        dateStyle: "medium",
        timeStyle: "short",
        hourCycle: "h23"
    }).format(date);
}

export function notify(message, {kind: kind = "info", duration: duration = (kind === "error" || kind === "warning" ? 0 : 6e3)} = {}) {
    if (!KINDS.has(kind)) throw new TypeError("Tipo de aviso no válido.");
    if (!Number.isFinite(duration) || duration < 0 || duration > 6e4) throw new TypeError("Duración no válida.");
    initializeUI();
    const item = document.createElement("div");
    item.className = "swp-notice";
    item.dataset.kind = kind;
    const body = document.createElement("p");
    body.setAttribute("role", kind === "error" ? "alert" : "status");
    body.setAttribute("aria-atomic", "true");
    const label = {
        info: "Información",
        success: "Correcto",
        warning: "Atención",
        error: "Error"
    }[kind];
    const heading = document.createElement("strong");
    heading.textContent = `${label}. `;
    const text = document.createTextNode(String(message));
    const close = document.createElement("button");
    close.type = "button";
    close.className = "swp-notice-close";
    close.textContent = "×";
    close.setAttribute("aria-label", "Cerrar aviso");
    item.append(body, close);
    toastHost.append(item);
    body.append(heading, text);
    let timer;
    let remaining = duration;
    let since = 0;
    let pointerInside = false;
    let closed = false;
    function pause() {
        if (timer) {
            clearTimeout(timer);
            timer = null;
            remaining = Math.max(0, remaining - (Date.now() - since));
        }
    }
    function resume() {
        if (closed || !duration || timer || pointerInside || item.contains(document.activeElement)) return;
        since = Date.now();
        timer = setTimeout(dismiss, remaining);
    }
    function dismiss() {
        if (closed) return;
        closed = true;
        clearTimeout(timer);
        notices.delete(dismiss);
        item.remove();
    }
    item.addEventListener("pointerenter", () => {
        pointerInside = true;
        pause();
    });
    item.addEventListener("pointerleave", () => {
        pointerInside = false;
        resume();
    });
    item.addEventListener("focusin", pause);
    item.addEventListener("focusout", () => queueMicrotask(resume));
    close.addEventListener("click", dismiss);
    notices.add(dismiss);
    resume();
    return dismiss;
}

export function confirmAction({title: title = "Confirmar acción", message: message = "", confirmLabel: confirmLabel = "Confirmar", danger: danger = false, signal: signal} = {}) {
    initializeUI();
    if (signal?.aborted) return Promise.resolve(false);
    if (activeDialog) return Promise.reject(new Error("Ya hay una confirmación abierta."));
    const dialog = document.createElement("dialog");
    if (typeof dialog.showModal !== "function") {
        return Promise.reject(new Error("Actualiza el navegador para mostrar las confirmaciones."));
    }
    dialog.className = "swp-dialog";
    dialog.dataset.danger = String(Boolean(danger));
    const id = `swp-dialog-${++dialogNumber}`;
    const heading = document.createElement("h2");
    heading.id = `${id}-title`;
    heading.textContent = String(title);
    const description = document.createElement("p");
    description.id = `${id}-description`;
    description.textContent = String(message);
    dialog.setAttribute("aria-labelledby", heading.id);
    dialog.setAttribute("aria-describedby", description.id);
    const actions = document.createElement("div");
    actions.className = "swp-actions";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "swp-button swp-button-secondary";
    cancel.textContent = "Cancelar";
    cancel.autofocus = true;
    const accept = document.createElement("button");
    accept.type = "button";
    accept.className = danger ? "swp-button swp-button-danger" : "swp-button";
    accept.textContent = String(confirmLabel);
    actions.append(cancel, accept);
    dialog.append(heading, description, actions);
    document.body.append(dialog);
    const previous = document.activeElement;
    return new Promise((resolve, reject) => {
        let finished = false;
        function finish(accepted = false, error = null) {
            if (finished) return;
            finished = true;
            signal?.removeEventListener("abort", abort);
            if (dialog.open) dialog.close();
            dialog.remove();
            activeDialog = null;
            if (previous instanceof HTMLElement && previous.isConnected) previous.focus({
                preventScroll: true
            });
            if (error) reject(error); else resolve(accepted);
        }
        const abort = () => finish(false);
        activeDialog = abort;
        signal?.addEventListener("abort", abort, {
            once: true
        });
        cancel.addEventListener("click", abort);
        accept.addEventListener("click", () => finish(true));
        dialog.addEventListener("cancel", event => {
            event.preventDefault();
            finish(false);
        });
        dialog.addEventListener("close", abort, {
            once: true
        });
        try {
            dialog.showModal();
            cancel.focus();
        } catch (error) {
            finish(false, error);
        }
    });
}

export function withBusyButton(button, task, {label: label = "Espera…"} = {}) {
    if (!(button instanceof HTMLButtonElement) || typeof task !== "function") {
        return Promise.reject(new TypeError("Se esperaba un botón y una función."));
    }
    if (busyButtons.has(button)) return busyButtons.get(button);
    if (button.disabled) return Promise.reject(new Error("El botón está deshabilitado."));
    const children = [ ...button.childNodes ];
    const previousBusy = button.getAttribute("aria-busy");
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    button.textContent = String(label);
    const pending = Promise.resolve().then(task).finally(() => {
        button.replaceChildren(...children);
        button.disabled = false;
        if (previousBusy === null) button.removeAttribute("aria-busy"); else button.setAttribute("aria-busy", previousBusy);
        busyButtons.delete(button);
    });
    busyButtons.set(button, pending);
    return pending;
}

export function bindConnectionIndicator(element) {
    if (!(element instanceof HTMLElement)) throw new TypeError("Falta el elemento indicador.");
    initializeUI();
    element.classList.add("swp-connection");
    element.setAttribute("role", "status");
    function render() {
        const online = navigator.onLine !== false;
        element.dataset.online = String(online);
        element.textContent = online ? "Red disponible" : "Sin conexión";
        element.title = online ? "El navegador detecta red. No confirma el acceso a Supabase ni la sincronización." : "El navegador no detecta red.";
    }
    const stop = () => {
        window.removeEventListener("online", render);
        window.removeEventListener("offline", render);
        connections.delete(stop);
    };
    window.addEventListener("online", render);
    window.addEventListener("offline", render);
    connections.add(stop);
    render();
    return stop;
}

export function disposeUI() {
    if (!started) return;
    activeDialog?.();
    for (const dismiss of [ ...notices ]) dismiss();
    for (const stop of [ ...connections ]) stop();
    media.removeEventListener("change", emitTheme);
    window.removeEventListener("storage", onStorage);
    themeListeners.clear();
    toastHost.remove();
    delete document.documentElement.dataset.theme;
    started = false;
}
