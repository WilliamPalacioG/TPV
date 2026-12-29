import * as auth from "./auth.js";

import * as db from "./db.js";

import { getLocalDeviceId } from "./devices.js";

import { confirmAction, formatDateTime } from "./ui.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const FIELDS = [ "display_name", "legal_name", "tax_id", "address", "timezone", "locale", "logo_path", "default_document_type", "prices_include_tax", "allow_negative_stock", "enabled_payment_methods", "ticket_footer" ];

const COLUMNS = [ "id", "country_code", "currency", "version", "updated_at", ...FIELDS ].join(",");

const BRAND_COLUMNS = "id,display_name,timezone,locale,logo_path,version";

const METHODS = [ "cash", "card", "bizum" ];

let databasePromise = null;

export class SettingsError extends Error {
    constructor(message, code = "SETTINGS_ERROR") {
        super(message);
        this.name = "SettingsError";
        this.code = code;
    }
}

function context(permission = "settings.manage") {
    auth.requirePermission(permission);
    const state = auth.getAuthState();
    const prefix = db.getConnectionInfo().host + ":" + state.business.id;
    return {
        businessId: state.business.id,
        actorId: state.user.id,
        prefix: prefix,
        key: prefix + ":" + state.user.id,
        permission: permission
    };
}

function check(ctx) {
    const now = context(ctx.permission);
    if (now.businessId !== ctx.businessId || now.actorId !== ctx.actorId) throw new SettingsError("La sesión o el negocio han cambiado.", "CONTEXT_CHANGED");
}

function versionOf(value) {
    if (typeof value === "number" && !Number.isSafeInteger(value) || !/^[1-9][0-9]{0,17}$/.test(String(value))) throw new SettingsError("Versión no válida. Recarga los ajustes.", "INVALID_VERSION");
    return String(value);
}

function freeze(value) {
    if (value && typeof value === "object" && !Object.isFrozen(value)) {
        Object.values(value).forEach(freeze);
        Object.freeze(value);
    }
    return value;
}

function rowOf(row, ctx) {
    if (!row || row.id !== ctx.businessId || typeof row.display_name !== "string" || !row.display_name.trim() || !row.address || Array.isArray(row.address) || typeof row.address !== "object" || !Array.isArray(row.enabled_payment_methods) || typeof row.prices_include_tax !== "boolean" || typeof row.allow_negative_stock !== "boolean") {
        throw new SettingsError("El servidor devolvió ajustes no válidos.", "INVALID_RESPONSE");
    }
    return freeze({
        ...structuredClone(row),
        version: versionOf(row.version)
    });
}

export function isSafeLogo(value) {
    return typeof value === "string" && value.length <= 12e4 && /^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(value);
}

function validateData(data) {
    if (!data || Array.isArray(data) || typeof data !== "object" || !Object.keys(data).length || Object.keys(data).some(key => !FIELDS.includes(key))) {
        throw new SettingsError("No hay ajustes válidos que guardar.", "INVALID_SETTINGS");
    }
    const limits = {
        display_name: 100,
        legal_name: 180,
        tax_id: 40,
        ticket_footer: 500
    };
    for (const [key, limit] of Object.entries(limits)) {
        if (!(key in data)) continue;
        const value = data[key];
        if (value === null && [ "legal_name", "tax_id" ].includes(key)) continue;
        if (typeof value !== "string" || value.length > limit || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value) || key === "display_name" && !value.trim()) {
            throw new SettingsError("Revisa el campo " + key + " y su longitud.", "INVALID_SETTINGS");
        }
    }
    if ("address" in data && (!data.address || Array.isArray(data.address) || typeof data.address !== "object")) throw new SettingsError("Dirección no válida.", "INVALID_SETTINGS");
    if ("timezone" in data) {
        if (typeof data.timezone !== "string" || data.timezone.length > 80) throw new SettingsError("Zona horaria no válida.", "INVALID_SETTINGS");
        try {
            new Intl.DateTimeFormat("es-ES", {
                timeZone: data.timezone
            });
        } catch {
            throw new SettingsError("Zona horaria no válida.", "INVALID_SETTINGS");
        }
    }
    if ("locale" in data && data.locale !== "es-ES") throw new SettingsError("Esta versión utiliza el formato es-ES.", "INVALID_SETTINGS");
    if ("logo_path" in data && data.logo_path !== null && !isSafeLogo(data.logo_path)) throw new SettingsError("Selecciona un logo PNG, JPG o WebP desde el formulario.", "INVALID_LOGO");
    if ("default_document_type" in data && ![ "simplified", "invoice" ].includes(data.default_document_type)) throw new SettingsError("Tipo de documento no válido.", "INVALID_SETTINGS");
    for (const key of [ "prices_include_tax", "allow_negative_stock" ]) if (key in data && typeof data[key] !== "boolean") throw new SettingsError("Opción no válida.", "INVALID_SETTINGS");
    if ("enabled_payment_methods" in data && (!Array.isArray(data.enabled_payment_methods) || !data.enabled_payment_methods.length || data.enabled_payment_methods.some(method => !METHODS.includes(method)) || new Set(data.enabled_payment_methods).size !== data.enabled_payment_methods.length)) {
        throw new SettingsError("Selecciona al menos un método de pago: efectivo, tarjeta o Bizum.", "INVALID_SETTINGS");
    }
    if ((new TextEncoder).encode(JSON.stringify(data)).length > 23e4) throw new SettingsError("Los ajustes ocupan demasiado. Reduce el tamaño del logo.", "SETTINGS_TOO_LARGE");
}

export async function prepareLogo(file) {
    if (!(file instanceof Blob) || ![ "image/png", "image/jpeg", "image/webp" ].includes(file.type) || !file.size || file.size > 2 * 1024 * 1024) {
        throw new SettingsError("Selecciona una imagen PNG, JPG o WebP de hasta 2 MB.", "INVALID_LOGO");
    }
    const url = URL.createObjectURL(file), image = new Image;
    try {
        image.src = url;
        await image.decode();
        if (!image.naturalWidth || !image.naturalHeight || image.naturalWidth > 8192 || image.naturalHeight > 8192) throw new Error("size");
        for (const max of [ 192, 128 ]) {
            const ratio = Math.min(1, max / image.naturalWidth, max / image.naturalHeight);
            const canvas = document.createElement("canvas");
            canvas.width = Math.max(1, Math.round(image.naturalWidth * ratio));
            canvas.height = Math.max(1, Math.round(image.naturalHeight * ratio));
            canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
            const data = canvas.toDataURL("image/png");
            if (isSafeLogo(data)) return data;
        }
        throw new Error("size");
    } catch {
        throw new SettingsError("No se pudo preparar ese logo. Prueba con una imagen más pequeña.", "INVALID_LOGO");
    } finally {
        URL.revokeObjectURL(url);
        image.src = "";
    }
}

export async function loadSettings({signal: signal} = {}) {
    const ctx = context();
    auth.requirePermission("business.read");
    const client = await db.getClient();
    check(ctx);
    let query = client.from("tpv_businesses").select(COLUMNS).eq("id", ctx.businessId).single();
    if (signal) query = query.abortSignal(signal);
    const {data: data, error: error} = await query;
    check(ctx);
    if (error) throw new SettingsError("No se pudo consultar la configuración. Revisa la conexión y los permisos.", "READ_FAILED");
    return rowOf(data, ctx);
}

async function deviceReady(ctx) {
    const id = await getLocalDeviceId();
    check(ctx);
    if (!id) return null;
    if (!auth.can("devices.read")) return id;
    const client = await db.getClient();
    check(ctx);
    const {data: data, error: error} = await client.from("tpv_devices").select("id,active").eq("business_id", ctx.businessId).eq("id", id).maybeSingle();
    check(ctx);
    if (error) throw new SettingsError("No se pudo comprobar el equipo registrado.", "READ_FAILED");
    return data?.active ? id : null;
}

function openDatabase() {
    if (!databasePromise) databasePromise = new Promise((resolve, reject) => {
        let request, failed = false;
        const fail = () => {
            failed = true;
            reject(new SettingsError("Permite el almacenamiento de este sitio para conservar los ajustes pendientes antes de enviarlos.", "STORAGE"));
        };
        try {
            request = indexedDB.open("swp-tpv-settings-v1", 1);
        } catch {
            fail();
            return;
        }
        request.onupgradeneeded = () => request.result.createObjectStore("pending", {
            keyPath: "key"
        });
        request.onerror = request.onblocked = fail;
        request.onsuccess = () => {
            if (failed) {
                request.result.close();
                return;
            }
            const database = request.result;
            database.onversionchange = () => {
                database.close();
                databasePromise = null;
            };
            resolve(database);
        };
    }).catch(error => {
        databasePromise = null;
        throw error;
    });
    return databasePromise;
}

async function journal(ctx, edit = null) {
    const database = await openDatabase();
    return new Promise((resolve, reject) => {
        const tx = database.transaction("pending", edit ? "readwrite" : "readonly"), store = tx.objectStore("pending");
        let value, failure;
        tx.oncomplete = () => resolve(value);
        tx.onerror = () => {};
        tx.onabort = () => reject(failure || new SettingsError("No se pudo utilizar el registro local de ajustes pendientes.", "STORAGE"));
        store.get(ctx.key).onsuccess = event => {
            try {
                value = event.target.result || null;
                if (edit) {
                    value = edit(value);
                    if (value) store.put(value); else store.delete(ctx.key);
                }
            } catch (error) {
                failure = error;
                tx.abort();
            }
        };
    });
}

function ping(ctx) {
    try {
        const channel = new BroadcastChannel("swp-settings:" + ctx.prefix);
        channel.postMessage("changed");
        channel.close();
    } catch {}
}

function pendingOf(value, ctx) {
    if (!value) return null;
    if (value.key !== ctx.key || value.actorId !== ctx.actorId || value.businessId !== ctx.businessId || value.command !== "settings.update" || !UUID.test(value.operationId) || !UUID.test(value.deviceId) || typeof value.uncertain !== "boolean" || !Number.isFinite(Date.parse(value.clientCreatedAt)) || !value.payload || Object.keys(value.payload).some(key => ![ "expected_version", "data" ].includes(key))) {
        throw new SettingsError("El ajuste pendiente no tiene un formato válido y no se enviará.", "INVALID_PENDING");
    }
    versionOf(value.payload.expected_version);
    validateData(value.payload.data);
    return value;
}

export async function getPendingSettingsOperation() {
    const ctx = context();
    const value = pendingOf(await journal(ctx), ctx);
    check(ctx);
    return value ? structuredClone(value) : null;
}

async function editPending(ctx, id, update) {
    await journal(ctx, old => old?.operationId === id ? update(old) : old);
    ping(ctx);
}

async function send(ctx, command) {
    check(ctx);
    pendingOf(command, ctx);
    let received = false;
    try {
        const response = await db.executeOperation({
            ...command,
            expectedActorId: ctx.actorId
        });
        received = true;
        if (response.command !== "settings.update" || response.data?.id !== ctx.businessId) throw new SettingsError("No se pudo confirmar el resultado. Reintenta el mismo cambio.", "UNCONFIRMED");
        const saved = rowOf(response.data.after, ctx);
        await editPending(ctx, command.operationId, () => null);
        check(ctx);
        return saved;
    } catch (error) {
        if (error.code === "CONFLICTO_VERSION") await editPending(ctx, command.operationId, () => null); else if (error.outcomeUnknown || received || error.code === "STORAGE") await editPending(ctx, command.operationId, old => ({
            ...old,
            uncertain: true
        })); else await editPending(ctx, command.operationId, old => old.uncertain ? old : null);
        throw error;
    }
}

export async function saveSettings({version: version, data: data}) {
    const ctx = context();
    auth.requirePermission("business.read");
    const payload = structuredClone({
        expected_version: versionOf(version),
        data: data
    });
    validateData(payload.data);
    const deviceId = await deviceReady(ctx);
    check(ctx);
    if (!deviceId) throw new SettingsError("Registra o reactiva este navegador en Equipos antes de guardar ajustes.", "DEVICE_REQUIRED");
    if (!globalThis.crypto?.randomUUID) throw new SettingsError("Utiliza HTTPS o localhost para guardar ajustes.", "SECURE_CONTEXT");
    const command = {
        key: ctx.key,
        actorId: ctx.actorId,
        businessId: ctx.businessId,
        deviceId: deviceId,
        operationId: crypto.randomUUID(),
        command: "settings.update",
        payload: payload,
        clientCreatedAt: (new Date).toISOString(),
        uncertain: false
    };
    await journal(ctx, old => {
        if (old) throw new SettingsError("Resuelve primero el ajuste pendiente de confirmar.", "PENDING_OPERATION");
        return command;
    });
    ping(ctx);
    return send(ctx, command);
}

export async function retryPendingSettingsOperation() {
    const ctx = context(), command = pendingOf(await journal(ctx), ctx);
    if (!command) throw new SettingsError("No hay ajustes pendientes de confirmar para esta cuenta.", "NO_PENDING");
    return send(ctx, command);
}

function watchTable(ctx, changed, status) {
    let client, channel, stopped = false;
    void (async () => {
        client = await db.getClient();
        if (stopped) return;
        check(ctx);
        channel = client.channel("settings:" + ctx.businessId + ":" + crypto.randomUUID());
        channel.on("postgres_changes", {
            event: "UPDATE",
            schema: "public",
            table: "tpv_businesses",
            filter: "id=eq." + ctx.businessId
        }, changed);
        channel.subscribe(value => {
            if (!stopped) {
                status(value);
                if (value === "SUBSCRIBED") changed();
            }
        });
    })().catch(() => {
        if (!stopped) status("CHANNEL_ERROR");
    });
    return () => {
        stopped = true;
        if (client && channel) void client.removeChannel(channel).catch(() => {});
    };
}

export function watchBranding(listener) {
    const ctx = context("business.read");
    let disposed = false, number = 0, timer, controller, cached = null;
    async function refresh() {
        if (disposed) return;
        const ticket = ++number;
        controller?.abort();
        controller = new AbortController;
        try {
            check(ctx);
            const client = await db.getClient();
            check(ctx);
            let {data: data, error: error} = await client.from("tpv_businesses").select(cached ? "id,display_name,timezone,locale,version" : BRAND_COLUMNS).eq("id", ctx.businessId).single().abortSignal(controller.signal);
            check(ctx);
            if (disposed || ticket !== number) return;
            if (error || !data || data.id !== ctx.businessId) throw new Error("branding");
            if (cached && String(data.version) !== String(cached.version)) {
                ({data: data, error: error} = await client.from("tpv_businesses").select(BRAND_COLUMNS).eq("id", ctx.businessId).single().abortSignal(controller.signal));
                check(ctx);
                if (disposed || ticket !== number) return;
                if (error || !data || data.id !== ctx.businessId) throw new Error("branding");
            } else if (cached) data = {
                ...cached,
                ...data
            };
            cached = freeze({
                ...data,
                logo_path: isSafeLogo(data.logo_path) ? data.logo_path : null
            });
            listener(cached);
        } catch {
            if (!disposed && ticket === number) listener(null);
        }
    }
    function schedule() {
        clearTimeout(timer);
        timer = setTimeout(() => void refresh(), 180);
    }
    const stop = watchTable(ctx, schedule, () => {});
    void refresh();
    return Object.freeze({
        refresh: refresh,
        dispose() {
            disposed = true;
            number += 1;
            clearTimeout(timer);
            controller?.abort();
            stop();
        }
    });
}

function el(tag, className = "", text = null) {
    const e = document.createElement(tag);
    if (className) e.className = className;
    if (text !== null) e.textContent = String(text);
    return e;
}

function button(text, primary = false) {
    const e = el("button", "swp-button" + (primary ? "" : " swp-button-secondary"), text);
    e.type = "button";
    return e;
}

function date(value) {
    try {
        return formatDateTime(value);
    } catch {
        return "Fecha no disponible";
    }
}

export function mountSettings(container, {onSaved: onSaved = () => {}} = {}) {
    const ctx = context(), events = new AbortController;
    let disposed = false, baseline = null, draftLogo = null, pending = null, readyDevice = null;
    let busy = false, dirty = false, loadNumber = 0, requestController, debounce, poll, broadcast, stopAuth;
    const controlsById = new Map, root = el("div", "settings-page");
    const header = el("header", "app-page-heading");
    header.append(el("p", "swp-eyebrow", "ADMINISTRACIÓN DEL NEGOCIO"));
    const title = el("h1", "", "Tu bar, a tu manera.");
    title.id = "view-title";
    title.tabIndex = -1;
    header.append(title, el("p", "app-lead", ""));
    const tools = el("div", "swp-actions settings-tools"), reload = button("Recargar ajustes");
    reload.id = "settings-reload";
    const sync = el("span", "app-small", "Preparando actualización automática…");
    tools.append(reload, sync);
    const feedback = el("p", "settings-message", "Consultando la configuración…");
    feedback.id = "settings-feedback";
    feedback.setAttribute("role", "status");
    const stale = el("p", "settings-message", "Otro equipo ha cambiado la configuración. Tu borrador conserva su versión; recarga antes de volver a guardar.");
    stale.id = "settings-stale";
    stale.hidden = true;
    const deviceNote = el("p", "settings-message");
    deviceNote.id = "settings-device-note";
    const deviceLink = el("a", "swp-text-link", "Ir a Equipos");
    deviceLink.href = "#equipos";
    const pendingPanel = el("section", "swp-card settings-pending");
    pendingPanel.id = "settings-pending";
    pendingPanel.hidden = true;
    const pendingText = el("p"), retry = button("Reintentar el mismo cambio", true);
    retry.id = "settings-retry";
    pendingPanel.append(el("h2", "", "Ajustes pendientes de confirmar"), pendingText, retry, el("p", "app-small", "Reintenta con la misma cuenta. Se conserva el identificador original para evitar duplicados."));
    const form = el("form", "settings-form");
    form.id = "settings-form";
    form.method = "post";
    const fieldset = el("fieldset");
    fieldset.disabled = true;
    const grid = el("div", "settings-grid");
    const sections = {};
    for (const [id, label, description] of [ [ "identity", "Identidad del bar", "El nombre y el logo aparecerán en la cabecera de los equipos." ], [ "business", "Datos del negocio", "Datos que podrán utilizar los futuros documentos." ], [ "payments", "Cobros y existencias", "Preferencias para los módulos de caja y catálogo." ], [ "documents", "Tickets y documentos", "Preferencias guardadas para el módulo de documentos." ] ]) {
        const section = el("section", "swp-card settings-card");
        section.append(el("h2", "", label), el("p", "app-small", ""));
        sections[id] = section;
        grid.append(section);
    }
    function field(section, key, labelText, max = 100, type = "text") {
        const wrapper = el("div", "settings-field"), label = el("label", "swp-field", labelText);
        const input = el(type === "textarea" ? "textarea" : "input", "swp-input");
        input.id = "settings-" + key;
        input.maxLength = max;
        if (type !== "textarea") input.type = type;
        if (key === "display_name") input.required = true;
        label.htmlFor = input.id;
        wrapper.append(label, input);
        section.append(wrapper);
        controlsById.set(key, input);
        return input;
    }
    field(sections.identity, "display_name", "Nombre del bar", 100);
    const logoBox = el("div", "settings-logo-box"), logoPreview = el("div", "settings-logo-preview");
    logoPreview.id = "settings-logo-preview";
    const logoInput = el("input", "swp-input");
    logoInput.type = "file";
    logoInput.id = "settings-logo-file";
    logoInput.accept = "image/png,image/jpeg,image/webp";
    const logoLabel = el("label", "swp-field", "Logo del bar");
    logoLabel.htmlFor = logoInput.id;
    const removeLogo = button("Quitar logo");
    removeLogo.id = "settings-remove-logo";
    logoBox.append(logoLabel, logoPreview, logoInput, removeLogo, el("p", "app-small", "PNG, JPG o WebP · máximo 2 MB"));
    sections.identity.append(logoBox);
    field(sections.business, "legal_name", "Nombre o razón social", 180);
    field(sections.business, "tax_id", "Identificación fiscal (NIF/CIF)", 40);
    for (const [key, label, max] of [ [ "line1", "Dirección", 180 ], [ "postal_code", "Código postal", 16 ], [ "city", "Localidad", 100 ], [ "province", "Provincia", 100 ] ]) field(sections.business, key, label, max);
    const constants = el("p", "settings-constants");
    constants.id = "settings-constants";
    sections.business.append(constants);
    const zoneLabel = el("label", "swp-field", "Zona horaria");
    zoneLabel.htmlFor = "settings-timezone";
    const zone = el("select", "swp-input");
    zone.id = zoneLabel.htmlFor;
    for (const [value, label] of [ [ "Europe/Madrid", "Península y Baleares" ], [ "Atlantic/Canary", "Canarias" ] ]) {
        const option = el("option", "", label);
        option.value = value;
        zone.append(option);
    }
    sections.business.append(zoneLabel, zone);
    controlsById.set("timezone", zone);
    function options(section, key, legendText, values, radio = false) {
        const group = el("fieldset", "settings-options");
        group.append(el("legend", "", legendText));
        for (const [value, labelText] of values) {
            const label = el("label"), input = el("input");
            input.type = radio ? "radio" : "checkbox";
            input.value = value;
            input.id = "settings-" + key + "-" + value;
            if (radio) input.name = "settings-" + key;
            input.dataset.option = key;
            label.append(input, document.createTextNode(labelText));
            group.append(label);
        }
        section.append(group);
    }
    options(sections.payments, "payments", "Métodos de pago habilitados", [ [ "cash", "Efectivo" ], [ "card", "Tarjeta" ], [ "bizum", "Bizum" ] ]);
    options(sections.payments, "prices", "Precios del catálogo", [ [ "included", "Incluyen IVA" ], [ "excluded", "No incluyen IVA" ] ], true);
    const stockLabel = el("label", "settings-checkbox"), stock = el("input");
    stock.type = "checkbox";
    stock.id = "settings-negative-stock";
    stockLabel.append(stock, document.createTextNode("Permitir vender con existencias negativas"));
    sections.payments.append(stockLabel);
    sections.payments.append(el("p", "app-small", "Cambiar el modo de IVA no convierte los precios existentes."));
    options(sections.documents, "document", "Documento por defecto", [ [ "simplified", "Ticket / factura simplificada" ], [ "invoice", "Factura completa (pruebas)" ] ], true);
    field(sections.documents, "ticket_footer", "Texto al pie del ticket", 500, "textarea");
    sections.documents.append(el("p", "settings-fiscal-note", "Documentos DEMO · Sin validez fiscal."));
    const actions = el("div", "settings-savebar"), save = button("Guardar configuración", true);
    save.type = "submit";
    save.id = "settings-save";
    const versionText = el("span", "app-small");
    versionText.id = "settings-version";
    actions.append(versionText, save);
    fieldset.append(grid, actions);
    form.append(fieldset);
    root.append(header, tools, feedback, stale, deviceNote, pendingPanel, form);
    container.replaceChildren(root);
    function on(target, event, handler) {
        target.addEventListener(event, handler, {
            signal: events.signal
        });
    }
    function alive() {
        if (disposed) return false;
        try {
            check(ctx);
            return true;
        } catch {
            return false;
        }
    }
    function message(text, error = false) {
        if (alive()) {
            feedback.textContent = text;
            feedback.dataset.error = String(error);
        }
    }
    function controls() {
        if (!alive()) return;
        fieldset.disabled = !baseline || busy || Boolean(pending);
        save.disabled = !readyDevice;
        retry.disabled = busy;
        reload.disabled = busy;
        pendingPanel.hidden = !pending;
        pendingText.textContent = pending ? "Operación: " + pending.operationId : "";
        deviceNote.replaceChildren(document.createTextNode(readyDevice ? "Equipo registrado y disponible para guardar." : "Registra o reactiva este navegador antes de guardar. "));
        if (!readyDevice) deviceNote.append(deviceLink);
    }
    function preview() {
        logoPreview.replaceChildren();
        if (isSafeLogo(draftLogo)) {
            const image = el("img");
            image.src = draftLogo;
            image.alt = "Vista previa del logo";
            logoPreview.append(image);
        } else logoPreview.append(el("span", "", draftLogo ? "Logo anterior conservado" : "Sin logo"));
    }
    function fill(row) {
        for (const key of [ "display_name", "legal_name", "tax_id", "ticket_footer", "timezone" ]) controlsById.get(key).value = row[key] || "";
        if (!zone.value) {
            const option = el("option", "", row.timezone);
            option.value = row.timezone;
            zone.append(option);
            zone.value = row.timezone;
        }
        for (const key of [ "line1", "postal_code", "city", "province" ]) controlsById.get(key).value = row.address[key] || "";
        root.querySelectorAll("[data-option=payments]").forEach(input => {
            input.checked = row.enabled_payment_methods.includes(input.value);
        });
        root.querySelectorAll("[data-option=prices]").forEach(input => {
            input.checked = input.value === (row.prices_include_tax ? "included" : "excluded");
        });
        root.querySelectorAll("[data-option=document]").forEach(input => {
            input.checked = input.value === row.default_document_type;
        });
        stock.checked = row.allow_negative_stock;
        draftLogo = row.logo_path;
        logoInput.value = "";
        preview();
        constants.textContent = "País: " + row.country_code + " · Moneda: " + row.currency + " · Formato: " + row.locale;
        versionText.textContent = "Versión " + row.version + " · " + date(row.updated_at);
    }
    function changes() {
        const address = {
            ...baseline.address
        };
        for (const key of [ "line1", "postal_code", "city", "province" ]) {
            const value = controlsById.get(key).value.trim();
            if (value) address[key] = value; else delete address[key];
        }
        const values = {
            address: address,
            display_name: controlsById.get("display_name").value.trim(),
            legal_name: controlsById.get("legal_name").value.trim() || null,
            tax_id: controlsById.get("tax_id").value.trim() || null,
            timezone: zone.value,
            logo_path: draftLogo,
            ticket_footer: controlsById.get("ticket_footer").value.trim(),
            prices_include_tax: root.querySelector("[data-option=prices]:checked")?.value === "included",
            default_document_type: root.querySelector("[data-option=document]:checked")?.value,
            allow_negative_stock: stock.checked,
            enabled_payment_methods: [ ...root.querySelectorAll("[data-option=payments]:checked") ].map(input => input.value)
        };
        return Object.fromEntries(Object.entries(values).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(baseline[key])));
    }
    async function load(force = false) {
        if (!alive()) return;
        const ticket = ++loadNumber;
        requestController?.abort();
        requestController = new AbortController;
        try {
            const [row, nextPending, device] = await Promise.all([ loadSettings({
                signal: requestController.signal
            }), getPendingSettingsOperation(), deviceReady(ctx) ]);
            if (!alive() || ticket !== loadNumber) return;
            pending = nextPending;
            readyDevice = device;
            if (baseline && dirty && !force) {
                if (row.version !== baseline.version) stale.hidden = false;
                controls();
                return true;
            }
            if (force || !baseline || row.version !== baseline.version) {
                baseline = row;
                dirty = false;
                stale.hidden = true;
                fill(row);
            }
            controls();
            if (feedback.dataset.error !== "true") message("Configuración consultada: " + date(new Date));
            return true;
        } catch (error) {
            if (alive() && ticket === loadNumber) message(error.message, true);
            return false;
        }
    }
    function schedule() {
        clearTimeout(debounce);
        debounce = setTimeout(() => {
            if (alive() && !busy) void load();
        }, 180);
    }
    async function perform(task) {
        if (!alive() || busy) return;
        busy = true;
        controls();
        try {
            const row = await task();
            if (!alive()) return;
            if (row) {
                pending = null;
                dirty = false;
                baseline = row;
                fill(row);
                await load(true);
                if (alive()) message("Configuración guardada y confirmada por Supabase.");
                await onSaved();
            }
        } catch (error) {
            if (alive()) {
                message(error.message, true);
                try {
                    pending = await getPendingSettingsOperation();
                } catch {}
            }
        } finally {
            busy = false;
            if (alive()) controls();
        }
    }
    on(form, "input", () => {
        dirty = true;
    });
    on(form, "change", () => {
        dirty = true;
    });
    on(form, "submit", event => {
        event.preventDefault();
        if (!baseline || busy || pending || !form.reportValidity()) return;
        try {
            const data = changes();
            if (!Object.keys(data).length) {
                message("No hay cambios que guardar.");
                return;
            }
            validateData(data);
            void perform(() => saveSettings({
                version: baseline.version,
                data: data
            }));
        } catch (error) {
            message(error.message, true);
        }
    });
    on(removeLogo, "click", () => {
        draftLogo = null;
        logoInput.value = "";
        dirty = true;
        preview();
    });
    on(logoInput, "change", async () => {
        const file = logoInput.files?.[0];
        if (!file || busy) return;
        busy = true;
        controls();
        try {
            const logo = await prepareLogo(file);
            if (alive()) {
                draftLogo = logo;
                dirty = true;
                preview();
                message("Logo preparado. Pulsa Guardar configuración para aplicarlo.");
            }
        } catch (error) {
            message(error.message, true);
        } finally {
            busy = false;
            if (alive()) {
                logoInput.value = "";
                controls();
            }
        }
    });
    on(retry, "click", () => void perform(retryPendingSettingsOperation));
    on(reload, "click", async () => {
        if (busy) return;
        try {
            if (dirty && !await confirmAction({
                title: "¿Recargar los ajustes?",
                message: "Se descartarán los cambios que todavía no has guardado.",
                confirmLabel: "Recargar",
                signal: events.signal
            })) return;
        } catch (error) {
            message(error.message, true);
            return;
        }
        feedback.dataset.error = "";
        await load(true);
    });
    on(document, "visibilitychange", () => {
        if (document.visibilityState === "visible") schedule();
    });
    const stopWatch = watchTable(ctx, schedule, status => {
        if (alive()) sync.textContent = status === "SUBSCRIBED" ? "Cambios compartidos en tiempo real" : "Refresco cada 30 s y recarga manual disponibles";
    });
    function dispose() {
        if (disposed) return;
        disposed = true;
        events.abort();
        requestController?.abort();
        clearTimeout(debounce);
        clearInterval(poll);
        stopWatch();
        stopAuth?.();
        broadcast?.close();
        root.remove();
    }
    stopAuth = auth.subscribeAuth(() => {
        if (!alive()) dispose();
    });
    try {
        broadcast = new BroadcastChannel("swp-settings:" + ctx.prefix);
        on(broadcast, "message", schedule);
    } catch {}
    poll = setInterval(() => {
        if (document.visibilityState !== "hidden" && !busy) schedule();
    }, 3e4);
    controls();
    void load();
    return Object.freeze({
        dispose: dispose
    });
}
