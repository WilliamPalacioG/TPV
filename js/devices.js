import * as auth from "./auth.js";

import * as db from "./db.js";

import { confirmAction, formatDateTime } from "./ui.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const COLUMNS = "id,business_id,name,active,version,created_at,updated_at";

let databasePromise = null;

export class DeviceError extends Error {
    constructor(message, code = "DEVICE_ERROR") {
        super(message);
        this.name = "DeviceError";
        this.code = code;
    }
}

function context(permission = "devices.read") {
    auth.requirePermission(permission);
    const state = auth.getAuthState();
    const businessId = state.business.id, actorId = state.user.id;
    const prefix = db.getConnectionInfo().host + ":" + businessId;
    return {
        businessId: businessId,
        actorId: actorId,
        prefix: prefix,
        key: prefix + ":" + actorId
    };
}

function check(ctx, permission = "devices.read") {
    const now = context(permission);
    if (now.businessId !== ctx.businessId || now.actorId !== ctx.actorId) {
        throw new DeviceError("La sesión o el negocio han cambiado.", "CONTEXT_CHANGED");
    }
}

function uuid() {
    if (!globalThis.crypto?.randomUUID) throw new DeviceError("Abre el TPV con HTTPS o en localhost para registrar equipos.", "SECURE_CONTEXT");
    return crypto.randomUUID();
}

function nameOf(value) {
    if (typeof value !== "string" || !value.trim() || value.trim().length > 80 || /[\u0000-\u001f]/.test(value)) {
        throw new DeviceError("Escribe un nombre de equipo entre 1 y 80 caracteres, sin saltos de línea.", "INVALID_NAME");
    }
    return value.trim();
}

function versionOf(value) {
    const text = String(value);
    if (typeof value === "number" && !Number.isSafeInteger(value) || !/^[1-9][0-9]{0,17}$/.test(text)) {
        throw new DeviceError("La versión del equipo no es válida. Vuelve a cargar los datos.", "INVALID_VERSION");
    }
    return text;
}

function rowOf(row, ctx) {
    if (!row || !UUID.test(row.id) || row.business_id !== ctx.businessId || typeof row.active !== "boolean") {
        throw new DeviceError("El servidor devolvió un equipo no válido.", "INVALID_RESPONSE");
    }
    return Object.freeze({
        ...row,
        name: nameOf(row.name),
        version: versionOf(row.version)
    });
}

function openDatabase() {
    if (!databasePromise) databasePromise = new Promise((resolve, reject) => {
        if (typeof indexedDB === "undefined") {
            reject(new DeviceError("Este navegador no permite utilizar IndexedDB.", "STORAGE"));
            return;
        }
        let request;
        try {
            request = indexedDB.open("swp-tpv-devices-v1", 1);
        } catch {
            reject(new DeviceError("El navegador bloquea el registro local. Permite el almacenamiento de este sitio antes de registrar equipos.", "STORAGE"));
            return;
        }
        let failed = false;
        request.onupgradeneeded = () => {
            request.result.createObjectStore("identities", {
                keyPath: "key"
            });
            request.result.createObjectStore("pending", {
                keyPath: "key"
            });
        };
        request.onerror = request.onblocked = () => {
            failed = true;
            reject(new DeviceError("No se puede abrir el registro local de equipos. Comprueba el almacenamiento del navegador.", "STORAGE"));
        };
        request.onsuccess = () => {
            const database = request.result;
            if (failed) {
                database.close();
                return;
            }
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

async function transaction(storeName, mode, action) {
    const database = await openDatabase();
    return new Promise((resolve, reject) => {
        let result, failure;
        const tx = database.transaction(storeName, mode), store = tx.objectStore(storeName);
        tx.oncomplete = () => resolve(result);
        tx.onerror = () => {};
        tx.onabort = () => reject(failure || new DeviceError("No se pudo guardar o consultar el registro local de equipos.", "STORAGE"));
        try {
            action(store, value => {
                result = value;
            }, error => {
                failure = error;
                tx.abort();
            });
        } catch (error) {
            failure = error;
            tx.abort();
        }
    });
}

function getStored(store, key) {
    return transaction(store, "readonly", (s, result) => {
        s.get(key).onsuccess = e => result(e.target.result || null);
    });
}

function signalChange(ctx) {
    try {
        const channel = new BroadcastChannel("swp-devices:" + ctx.prefix);
        channel.postMessage("changed");
        channel.close();
    } catch {}
}

async function identity(ctx, create = false) {
    const row = await transaction("identities", create ? "readwrite" : "readonly", (store, result, fail) => {
        store.get(ctx.prefix).onsuccess = event => {
            const existing = event.target.result;
            if (existing && !UUID.test(existing.id)) {
                fail(new DeviceError("La identidad local está dañada. No se ha enviado el cambio.", "STORAGE"));
                return;
            }
            if (existing || !create) {
                result(existing || null);
                return;
            }
            try {
                const value = {
                    key: ctx.prefix,
                    id: uuid()
                };
                store.add(value);
                result(value);
            } catch (error) {
                fail(error);
            }
        };
    });
    return row?.id || null;
}

export async function getLocalDeviceId() {
    const ctx = context("business.read");
    const id = await identity(ctx);
    check(ctx, "business.read");
    return id;
}

export async function listDevices({signal: signal} = {}) {
    const ctx = context();
    const client = await db.getClient();
    check(ctx);
    let query = client.from("tpv_devices").select(COLUMNS).eq("business_id", ctx.businessId).order("created_at").limit(200);
    if (signal) query = query.abortSignal(signal);
    const {data: data, error: error} = await query;
    check(ctx);
    if (error || !Array.isArray(data)) throw new DeviceError("No se pudieron consultar los equipos. Revisa la conexión y los permisos.", "READ_FAILED");
    return Object.freeze(data.map(row => rowOf(row, ctx)));
}

function pendingOf(value, ctx) {
    if (!value) return null;
    if (value.key !== ctx.key || value.actorId !== ctx.actorId || value.businessId !== ctx.businessId || !UUID.test(value.operationId) || !UUID.test(value.deviceId) || !UUID.test(value.payload?.id) || value.command !== "device.save" || typeof value.uncertain !== "boolean" || !value.payload.data || Object.keys(value.payload).some(key => ![ "id", "expected_version", "data" ].includes(key)) || Object.keys(value.payload.data).some(key => ![ "name", "active" ].includes(key)) || typeof value.payload.data.active !== "boolean" || !Number.isFinite(Date.parse(value.clientCreatedAt))) {
        throw new DeviceError("Hay un cambio local pendiente con formato no válido. No se enviará automáticamente.", "INVALID_PENDING");
    }
    nameOf(value.payload.data.name);
    if ("expected_version" in value.payload) versionOf(value.payload.expected_version);
    return value;
}

export async function getPendingDeviceOperation() {
    const ctx = context();
    const value = pendingOf(await getStored("pending", ctx.key), ctx);
    check(ctx);
    return value ? structuredClone(value) : null;
}

async function changePending(ctx, operationId, update) {
    const result = await transaction("pending", "readwrite", (store, done, fail) => {
        store.get(ctx.key).onsuccess = event => {
            try {
                const old = event.target.result;
                if (!old || old.operationId !== operationId) {
                    done(false);
                    return;
                }
                const value = update(old);
                if (value) store.put(value); else store.delete(ctx.key);
                done(true);
            } catch (error) {
                fail(error);
            }
        };
    });
    signalChange(ctx);
    return result;
}

async function prepare(ctx, deviceId, payload) {
    const command = {
        key: ctx.key,
        actorId: ctx.actorId,
        businessId: ctx.businessId,
        deviceId: deviceId,
        operationId: uuid(),
        command: "device.save",
        payload: payload,
        clientCreatedAt: (new Date).toISOString(),
        uncertain: false
    };
    await transaction("pending", "readwrite", (store, result, fail) => {
        store.get(ctx.key).onsuccess = event => {
            if (event.target.result) {
                fail(new DeviceError("Resuelve primero el cambio pendiente de confirmar.", "PENDING_OPERATION"));
                return;
            }
            store.add(command);
            result(true);
        };
    });
    signalChange(ctx);
    return command;
}

async function send(ctx, command) {
    check(ctx, "devices.manage");
    const verified = pendingOf(command, ctx);
    let received = false;
    try {
        const response = await db.executeOperation({
            ...verified,
            expectedActorId: ctx.actorId
        });
        received = true;
        if (response.command !== "device.save" || response.data?.id !== verified.payload.id) {
            const error = new DeviceError("El resultado no se pudo confirmar. Reintenta el mismo cambio.", "UNCONFIRMED");
            error.outcomeUnknown = true;
            throw error;
        }
        const saved = rowOf(response.data.after, ctx);
        await changePending(ctx, command.operationId, () => null);
        check(ctx, "devices.manage");
        return saved;
    } catch (error) {
        if (error.code === "CONFLICTO_VERSION") {
            await changePending(ctx, command.operationId, () => null);
        } else if (error.outcomeUnknown || received || error.code === "STORAGE") {
            await changePending(ctx, command.operationId, old => ({
                ...old,
                uncertain: true
            }));
        } else await changePending(ctx, command.operationId, old => old.uncertain ? old : null);
        throw error;
    }
}

export async function registerThisDevice(name) {
    const ctx = context("devices.manage");
    check(ctx);
    const cleanName = nameOf(name);
    const id = await identity(ctx, true);
    check(ctx, "devices.manage");
    const client = await db.getClient();
    check(ctx, "devices.manage");
    const {data: data, error: error} = await client.from("tpv_devices").select(COLUMNS).eq("business_id", ctx.businessId).eq("id", id).maybeSingle();
    check(ctx, "devices.manage");
    if (error) throw new DeviceError("No se pudo comprobar el equipo antes de registrarlo.", "READ_FAILED");
    const payload = {
        id: id,
        data: {
            name: cleanName,
            active: true
        }
    };
    if (data) throw new DeviceError("Este navegador ya está registrado. Actualiza la lista antes de editar su nombre o reactivarlo.", "ALREADY_REGISTERED");
    const command = await prepare(ctx, id, payload);
    return send(ctx, command);
}

export async function saveDevice({id: id, version: version, name: name, active: active}) {
    const ctx = context("devices.manage");
    check(ctx);
    if (!UUID.test(id) || typeof active !== "boolean") throw new DeviceError("Equipo no válido.", "INVALID_DEVICE");
    const payload = {
        id: id,
        expected_version: versionOf(version),
        data: {
            name: nameOf(name),
            active: active
        }
    };
    const deviceId = await identity(ctx);
    check(ctx, "devices.manage");
    if (!deviceId) throw new DeviceError("Registra primero este navegador como equipo del TPV.", "REGISTRATION_REQUIRED");
    const command = await prepare(ctx, deviceId, payload);
    return send(ctx, command);
}

export async function retryPendingDeviceOperation() {
    const ctx = context("devices.manage");
    check(ctx);
    const command = pendingOf(await getStored("pending", ctx.key), ctx);
    if (!command) throw new DeviceError("No hay cambios pendientes de confirmar para esta cuenta.", "NO_PENDING");
    return send(ctx, command);
}

function el(tag, className = "", text = null) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== null) element.textContent = String(text);
    return element;
}

function button(text, secondary = true) {
    const element = el("button", "swp-button" + (secondary ? " swp-button-secondary" : ""), text);
    element.type = "button";
    return element;
}

function date(value) {
    try {
        return formatDateTime(value);
    } catch {
        return "Fecha no disponible";
    }
}

export function mountDevices(container) {
    const ctx = context();
    const events = new AbortController;
    let disposed = false, client, channel, broadcast, stopAuth;
    let loadNumber = 0, requestController, debounce, poll, rows = [], localId = null, pending = null;
    let dirty = false, busy = false, loaded = false, signature = "";
    const root = el("div", "devices-page");
    const header = el("header", "app-page-heading");
    header.append(el("p", "swp-eyebrow", "CONFIGURACIÓN DEL TPV"));
    const title = el("h1", "", "Equipos");
    title.id = "view-title";
    title.tabIndex = -1;
    header.append(title, el("p", "app-lead", ""));
    const feedback = el("p", "devices-message", "Consultando los equipos…");
    feedback.id = "devices-feedback";
    feedback.setAttribute("role", "status");
    const stale = el("p", "devices-message", "Hay cambios recientes en los equipos. Tu formulario conserva la versión anterior; pulsa Actualizar lista para recargar.");
    stale.hidden = true;
    const tools = el("div", "swp-actions devices-tools");
    const reload = button("Actualizar lista");
    reload.id = "devices-reload";
    const syncStatus = el("span", "app-small", "Preparando actualización automática…");
    syncStatus.id = "devices-sync-status";
    tools.append(reload, syncStatus);
    const pendingPanel = el("section", "swp-card devices-pending");
    pendingPanel.id = "devices-pending";
    pendingPanel.hidden = true;
    const pendingText = el("p");
    const retry = button("Reintentar el mismo cambio", false);
    retry.id = "devices-retry";
    pendingPanel.append(el("h2", "", "Cambio pendiente de confirmar"), pendingText, retry, el("p", "app-small", "Se conserva su identificador para consultar o repetir el mismo cambio sin duplicarlo. Reintenta con la misma cuenta."));
    const currentPanel = el("section", "swp-card devices-current");
    const currentTitle = el("h2", "", "Este navegador");
    const currentStatus = el("p", "", "Cargando…");
    currentStatus.id = "devices-current-status";
    const form = el("form");
    form.id = "device-local-form";
    form.method = "post";
    const label = el("label", "swp-field", "Nombre de este equipo");
    label.htmlFor = "device-local-name";
    const input = el("input", "swp-input");
    input.id = "device-local-name";
    input.type = "text";
    input.maxLength = 80;
    input.required = true;
    input.placeholder = "Ejemplo: Barra principal";
    input.autocomplete = "off";
    const submit = button("Registrar este navegador", false);
    submit.id = "device-local-save";
    submit.type = "submit";
    form.append(label, input, submit);
    currentPanel.append(currentTitle, currentStatus, form, el("p", "app-small", ""));
    const listHeading = el("h2", "app-section-title", "Equipos registrados");
    const list = el("div", "devices-list");
    list.id = "devices-list";
    root.append(header, tools, feedback, stale, pendingPanel, currentPanel, listHeading, list);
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
        if (!alive()) return;
        feedback.textContent = text;
        feedback.dataset.error = String(error);
    }
    function controls() {
        if (!alive()) return;
        const manage = auth.can("devices.manage");
        form.hidden = !manage;
        const writerReady = rows.some(row => row.id === localId && row.active);
        root.querySelectorAll("[data-mutation], #device-local-name, #device-local-save").forEach(item => {
            const needsWriter = item.dataset.targetDevice && item.dataset.targetDevice !== localId;
            item.disabled = !loaded || busy || Boolean(pending) || !manage || needsWriter && !writerReady;
        });
        retry.disabled = busy || !manage || !loaded;
        reload.disabled = busy;
        pendingPanel.hidden = !pending;
        pendingText.textContent = pending ? "Equipo: " + pending.payload.data.name + " · Operación: " + pending.operationId : "";
    }
    function renderRows() {
        const current = rows.find(row => row.id === localId);
        currentStatus.textContent = current ? current.name + " · " + (current.active ? "Activo" : "Desactivado") : "Este navegador todavía no está registrado.";
        if (!current?.active && auth.can("devices.manage")) currentStatus.textContent += " Regístralo o reactívalo para modificar otros equipos.";
        input.value = current?.name || "";
        submit.textContent = current ? current.active ? "Guardar nombre" : "Reactivar este navegador" : "Registrar este navegador";
        list.replaceChildren();
        for (const row of rows) {
            const card = el("section", "swp-card devices-item");
            card.dataset.deviceId = row.id;
            const heading = el("div", "devices-item-heading");
            heading.append(el("h3", "", row.name), el("span", "devices-state", row.active ? "Activo" : "Desactivado"));
            card.dataset.active = String(row.active);
            card.append(heading, el("p", "devices-id", row.id), el("p", "app-small", "Actualizado: " + date(row.updated_at)));
            if (row.id === localId) card.append(el("p", "devices-here", "Este navegador"));
            if (auth.can("devices.manage")) {
                if (row.id !== localId) {
                    const edit = el("form", "devices-edit");
                    edit.method = "post";
                    const fieldLabel = el("label", "swp-field", "Nombre del equipo");
                    fieldLabel.htmlFor = "device-name-" + row.id;
                    const field = el("input", "swp-input");
                    field.id = fieldLabel.htmlFor;
                    field.maxLength = 80;
                    field.required = true;
                    field.value = row.name;
                    field.autocomplete = "off";
                    field.dataset.mutation = "";
                    field.dataset.targetDevice = row.id;
                    const save = button("Guardar nombre");
                    save.type = "submit";
                    save.dataset.mutation = "";
                    save.dataset.targetDevice = row.id;
                    edit.append(fieldLabel, field, save);
                    on(edit, "submit", event => {
                        event.preventDefault();
                        if (edit.reportValidity()) void perform(() => saveDevice({
                            ...row,
                            name: field.value
                        }));
                    });
                    card.append(edit);
                }
                const toggle = button(row.active ? "Desactivar" : "Reactivar");
                toggle.dataset.mutation = "";
                toggle.dataset.toggle = row.id;
                toggle.dataset.targetDevice = row.id;
                on(toggle, "click", () => void perform(async () => {
                    const accepted = await confirmAction({
                        title: row.active ? "¿Desactivar este equipo?" : "¿Reactivar este equipo?",
                        message: row.name + ". " + (row.active ? "No podrá enviar nuevos cambios al TPV. Su historial se conserva y no se cierra la sesión." : "Podrá volver a enviar cambios con una cuenta autorizada."),
                        confirmLabel: row.active ? "Desactivar equipo" : "Reactivar equipo",
                        danger: row.active,
                        signal: events.signal
                    });
                    if (!accepted) return null;
                    return saveDevice({
                        ...row,
                        active: !row.active
                    });
                }));
                card.append(toggle);
            }
            list.append(card);
        }
        if (!rows.length) list.append(el("p", "app-small", "Todavía no hay equipos registrados en este negocio."));
        if (rows.length === 200) list.append(el("p", "app-small", "Se muestran los primeros 200 equipos registrados."));
        controls();
    }
    async function load(force = false) {
        if (!alive()) return;
        const number = ++loadNumber;
        requestController?.abort();
        requestController = new AbortController;
        try {
            const [nextRows, id, nextPending] = await Promise.all([ listDevices({
                signal: requestController.signal
            }), getLocalDeviceId(), getPendingDeviceOperation() ]);
            if (!alive() || number !== loadNumber) return;
            loaded = true;
            pending = nextPending;
            const nextSignature = JSON.stringify([ nextRows, id ]);
            if (dirty && !force && signature && signature !== nextSignature) {
                stale.hidden = false;
                controls();
                return;
            }
            localId = id;
            if (force || nextSignature !== signature) {
                rows = nextRows;
                signature = nextSignature;
                dirty = false;
                stale.hidden = true;
                renderRows();
            } else controls();
            if (feedback.dataset.error !== "true") message("Lista consultada: " + date(new Date));
            return true;
        } catch (error) {
            if (alive() && number === loadNumber) message(error.message, true);
        }
    }
    function schedule() {
        if (!alive()) return;
        clearTimeout(debounce);
        debounce = setTimeout(() => {
            if (!busy) void load();
        }, 180);
    }
    async function perform(task) {
        if (!alive() || busy || !auth.can("devices.manage")) return;
        busy = true;
        controls();
        try {
            const saved = await task();
            if (!alive()) return;
            if (saved) {
                dirty = false;
                pending = null;
                if (await load(true)) message("Cambio confirmado por Supabase.");
            }
        } catch (error) {
            if (alive()) {
                message(error.message + (error.outcomeUnknown ? " Comprueba el cambio pendiente y reintenta con su mismo identificador." : ""), true);
                try {
                    pending = await getPendingDeviceOperation();
                } catch {}
            }
        } finally {
            busy = false;
            if (alive()) controls();
        }
    }
    on(root, "input", () => {
        dirty = true;
    });
    on(form, "submit", event => {
        event.preventDefault();
        if (!form.reportValidity() || busy || pending) return;
        const current = rows.find(row => row.id === localId);
        void perform(() => current ? saveDevice({
            ...current,
            name: input.value,
            active: true
        }) : registerThisDevice(input.value));
    });
    on(retry, "click", () => void perform(retryPendingDeviceOperation));
    on(reload, "click", async () => {
        if (busy) return;
        if (dirty) {
            try {
                if (!await confirmAction({
                    title: "¿Recargar la lista?",
                    message: "Se descartarán los nombres que hayas escrito sin guardar.",
                    confirmLabel: "Recargar",
                    signal: events.signal
                })) return;
            } catch (error) {
                message(error.message, true);
                return;
            }
        }
        feedback.dataset.error = "";
        await load(true);
    });
    on(document, "visibilitychange", () => {
        if (document.visibilityState === "visible") schedule();
    });
    function dispose() {
        if (disposed) return;
        disposed = true;
        events.abort();
        requestController?.abort();
        clearTimeout(debounce);
        clearInterval(poll);
        stopAuth?.();
        broadcast?.close();
        if (channel && client) void client.removeChannel(channel).catch(() => {});
        root.remove();
    }
    stopAuth = auth.subscribeAuth(() => {
        if (!alive()) dispose();
    });
    try {
        broadcast = new BroadcastChannel("swp-devices:" + ctx.prefix);
        on(broadcast, "message", schedule);
    } catch {}
    poll = setInterval(() => {
        if (document.visibilityState !== "hidden" && !busy) schedule();
    }, 3e4);
    controls();
    void load();
    void (async () => {
        client = await db.getClient();
        if (!alive()) return;
        channel = client.channel("devices:" + ctx.businessId + ":" + uuid());
        for (const event of [ "INSERT", "UPDATE" ]) channel.on("postgres_changes", {
            event: event,
            schema: "public",
            table: "tpv_devices",
            filter: "business_id=eq." + ctx.businessId
        }, schedule);
        channel.subscribe(status => {
            if (!alive()) return;
            syncStatus.textContent = status === "SUBSCRIBED" ? "Cambios en tiempo real conectados" : "Refresco automático cada 30 s; también puedes actualizar la lista.";
            if (status === "SUBSCRIBED") schedule();
        });
    })().catch(() => {
        if (alive()) syncStatus.textContent = "Refresco automático cada 30 s; también puedes actualizar la lista.";
    });
    return Object.freeze({
        dispose: dispose
    });
}
