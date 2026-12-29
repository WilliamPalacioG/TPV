import * as auth from "./auth.js";

import * as db from "./db.js";

import { getLocalDeviceId } from "./devices.js";

import { confirmAction, formatDateTime } from "./ui.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ACTIVE = [ "open", "bill_requested" ];

const DEFINITIONS = {
    zones: {
        table: "tpv_zones",
        command: "zone.save",
        columns: "id,business_id,name,sort_order,active,version,updated_at",
        fields: [ "name", "sort_order", "active" ]
    },
    tables: {
        table: "tpv_tables",
        command: "table.save",
        columns: "id,business_id,zone_id,name,kind,seats,sort_order,active,version,updated_at",
        fields: [ "zone_id", "name", "kind", "seats", "sort_order", "active" ]
    },
    orders: {
        table: "tpv_orders",
        columns: "id,business_id,table_id,status,guests,version,updated_at"
    }
};

let databasePromise = null;

export class LayoutError extends Error {
    constructor(message, code = "LAYOUT_ERROR") {
        super(message);
        this.name = "LayoutError";
        this.code = code;
    }
}

function context(permission = "layout.read") {
    auth.requirePermission(permission);
    auth.requirePermission("layout.read");
    auth.requirePermission("business.read");
    const state = auth.getAuthState(), prefix = db.getConnectionInfo().host + ":" + state.business.id;
    return {
        businessId: state.business.id,
        actorId: state.user.id,
        prefix: prefix,
        key: prefix + ":" + state.user.id,
        permission: permission
    };
}

function check(ctx, permission = ctx.permission) {
    const now = context(permission);
    if (now.businessId !== ctx.businessId || now.actorId !== ctx.actorId) throw new LayoutError("La sesión o el negocio han cambiado.", "CONTEXT_CHANGED");
}

function uuid() {
    if (!globalThis.crypto?.randomUUID) throw new LayoutError("Utiliza HTTPS o localhost para guardar cambios.", "SECURE_CONTEXT");
    return crypto.randomUUID();
}

function freeze(value) {
    if (value && typeof value === "object" && !Object.isFrozen(value)) {
        Object.values(value).forEach(freeze);
        Object.freeze(value);
    }
    return value;
}

function versionOf(value) {
    if (typeof value === "number" && !Number.isSafeInteger(value) || !/^[1-9][0-9]{0,17}$/.test(String(value))) throw new LayoutError("Versión no válida. Actualiza los datos.", "INVALID_VERSION");
    return String(value);
}

function integer(value, min = -2147483648) {
    return Number.isInteger(value) && value >= min && value <= 2147483647;
}

function rowOf(kind, row, ctx) {
    if (!row || !UUID.test(row.id) || row.business_id !== ctx.businessId) throw new LayoutError("Los datos de distribución no son válidos.", "INVALID_RESPONSE");
    if (kind === "orders") {
        if (row.table_id !== null && !UUID.test(row.table_id) || ![ "open", "bill_requested", "closed", "cancelled" ].includes(row.status) || !integer(row.guests, 1)) throw new LayoutError("La ocupación recibida no es válida.", "INVALID_RESPONSE");
    } else {
        if (typeof row.name !== "string" || !row.name.trim() || typeof row.active !== "boolean" || !integer(row.sort_order)) throw new LayoutError("La zona o mesa recibida no es válida.", "INVALID_RESPONSE");
        if (kind === "tables" && (!UUID.test(row.zone_id) || ![ "table", "bar" ].includes(row.kind) || !integer(row.seats, 0))) throw new LayoutError("La mesa recibida no es válida.", "INVALID_RESPONSE");
    }
    return freeze({
        ...row,
        version: versionOf(row.version)
    });
}

function validate(kind, data, create = false) {
    const definition = DEFINITIONS[kind];
    if (!definition?.fields || !data || typeof data !== "object" || Array.isArray(data) || !Object.keys(data).length || Object.keys(data).some(key => !definition.fields.includes(key))) throw new LayoutError("Cambios de distribución no válidos.", "INVALID_DATA");
    if (create || "name" in data) if (typeof data.name !== "string" || !data.name.trim() || data.name.length > 80 || /[\u0000-\u001f]/.test(data.name)) throw new LayoutError("Escribe un nombre de 1 a 80 caracteres, sin saltos de línea.", "INVALID_DATA");
    if ("active" in data && typeof data.active !== "boolean") throw new LayoutError("Estado de registro no válido.", "INVALID_DATA");
    if ("sort_order" in data && !integer(data.sort_order)) throw new LayoutError("La posición debe ser un número entero válido.", "INVALID_DATA");
    if (kind === "tables") {
        if ((create || "zone_id" in data) && !UUID.test(data.zone_id)) throw new LayoutError("Selecciona una zona.", "INVALID_DATA");
        if ("kind" in data && ![ "table", "bar" ].includes(data.kind)) throw new LayoutError("Elige Mesa o Puesto de barra.", "INVALID_DATA");
        if ("seats" in data && !integer(data.seats, 0)) throw new LayoutError("Las plazas deben ser un número entero igual o mayor que cero.", "INVALID_DATA");
    }
}

async function readRows(kind, ctx, {signal: signal, ids: ids = null, activeOrders: activeOrders = false} = {}) {
    if (kind === "orders" && !auth.can("orders.read")) return null;
    const client = await db.getClient();
    check(ctx);
    const definition = DEFINITIONS[kind], rows = [];
    let last = null;
    do {
        let query = client.from(definition.table).select(definition.columns).eq("business_id", ctx.businessId).order("id").limit(500);
        if (last) query = query.gt("id", last);
        if (ids) query = query.in("id", ids);
        if (activeOrders) query = query.in("status", ACTIVE).not("table_id", "is", null);
        if (signal) query = query.abortSignal(signal);
        const {data: data, error: error} = await query;
        check(ctx);
        if (kind === "orders" && !auth.can("orders.read")) return null;
        if (error || !Array.isArray(data)) throw new LayoutError(kind === "orders" ? "No se pudo comprobar la ocupación. No se mostrarán mesas como libres hasta verificarla." : "No se pudo consultar la distribución del local.", "READ_FAILED");
        if (!data.length) break;
        const next = data[data.length - 1].id;
        if (!UUID.test(next) || last && next <= last) throw new LayoutError("La consulta paginada no avanzó correctamente.", "INVALID_RESPONSE");
        rows.push(...data.map(row => rowOf(kind, row, ctx)));
        last = next;
    } while (true);
    return rows;
}

async function safeOrders(ctx, options) {
    try {
        return {
            orders: await readRows("orders", ctx, options),
            ordersError: null
        };
    } catch (error) {
        check(ctx);
        return {
            orders: null,
            ordersError: error.message
        };
    }
}

export async function loadLayout({signal: signal} = {}) {
    const ctx = context();
    const [zones, tables, occupancy] = await Promise.all([ readRows("zones", ctx, {
        signal: signal
    }), readRows("tables", ctx, {
        signal: signal
    }), safeOrders(ctx, {
        signal: signal,
        activeOrders: true
    }) ]);
    check(ctx);
    return freeze({
        zones: zones,
        tables: tables,
        ...occupancy
    });
}

export function getTableState(table, snapshot) {
    const zone = snapshot.zones.find(row => row.id === table.zone_id), available = Boolean(table.active && zone?.active);
    const note = !table.active ? "Registro desactivado" : !zone?.active ? "Zona desactivada o no disponible" : "";
    if (snapshot.orders === null) return freeze({
        code: "unknown",
        label: "Sin estado verificado",
        available: available,
        order: null,
        note: note
    });
    const orders = snapshot.orders.filter(row => row.table_id === table.id && ACTIVE.includes(row.status));
    if (orders.length > 1) return freeze({
        code: "conflict",
        label: "Revisar comandas",
        available: false,
        order: null,
        note: "Se han encontrado varias comandas activas para este puesto."
    });
    if (orders.length) return freeze({
        code: orders[0].status === "bill_requested" ? "bill" : "occupied",
        label: orders[0].status === "bill_requested" ? "Cuenta pedida" : "Ocupada",
        available: available,
        order: orders[0],
        note: note
    });
    return freeze({
        code: available ? "free" : "inactive",
        label: available ? "Libre" : "Desactivada",
        available: available,
        order: null,
        note: note
    });
}

export function watchLayout(listener, {onError: onError = () => {}, onStatus: onStatus = () => {}} = {}) {
    const ctx = context(), events = new AbortController, maps = {
        zones: new Map,
        tables: new Map,
        orders: new Map
    }, dirty = new Map;
    let disposed = false, ready = false, known = false, ordersError = null, fullWanted = false, work = null, timer, poll, client, channel;
    function alive() {
        if (disposed) return false;
        try {
            check(ctx);
            return true;
        } catch {
            return false;
        }
    }
    function emit() {
        if (alive() && ready) listener(freeze({
            zones: [ ...maps.zones.values() ],
            tables: [ ...maps.tables.values() ],
            orders: known ? [ ...maps.orders.values() ] : null,
            ordersError: ordersError
        }));
    }
    async function cycle() {
        if (!alive()) return;
        if (work) return work;
        work = (async () => {
            while (alive() && (fullWanted || dirty.size)) {
                const full = fullWanted || !ready || !known, batch = [ ...dirty ];
                fullWanted = false;
                dirty.clear();
                try {
                    if (full) {
                        const data = await loadLayout({
                            signal: events.signal
                        });
                        if (!alive()) return;
                        for (const kind of [ "zones", "tables" ]) {
                            maps[kind].clear();
                            data[kind].forEach(row => maps[kind].set(row.id, row));
                        }
                        maps.orders.clear();
                        data.orders?.forEach(row => maps.orders.set(row.id, row));
                        known = data.orders !== null;
                        ordersError = data.ordersError;
                        ready = true;
                    } else {
                        for (const [kind, ids] of batch) {
                            if (!ids.size || ids.size > 100) {
                                fullWanted = true;
                                continue;
                            }
                            const rows = await readRows(kind, ctx, {
                                ids: [ ...ids ],
                                signal: events.signal
                            });
                            if (!alive()) return;
                            if (kind === "orders" && rows === null) {
                                known = false;
                                continue;
                            }
                            rows.forEach(row => {
                                const old = maps[kind].get(row.id);
                                if (!old || BigInt(row.version) >= BigInt(old.version)) maps[kind].set(row.id, row);
                            });
                        }
                    }
                    emit();
                } catch (error) {
                    if (alive()) {
                        known = false;
                        ordersError = error.message;
                        emit();
                        onError(error);
                    }
                    break;
                }
            }
        })().finally(() => {
            work = null;
        });
        return work;
    }
    function refresh() {
        fullWanted = true;
        return cycle();
    }
    function hint(kind, payload) {
        if (!alive()) return;
        if (!dirty.has(kind)) dirty.set(kind, new Set);
        if (UUID.test(payload.new?.id)) dirty.get(kind).add(payload.new.id);
        clearTimeout(timer);
        timer = setTimeout(() => void cycle(), 180);
    }
    void (async () => {
        client = await db.getClient();
        if (!alive()) return;
        channel = client.channel("layout:" + ctx.businessId + ":" + uuid());
        for (const [kind, definition] of Object.entries(DEFINITIONS)) {
            if (kind === "orders" && !auth.can("orders.read")) continue;
            for (const event of [ "INSERT", "UPDATE" ]) channel.on("postgres_changes", {
                event: event,
                schema: "public",
                table: definition.table,
                filter: "business_id=eq." + ctx.businessId
            }, payload => hint(kind, payload));
        }
        channel.subscribe(status => {
            if (alive()) {
                onStatus(status);
                if (status === "SUBSCRIBED") void refresh();
            }
        });
    })().catch(() => {
        if (alive()) onStatus("CHANNEL_ERROR");
    });
    document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") void refresh();
    }, {
        signal: events.signal
    });
    poll = setInterval(() => {
        if (document.visibilityState !== "hidden") void refresh();
    }, 6e4);
    void refresh();
    return Object.freeze({
        refresh: refresh,
        dispose() {
            if (disposed) return;
            disposed = true;
            events.abort();
            clearTimeout(timer);
            clearInterval(poll);
            if (client && channel) void client.removeChannel(channel).catch(() => {});
        }
    });
}

function openDatabase() {
    if (!databasePromise) databasePromise = new Promise((resolve, reject) => {
        let request, failed = false;
        const fail = () => {
            failed = true;
            reject(new LayoutError("Permite el almacenamiento del sitio para conservar el cambio antes de enviarlo.", "STORAGE"));
        };
        try {
            request = indexedDB.open("swp-tpv-layout-v1", 1);
        } catch {
            fail();
            return;
        }
        request.onupgradeneeded = () => request.result.createObjectStore("pending", {
            keyPath: "key"
        });
        request.onerror = request.onblocked = fail;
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

async function journal(ctx, edit = null) {
    const database = await openDatabase();
    return new Promise((resolve, reject) => {
        const tx = database.transaction("pending", edit ? "readwrite" : "readonly"), store = tx.objectStore("pending");
        let value, failure;
        tx.oncomplete = () => resolve(value);
        tx.onerror = () => {};
        tx.onabort = () => reject(failure || new LayoutError("No se pudo conservar el cambio local.", "STORAGE"));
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
        const channel = new BroadcastChannel("swp-layout:" + ctx.prefix);
        channel.postMessage("changed");
        channel.close();
    } catch {}
}

function kindFor(command) {
    return command === "zone.save" ? "zones" : command === "table.save" ? "tables" : null;
}

function pendingOf(value, ctx) {
    if (!value) return null;
    const kind = kindFor(value.command), p = value.payload;
    if (!kind || value.key !== ctx.key || value.actorId !== ctx.actorId || value.businessId !== ctx.businessId || !UUID.test(value.operationId) || !UUID.test(value.deviceId) || typeof value.uncertain !== "boolean" || !Number.isFinite(Date.parse(value.clientCreatedAt)) || !p || !UUID.test(p.id) || Object.keys(p).some(key => ![ "id", "expected_version", "data" ].includes(key))) throw new LayoutError("El cambio pendiente no es válido y no se enviará.", "INVALID_PENDING");
    if ("expected_version" in p) versionOf(p.expected_version);
    validate(kind, p.data, !("expected_version" in p));
    return value;
}

export async function getPendingLayoutOperation() {
    const ctx = context(), value = pendingOf(await journal(ctx), ctx);
    check(ctx);
    return value ? structuredClone(value) : null;
}

async function editPending(ctx, id, update) {
    await journal(ctx, old => old?.operationId === id ? update(old) : old);
    ping(ctx);
}

async function send(ctx, command) {
    check(ctx, "layout.manage");
    pendingOf(command, ctx);
    let received = false;
    try {
        const response = await db.executeOperation({
            ...command,
            expectedActorId: ctx.actorId
        });
        received = true;
        if (response.command !== command.command || response.data?.id !== command.payload.id) throw new LayoutError("El resultado no se pudo confirmar. Reintenta el mismo cambio.", "UNCONFIRMED");
        rowOf(kindFor(command.command), response.data.after, ctx);
        await editPending(ctx, command.operationId, () => null);
        check(ctx, "layout.manage");
        return freeze(response.data);
    } catch (error) {
        if ([ "CONFLICTO_VERSION", "23505", "23503", "23514", "P0001" ].includes(error.code)) await editPending(ctx, command.operationId, () => null); else if (error.outcomeUnknown || received || error.code === "STORAGE") await editPending(ctx, command.operationId, old => ({
            ...old,
            uncertain: true
        })); else await editPending(ctx, command.operationId, old => old.uncertain ? old : null);
        if (error.code === "23505") throw new LayoutError(command.command === "zone.save" ? "Ya existe una zona con ese nombre, aunque esté desactivada." : "Ya existe una mesa o puesto con ese nombre dentro de la zona.", "DUPLICATE");
        throw error;
    }
}

async function guardChange(kind, id, data, ctx) {
    if (kind === "tables" && data.zone_id) {
        const zones = await readRows("zones", ctx, {
            ids: [ data.zone_id ]
        });
        if (!zones.length || data.active !== false && !zones[0].active) throw new LayoutError("Selecciona una zona activa para este puesto.", "ZONE_UNAVAILABLE");
    }
    if (!id) return;
    let targetIds = [];
    if (kind === "zones" && data.active === false) {
        const rows = await readRows("tables", ctx);
        targetIds = rows.filter(row => row.zone_id === id).map(row => row.id);
    }
    if (kind === "tables") {
        const [current] = await readRows("tables", ctx, {
            ids: [ id ]
        });
        if (!current) throw new LayoutError("La mesa ya no está disponible. Actualiza la lista.", "NOT_FOUND");
        if (data.active === false || "zone_id" in data && data.zone_id !== current.zone_id || "kind" in data && data.kind !== current.kind) targetIds = [ id ];
    }
    if (!targetIds.length) return;
    const orders = await readRows("orders", ctx, {
        activeOrders: true
    });
    if (orders === null) throw new LayoutError("Necesitas consultar comandas para comprobar que la zona o mesa esté libre.", "OCCUPANCY_REQUIRED");
    if (orders.some(order => targetIds.includes(order.table_id))) throw new LayoutError(kind === "zones" ? "La zona contiene mesas con comandas abiertas. Cierra las comandas antes de desactivarla." : "La mesa tiene una comanda abierta. Ciérrala antes de desactivarla, moverla o cambiar su tipo.", "OCCUPIED");
}

async function save(kind, {id: id = null, version: version = null, data: data}) {
    const ctx = context("layout.manage"), clean = structuredClone(data);
    validate(kind, clean, !id);
    if ("name" in clean) clean.name = clean.name.trim();
    const payload = {
        id: id || uuid(),
        data: clean
    };
    if (!UUID.test(payload.id)) throw new LayoutError("Identificador no válido.", "INVALID_DATA");
    if (id) payload.expected_version = versionOf(version);
    await guardChange(kind, id, clean, ctx);
    check(ctx);
    const deviceId = await getLocalDeviceId();
    check(ctx);
    if (!deviceId) throw new LayoutError("Registra este navegador en Equipos antes de guardar.", "DEVICE_REQUIRED");
    const command = {
        key: ctx.key,
        actorId: ctx.actorId,
        businessId: ctx.businessId,
        deviceId: deviceId,
        operationId: uuid(),
        command: DEFINITIONS[kind].command,
        payload: payload,
        clientCreatedAt: (new Date).toISOString(),
        uncertain: false
    };
    await journal(ctx, old => {
        if (old) throw new LayoutError("Resuelve primero el cambio de distribución pendiente.", "PENDING_OPERATION");
        return command;
    });
    ping(ctx);
    return send(ctx, command);
}

export const saveZone = value => save("zones", value);

export const saveTable = value => save("tables", value);

export async function retryPendingLayoutOperation() {
    const ctx = context(), value = pendingOf(await journal(ctx), ctx);
    if (!value) throw new LayoutError("No hay cambios pendientes de distribución.", "NO_PENDING");
    return send(ctx, value);
}

function el(tag, className = "", value = null) {
    const e = document.createElement(tag);
    if (className) e.className = className;
    if (value !== null) e.textContent = String(value);
    return e;
}

function button(value, primary = false) {
    const e = el("button", "swp-button" + (primary ? "" : " swp-button-secondary"), value);
    e.type = "button";
    return e;
}

function normalized(value) {
    return String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLocaleLowerCase("es-ES");
}

function sorted(rows) {
    return [ ...rows ].sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name, "es", {
        numeric: true
    }));
}

export function mountTables(container) {
    const ctx = context(), events = new AbortController;
    let disposed = false, snapshot = null, pending = null, busy = false, tab = "tables", page = 0, editor = null, broadcast, stopAuth, pendingNumber = 0;
    const root = el("div", "tables-page"), header = el("header", "app-page-heading");
    header.append(el("p", "swp-eyebrow", "LA DISTRIBUCIÓN DE TU BAR"));
    const heading = el("h1", "", "Tu local, mesa a mesa.");
    heading.id = "view-title";
    heading.tabIndex = -1;
    header.append(heading, el("p", "app-lead", ""));
    const tools = el("div", "swp-actions tables-tools"), reload = button("Actualizar distribución"), sync = el("span", "app-small", "Preparando actualización automática…");
    reload.id = "tables-reload";
    tools.append(reload, sync);
    const feedback = el("p", "tables-message", "Consultando la distribución…");
    feedback.id = "tables-feedback";
    feedback.setAttribute("role", "status");
    const occupancyNote = el("p", "tables-message");
    occupancyNote.id = "tables-occupancy-note";
    occupancyNote.hidden = true;
    const pendingPanel = el("section", "swp-card tables-pending");
    pendingPanel.id = "tables-pending";
    pendingPanel.hidden = true;
    const retry = button("Reintentar el mismo cambio", true);
    retry.id = "tables-retry";
    pendingPanel.append(el("h2", "", "Cambio pendiente de confirmar"), el("p", "", "Reintenta con la misma cuenta para conocer el resultado antes de guardar otro cambio de distribución."), retry);
    const metrics = el("div", "tables-metrics"), tabs = el("nav", "tables-tabs");
    tabs.setAttribute("aria-label", "Secciones de distribución");
    for (const [key, label] of [ [ "tables", "Mesas y barra" ], [ "zones", "Zonas" ] ]) {
        const b = button(label);
        b.dataset.layoutTab = key;
        on(b, "click", () => {
            tab = key;
            page = 0;
            render();
        });
        tabs.append(b);
    }
    const filters = el("div", "tables-filters"), search = el("input", "swp-input"), zoneFilter = el("select", "swp-input"), stateFilter = el("select", "swp-input"), inactive = el("input");
    search.id = "tables-search";
    search.type = "search";
    search.maxLength = 80;
    search.placeholder = "Nombre de mesa o puesto";
    zoneFilter.id = "tables-zone-filter";
    stateFilter.id = "tables-state-filter";
    for (const [input, labelText] of [ [ search, "Buscar puesto" ], [ zoneFilter, "Zona" ], [ stateFilter, "Estado" ] ]) {
        const wrap = el("div"), label = el("label", "swp-field", labelText);
        label.htmlFor = input.id;
        wrap.append(label, input);
        filters.append(wrap);
    }
    for (const [value, label] of [ [ "", "Todos los estados" ], [ "free", "Libre" ], [ "occupied", "Ocupada" ], [ "bill", "Cuenta pedida" ], [ "inactive", "Desactivada" ], [ "unknown", "Sin estado verificado" ], [ "conflict", "Revisar comandas" ] ]) {
        const option = el("option", "", label);
        option.value = value;
        stateFilter.append(option);
    }
    const inactiveLabel = el("label", "tables-checkbox");
    inactive.type = "checkbox";
    inactive.id = "tables-show-inactive";
    inactiveLabel.append(inactive, document.createTextNode("Mostrar registros desactivados"));
    filters.append(inactiveLabel);
    const section = el("div", "tables-section-tools"), title = el("h2"), create = button("Nueva mesa o barra", true);
    create.id = "tables-create";
    section.append(title, create);
    const list = el("div", "tables-list");
    list.id = "tables-list";
    const pager = el("div", "swp-actions tables-pager"), previous = button("Anterior"), next = button("Siguiente"), pageText = el("span", "app-small");
    pageText.id = "tables-page-count";
    pageText.setAttribute("role", "status");
    pager.append(previous, pageText, next);
    root.append(header, tools, feedback, occupancyNote, pendingPanel, metrics, tabs, filters, section, list, pager);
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
    function message(value, error = false) {
        if (alive()) {
            feedback.textContent = value;
            feedback.dataset.error = String(error);
        }
    }
    function controls() {
        if (!alive()) return;
        root.querySelectorAll("[data-mutation]").forEach(b => {
            b.disabled = busy || Boolean(pending);
        });
        create.disabled = !snapshot || busy || Boolean(pending);
        create.hidden = !auth.can("layout.manage");
        reload.disabled = busy;
        retry.disabled = busy || !auth.can("layout.manage");
        pendingPanel.hidden = !pending;
        if (editor) {
            editor.fields.disabled = busy || Boolean(pending);
            editor.submit.disabled = busy || Boolean(pending);
            editor.cancel.disabled = busy;
            editor.submit.textContent = busy ? "Guardando…" : "Guardar";
        }
    }
    async function readPending() {
        const n = ++pendingNumber;
        try {
            const value = await getPendingLayoutOperation();
            if (alive() && n === pendingNumber) {
                pending = value;
                controls();
            }
        } catch (error) {
            message(error.message, true);
        }
    }
    function render() {
        if (!alive() || !snapshot) return;
        const states = snapshot.tables.map(row => ({
            row: row,
            state: getTableState(row, snapshot)
        })), known = snapshot.orders !== null;
        metrics.replaceChildren();
        for (const [label, value] of [ [ "Libres", known ? states.filter(x => x.state.code === "free").length : "—" ], [ "En servicio", known ? states.filter(x => [ "occupied", "bill" ].includes(x.state.code)).length : "—" ], [ "Cuenta pedida", known ? states.filter(x => x.state.code === "bill").length : "—" ] ]) {
            const box = el("div");
            box.append(el("strong", "", value), el("span", "", label));
            metrics.append(box);
        }
        occupancyNote.hidden = known;
        occupancyNote.textContent = snapshot.ordersError || "Tu perfil no puede consultar comandas. Se muestra la distribución, pero no se identifican mesas libres.";
        tabs.querySelectorAll("button").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.layoutTab === tab)));
        filters.hidden = tab !== "tables";
        const selected = zoneFilter.value;
        zoneFilter.replaceChildren();
        const all = el("option", "", "Todas las zonas");
        all.value = "";
        zoneFilter.append(all);
        for (const row of sorted(snapshot.zones)) {
            const option = el("option", "", row.name + (row.active ? "" : " · desactivada"));
            option.value = row.id;
            zoneFilter.append(option);
        }
        zoneFilter.value = snapshot.zones.some(z => z.id === selected) ? selected : "";
        title.textContent = tab === "tables" ? "Mesas y puestos de barra" : "Zonas del local";
        create.textContent = tab === "tables" ? "Nueva mesa o barra" : "Nueva zona";
        list.className = "tables-list" + (tab === "zones" ? " tables-zones" : "");
        list.replaceChildren();
        let rows = tab === "zones" ? sorted(snapshot.zones) : [ ...snapshot.tables ].sort((a, b) => {
            const za = snapshot.zones.find(z => z.id === a.zone_id), zb = snapshot.zones.find(z => z.id === b.zone_id);
            return (za?.sort_order || 0) - (zb?.sort_order || 0) || a.sort_order - b.sort_order || a.name.localeCompare(b.name, "es", {
                numeric: true
            });
        });
        if (tab === "tables") rows = rows.filter(row => {
            const state = getTableState(row, snapshot);
            return (inactive.checked || state.available || [ "occupied", "bill", "conflict" ].includes(state.code)) && (!zoneFilter.value || row.zone_id === zoneFilter.value) && (!stateFilter.value || state.code === stateFilter.value) && normalized(row.name).includes(normalized(search.value));
        });
        const total = rows.length;
        page = Math.max(0, Math.min(page, Math.ceil(total / 24) - 1));
        previous.disabled = page === 0;
        next.disabled = (page + 1) * 24 >= total;
        pager.hidden = total <= 24;
        pageText.textContent = total ? page * 24 + 1 + "–" + Math.min((page + 1) * 24, total) + " de " + total : "Sin resultados";
        for (const row of rows.slice(page * 24, (page + 1) * 24)) {
            const card = el("section", "swp-card tables-item");
            card.dataset.entityId = row.id;
            const head = el("div", "tables-item-heading");
            head.append(el("h3", "", row.name));
            if (tab === "tables") {
                const state = getTableState(row, snapshot), zone = snapshot.zones.find(z => z.id === row.zone_id);
                card.dataset.state = state.code;
                head.append(el("span", "tables-state", state.label));
                card.append(head, el("p", "tables-zone-name", zone?.name || "Zona no disponible"), el("p", "tables-kind", row.kind === "bar" ? "Puesto de barra" : "Mesa"), el("p", "app-small", row.seats ? row.seats + (row.seats === 1 ? " plaza" : " plazas") : "Sin plazas asignadas"));
                if (state.order) card.append(el("p", "tables-guests", "En comanda: " + state.order.guests + (state.order.guests === 1 ? " comensal" : " comensales")));
                if (state.note) card.append(el("p", "tables-alert", state.note));
            } else {
                head.append(el("span", "tables-state", row.active ? "Activa" : "Desactivada"));
                card.dataset.state = row.active ? "free" : "inactive";
                card.append(head, el("p", "app-small", snapshot.tables.filter(t => t.zone_id === row.id).length + " mesas o puestos registrados"), el("p", "app-small", "Orden de visualización: " + row.sort_order));
            }
            if (auth.can("layout.manage")) {
                const actions = el("div", "swp-actions tables-item-actions"), edit = button("Editar"), toggle = button(row.active ? "Desactivar" : "Reactivar");
                edit.dataset.mutation = "";
                edit.dataset.edit = row.id;
                toggle.dataset.mutation = "";
                toggle.dataset.toggle = row.id;
                on(edit, "click", () => openEditor(tab, row));
                on(toggle, "click", () => void perform(async () => {
                    const yes = await confirmAction({
                        title: row.active ? "¿Desactivar este registro?" : "¿Reactivar este registro?",
                        message: row.name + ". No se borra su historial. Se comprobarán las comandas antes de desactivar.",
                        confirmLabel: row.active ? "Desactivar" : "Reactivar",
                        danger: row.active,
                        signal: events.signal
                    });
                    return yes ? save(tab, {
                        id: row.id,
                        version: row.version,
                        data: {
                            active: !row.active
                        }
                    }) : null;
                }));
                actions.append(edit, toggle);
                card.append(actions);
            }
            list.append(card);
        }
        if (!rows.length) {
            const empty = el("div", "tables-empty");
            empty.append(el("h3", "", tab === "zones" ? "Todavía no hay zonas." : "No hay mesas en esta vista."), el("p", "app-small", auth.can("layout.manage") ? "Crea primero una zona, por ejemplo Salón o Terraza, y después sus mesas o puestos de barra. También puedes revisar los filtros." : "La distribución aparecerá cuando el administrador configure el local."));
            list.append(empty);
        }
        if (editor?.row) {
            const current = snapshot[editor.kind].find(r => r.id === editor.row.id);
            editor.stale.hidden = !current || current.version === editor.row.version;
        }
        controls();
    }
    function closeEditor() {
        if (!editor) return;
        const old = editor;
        editor = null;
        old.events.abort();
        if (old.dialog.open) old.dialog.close();
        old.dialog.remove();
        if (old.opener?.isConnected) old.opener.focus({
            preventScroll: true
        });
    }
    function openEditor(kind, row = null) {
        if (!alive() || !snapshot || !auth.can("layout.manage") || busy || pending) return;
        if (kind === "tables" && !snapshot.zones.some(z => z.active) && !row) {
            tab = "zones";
            render();
            message("Crea una zona activa antes de añadir mesas o puestos de barra.");
            return;
        }
        closeEditor();
        const dialog = el("dialog", "tables-dialog");
        dialog.id = "tables-dialog";
        if (!dialog.showModal) {
            message("Actualiza el navegador para editar la distribución.", true);
            return;
        }
        const heading = el("h2", "", (row ? "Editar " : "Crear ") + (kind === "zones" ? "zona" : "mesa o puesto de barra"));
        heading.id = "tables-editor-title";
        dialog.setAttribute("aria-labelledby", heading.id);
        const localMessage = el("p", "tables-message", "Los cambios se aplican al guardar.");
        localMessage.id = "tables-editor-message";
        localMessage.setAttribute("role", "status");
        const stale = el("p", "tables-message", "Otro equipo ha cambiado este registro. Cierra y vuelve a abrir el formulario para editar su versión actual.");
        stale.id = "tables-editor-stale";
        stale.hidden = true;
        const form = el("form");
        form.method = "post";
        const fields = el("fieldset"), grid = el("div", "tables-editor-grid"), inputs = {}, localEvents = new AbortController;
        function field(key, labelText, value = "", type = "text") {
            const wrap = el("div", "tables-field"), label = el("label", "swp-field", labelText), input = el("input", "swp-input");
            input.id = "tables-field-" + key;
            label.htmlFor = input.id;
            input.type = type;
            input.value = value;
            input.required = true;
            if (type === "text") input.maxLength = 80; else {
                input.min = key === "seats" ? "0" : "-2147483648";
                input.max = "2147483647";
                input.step = "1";
            }
            wrap.append(label, input);
            grid.append(wrap);
            inputs[key] = input;
        }
        function select(key, labelText, values, value) {
            const wrap = el("div", "tables-field"), label = el("label", "swp-field", labelText), input = el("select", "swp-input");
            input.id = "tables-field-" + key;
            label.htmlFor = input.id;
            input.required = true;
            const blank = el("option", "", "Selecciona una opción");
            blank.value = "";
            input.append(blank);
            for (const [id, name] of values) {
                const option = el("option", "", name);
                option.value = id;
                input.append(option);
            }
            input.value = value || "";
            wrap.append(label, input);
            grid.append(wrap);
            inputs[key] = input;
        }
        field("name", "Nombre", row?.name || "");
        if (kind === "tables") {
            select("zone_id", "Zona", sorted(snapshot.zones).filter(z => z.active || z.id === row?.zone_id).map(z => [ z.id, z.name + (z.active ? "" : " · desactivada") ]), row?.zone_id);
            select("kind", "Tipo de puesto", [ [ "table", "Mesa" ], [ "bar", "Puesto de barra" ] ], row?.kind || "table");
            field("seats", "Plazas", row?.seats ?? 2, "number");
            grid.append(el("p", "app-small", ""));
        }
        field("sort_order", "Orden de visualización", row?.sort_order || 0, "number");
        grid.append(el("p", "app-small", ""));
        const activeLabel = el("label", "tables-checkbox"), active = el("input");
        active.id = "tables-field-active";
        active.type = "checkbox";
        active.checked = row ? row.active : true;
        activeLabel.append(active, document.createTextNode("Registro activo"));
        grid.append(activeLabel);
        inputs.active = active;
        fields.append(grid);
        const actions = el("div", "swp-actions tables-editor-actions"), cancel = button("Cancelar"), submit = button("Guardar", true);
        cancel.id = "tables-editor-cancel";
        submit.id = "tables-editor-save";
        submit.type = "submit";
        actions.append(cancel, submit);
        form.append(fields, actions);
        dialog.append(heading, localMessage, stale, form);
        editor = {
            dialog: dialog,
            fields: fields,
            cancel: cancel,
            submit: submit,
            stale: stale,
            message: localMessage,
            row: row,
            kind: kind,
            events: localEvents,
            opener: document.activeElement
        };
        document.body.append(dialog);
        cancel.addEventListener("click", () => {
            if (!busy) closeEditor();
        }, {
            signal: localEvents.signal
        });
        dialog.addEventListener("cancel", event => {
            event.preventDefault();
            if (!busy) closeEditor();
        }, {
            signal: localEvents.signal
        });
        form.addEventListener("submit", event => {
            event.preventDefault();
            if (busy || pending || !form.reportValidity()) return;
            try {
                const data = {
                    name: inputs.name.value.trim(),
                    sort_order: Number(inputs.sort_order.value),
                    active: inputs.active.checked
                };
                if (kind === "tables") Object.assign(data, {
                    zone_id: inputs.zone_id.value,
                    kind: inputs.kind.value,
                    seats: Number(inputs.seats.value)
                });
                validate(kind, data, !row);
                void perform(() => save(kind, {
                    id: row?.id || null,
                    version: row?.version || null,
                    data: data
                }));
            } catch (error) {
                localMessage.textContent = error.message;
                localMessage.dataset.error = "true";
            }
        }, {
            signal: localEvents.signal
        });
        try {
            dialog.showModal();
            inputs.name.focus();
        } catch (error) {
            closeEditor();
            message(error.message, true);
        }
        controls();
    }
    async function perform(task) {
        if (!alive() || busy) return;
        busy = true;
        controls();
        try {
            const result = await task();
            if (!alive()) return;
            if (result) {
                pending = null;
                closeEditor();
                await watcher.refresh();
                if (alive()) message("Cambio de distribución confirmado por Supabase.");
            }
        } catch (error) {
            if (alive()) {
                message(error.message, true);
                await readPending();
                if (editor) {
                    editor.message.textContent = error.message + (pending ? " Cierra el formulario para reintentar el cambio pendiente." : "");
                    editor.message.dataset.error = "true";
                }
                if (error.code === "CONFLICTO_VERSION") await watcher.refresh();
            }
        } finally {
            busy = false;
            if (alive()) controls();
        }
    }
    const changed = () => {
        page = 0;
        render();
    };
    on(search, "input", changed);
    on(zoneFilter, "change", changed);
    on(stateFilter, "change", changed);
    on(inactive, "change", changed);
    on(previous, "click", () => {
        page--;
        render();
    });
    on(next, "click", () => {
        page++;
        render();
    });
    on(create, "click", () => openEditor(tab));
    on(reload, "click", () => void watcher.refresh());
    on(retry, "click", () => void perform(retryPendingLayoutOperation));
    const watcher = watchLayout(data => {
        if (!alive()) return;
        snapshot = data;
        render();
        if (feedback.textContent === "Consultando la distribución…") message("Distribución consultada: " + formatDateTime(new Date));
    }, {
        onError: error => message(error.message, true),
        onStatus: status => {
            if (alive()) sync.textContent = status === "SUBSCRIBED" ? "Cambios compartidos en tiempo real" : "Consulta periódica y actualización manual disponibles";
        }
    });
    function dispose() {
        if (disposed) return;
        disposed = true;
        events.abort();
        closeEditor();
        watcher.dispose();
        stopAuth?.();
        broadcast?.close();
        root.remove();
    }
    stopAuth = auth.subscribeAuth(() => {
        if (!alive()) dispose();
    });
    try {
        broadcast = new BroadcastChannel("swp-layout:" + ctx.prefix);
        on(broadcast, "message", () => void readPending());
    } catch {}
    controls();
    void readPending();
    return Object.freeze({
        dispose: dispose
    });
}
