import * as auth from "./auth.js";

import * as db from "./db.js";

import { getLocalDeviceId } from "./devices.js";

import { confirmAction } from "./ui.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ACTIVE = [ "open", "bill_requested" ];

const PERMISSIONS = {
    "order.open": "orders.write",
    "order.update": "orders.write",
    "order.move": "orders.write",
    "order.bill": "orders.write",
    "order.send": "orders.write",
    "item.add": "orders.write",
    "item.update": "orders.write",
    "item.cancel": "orders.cancel",
    "order.cancel": "orders.cancel",
    "order.discount": "orders.discount",
    "preparation.set": "preparation.update"
};

const KEYS = {
    "order.open": [ "id", "table_id", "label", "guests", "notes" ],
    "order.update": [ "id", "expected_version", "label", "guests", "notes" ],
    "order.move": [ "id", "expected_version", "table_id" ],
    "order.bill": [ "id", "expected_version", "requested" ],
    "order.send": [ "id", "expected_version" ],
    "item.add": [ "order_id", "expected_version", "item_id", "product_id", "quantity", "notes" ],
    "item.update": [ "order_id", "expected_version", "item_id", "item_version", "quantity", "notes" ],
    "item.cancel": [ "order_id", "expected_version", "item_id", "item_version", "reason" ],
    "order.cancel": [ "id", "expected_version", "reason" ],
    "order.discount": [ "id", "expected_version", "kind", "value", "reason" ],
    "preparation.set": [ "item_id", "expected_version", "status" ]
};

const LABELS = {
    pending: "Pendiente",
    preparing: "En preparación",
    ready: "Lista",
    served: "Servida",
    cancelled: "Anulada",
    kitchen: "Cocina",
    bar: "Barra",
    none: "Sin preparación"
};

let databasePromise;

export class OrdersError extends Error {
    constructor(message, code = "ORDERS_ERROR") {
        super(message);
        this.name = "OrdersError";
        this.code = code;
    }
}

function fail(message, code = "INVALID_DATA") {
    throw new OrdersError(message, code);
}

function context(permission = "orders.read") {
    auth.requirePermission("orders.read");
    auth.requirePermission("business.read");
    auth.requirePermission(permission);
    const s = auth.getAuthState(), prefix = db.getConnectionInfo().host + ":" + s.business.id;
    return {
        businessId: s.business.id,
        actorId: s.user.id,
        prefix: prefix,
        key: prefix + ":" + s.user.id,
        permission: permission
    };
}

function check(ctx, permission = ctx.permission) {
    const now = context(permission);
    if (now.key !== ctx.key) fail("La sesión o el negocio han cambiado.", "CONTEXT_CHANGED");
}

function uuid() {
    if (!crypto.randomUUID) fail("Utiliza HTTPS o localhost.", "SECURE_CONTEXT");
    return crypto.randomUUID();
}

function version(value) {
    if (typeof value === "number" && !Number.isSafeInteger(value) || !/^[1-9][0-9]{0,17}$/.test(String(value))) fail("Actualiza los datos antes de guardar.", "INVALID_VERSION");
    return String(value);
}

function text(value, max, required = false) {
    if (typeof value !== "string" || value.length > max || value.includes("\0") || required && !value.trim()) fail("Revisa el texto introducido (máximo " + max + " caracteres).");
}

export function parseQuantity(input) {
    const s = String(input).trim().replace(",", ".");
    if (!/^(?:0|[1-9][0-9]{0,8})(\.[0-9]{1,3})?$/.test(s) || Number(s) <= 0) fail("La cantidad debe ser positiva, con un máximo de 3 decimales.");
    return s;
}

export function parseEuroCents(input) {
    const s = String(input).trim().replace(",", ".");
    if (!/^(?:0|[1-9][0-9]{0,9})(\.[0-9]{1,2})?$/.test(s)) fail("Escribe un importe positivo o cero, con hasta 2 decimales.");
    const [a, b = ""] = s.split(".");
    return Number(a) * 100 + Number(b.padEnd(2, "0"));
}

function validate(command, p) {
    if (!KEYS[command] || !p || typeof p !== "object" || Array.isArray(p) || Object.keys(p).some(k => !KEYS[command].includes(k))) fail("Operación de comanda no válida.");
    for (const k of [ "id", "order_id", "item_id", "product_id" ]) if (k in p && !UUID.test(p[k])) fail("Identificador no válido.");
    if ("table_id" in p && p.table_id !== null && !UUID.test(p.table_id)) fail("Selecciona una mesa o Sin mesa.");
    if (command !== "order.open") version(p.expected_version);
    if (command.startsWith("item.")) {
        if (!UUID.test(p.order_id) || !UUID.test(p.item_id)) fail("Falta la línea o comanda.");
        if (command !== "item.add") version(p.item_version);
    } else if (command === "preparation.set") {
        if (!UUID.test(p.item_id)) fail("Falta la línea.");
    } else if (!UUID.test(p.id)) fail("Falta la comanda.");
    if ("quantity" in p) parseQuantity(p.quantity);
    if ("guests" in p && (!Number.isInteger(p.guests) || p.guests < 1 || p.guests > 2147483647)) fail("Los comensales deben ser un número entero mayor que cero.");
    for (const [k, max] of [ [ "label", 120 ], [ "notes", 2e3 ], [ "reason", 500 ] ]) if (k in p) text(p[k], max, k === "reason" && [ "item.cancel", "order.cancel" ].includes(command));
    if (command === "item.add" && (!UUID.test(p.product_id) || !("quantity" in p))) fail("Selecciona producto y cantidad.");
    if (command === "order.bill" && typeof p.requested !== "boolean") fail("Estado de cuenta no válido.");
    if (command === "order.move" && !("table_id" in p)) fail("Selecciona el destino.");
    if (command === "order.discount") {
        if (![ "none", "percent", "fixed" ].includes(p.kind)) fail("Tipo de descuento no válido.");
        if (p.kind === "percent" && (!/^[0-9]{1,3}(\.[0-9]{1,4})?$/.test(String(p.value)) || Number(p.value) > 100)) fail("El porcentaje debe estar entre 0 y 100, hasta 4 decimales.");
        if (p.kind === "fixed" && (!Number.isSafeInteger(p.value) || p.value < 0 || p.value > 999999999999)) fail("Descuento fijo no válido.");
        if (Number(p.value) > 0) text(p.reason, 500, true);
    }
    if (command === "preparation.set" && ![ "preparing", "ready", "served" ].includes(p.status)) fail("Estado de preparación no válido.");
}

async function rows(table, ctx, {permission: permission = "orders.read", orderId: orderId = null, active: active = false, signal: signal} = {}) {
    if (!auth.can(permission)) return [];
    const client = await db.getClient(), result = [];
    let last = null;
    check(ctx);
    for (;;) {
        let q = client.from(table).select("*").eq("business_id", ctx.businessId).order("id").limit(500);
        if (last) q = q.gt("id", last);
        if (orderId) q = q.eq("order_id", orderId);
        if (active) q = q.in("status", ACTIVE);
        if (signal) q = q.abortSignal(signal);
        const {data: data, error: error} = await q;
        check(ctx);
        auth.requirePermission(permission);
        if (error || !Array.isArray(data)) fail("No se pudieron consultar " + table + ". Actualiza antes de continuar.", "READ_FAILED");
        if (!data.length) break;
        for (const row of data) {
            if (!UUID.test(row.id) || row.business_id !== ctx.businessId) fail("Respuesta de datos no válida.", "INVALID_RESPONSE");
            if ("version" in row) version(row.version);
        }
        const next = data.at(-1).id;
        if (last && next <= last) fail("La consulta paginada no avanza.", "INVALID_RESPONSE");
        result.push(...data);
        last = next;
    }
    return result;
}

export async function loadOrders({signal: signal} = {}) {
    const ctx = context();
    const [orders, tables, zones, products, categories, taxes] = await Promise.all([ rows("tpv_orders", ctx, {
        active: true,
        signal: signal
    }), rows("tpv_tables", ctx, {
        permission: "layout.read",
        signal: signal
    }), rows("tpv_zones", ctx, {
        permission: "layout.read",
        signal: signal
    }), rows("tpv_products", ctx, {
        permission: "catalog.read",
        signal: signal
    }), rows("tpv_categories", ctx, {
        permission: "catalog.read",
        signal: signal
    }), rows("tpv_tax_rates", ctx, {
        permission: "catalog.read",
        signal: signal
    }) ]);
    check(ctx);
    return {
        orders: orders,
        tables: tables,
        zones: zones,
        products: products,
        categories: categories,
        taxes: taxes
    };
}

export async function loadOrder(id, {signal: signal} = {}) {
    if (!UUID.test(id)) fail("Comanda no válida.");
    const ctx = context();
    for (let n = 0; n < 3; n++) {
        const items = await rows("tpv_order_items", ctx, {
            orderId: id,
            signal: signal
        }), quote = await db.getOrderQuote(ctx.businessId, id);
        check(ctx);
        if (!quote?.order || quote.order.id !== id || quote.order.business_id !== ctx.businessId || !Array.isArray(quote.items)) fail("El resumen de la comanda no es válido.", "INVALID_RESPONSE");
        version(quote.order.version);
        const live = items.filter(i => i.preparation_status !== "cancelled");
        if (live.length !== quote.items.length || live.some(i => !quote.items.some(q => q.id === i.id && version(q.version) === version(i.version)))) continue;
        for (const key of [ "net_cents", "tax_cents", "total_cents", "remaining_cents" ]) if (!Number.isSafeInteger(quote[key]) || quote[key] < 0) fail("El importe recibido no es válido.", "INVALID_RESPONSE");
        return {
            order: quote.order,
            items: items,
            quote: quote
        };
    }
    fail("La comanda está cambiando en otro equipo. Actualiza para consultar una versión coherente.", "BUSY_ORDER");
}

function openDatabase() {
    if (!databasePromise) databasePromise = new Promise((resolve, reject) => {
        let r, failed = false;
        const error = () => {
            failed = true;
            reject(new OrdersError("Permite el almacenamiento del sitio para conservar la operación antes de enviarla.", "STORAGE"));
        };
        try {
            r = indexedDB.open("swp-tpv-orders-v1", 1);
        } catch {
            error();
            return;
        }
        r.onupgradeneeded = () => r.result.createObjectStore("pending", {
            keyPath: "key"
        });
        r.onerror = r.onblocked = error;
        r.onsuccess = () => {
            const d = r.result;
            if (failed) {
                d.close();
                return;
            }
            d.onversionchange = () => {
                d.close();
                databasePromise = null;
            };
            resolve(d);
        };
    }).catch(e => {
        databasePromise = null;
        throw e;
    });
    return databasePromise;
}

async function journal(ctx, edit) {
    const d = await openDatabase();
    return new Promise((resolve, reject) => {
        const tx = d.transaction("pending", edit ? "readwrite" : "readonly"), store = tx.objectStore("pending");
        let value, failure;
        tx.oncomplete = () => resolve(value);
        tx.onerror = () => {};
        tx.onabort = () => reject(failure || new OrdersError("No se pudo conservar la operación.", "STORAGE"));
        store.get(ctx.key).onsuccess = e => {
            try {
                value = e.target.result || null;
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
        const c = new BroadcastChannel("swp-orders:" + ctx.prefix);
        c.postMessage("changed");
        c.close();
    } catch {}
}

function pendingOf(p, ctx) {
    if (!p) return null;
    if (p.key !== ctx.key || p.actorId !== ctx.actorId || p.businessId !== ctx.businessId || !UUID.test(p.deviceId) || !UUID.test(p.operationId) || !Number.isFinite(Date.parse(p.clientCreatedAt)) || typeof p.uncertain !== "boolean") fail("La operación pendiente no es válida.", "INVALID_PENDING");
    validate(p.command, p.payload);
    return p;
}

async function editPending(ctx, id, edit) {
    await journal(ctx, old => old?.operationId === id ? edit(old) : old);
    ping(ctx);
}

export async function getPendingOrderOperation() {
    const ctx = context(), p = pendingOf(await journal(ctx), ctx);
    check(ctx);
    return p ? structuredClone(p) : null;
}

async function send(ctx, p) {
    check(ctx, PERMISSIONS[p.command]);
    pendingOf(p, ctx);
    let received = false;
    try {
        const response = await db.executeOperation({
            ...p,
            expectedActorId: ctx.actorId
        });
        received = true;
        const expected = p.command === "preparation.set" ? p.payload.item_id : p.payload.order_id || p.payload.id;
        if (response.command !== p.command || response.data?.id !== expected) fail("Resultado sin confirmar. Reintenta la misma operación.", "UNCONFIRMED");
        await editPending(ctx, p.operationId, () => null);
        check(ctx, PERMISSIONS[p.command]);
        return response.data;
    } catch (error) {
        if ([ "CONFLICTO_VERSION", "23505", "23503", "23514", "P0001", "22003", "22P02" ].includes(error.code)) await editPending(ctx, p.operationId, () => null); else if (error.outcomeUnknown || received || error.code === "STORAGE" || error.code === "UNCONFIRMED") await editPending(ctx, p.operationId, old => ({
            ...old,
            uncertain: true
        })); else await editPending(ctx, p.operationId, old => old.uncertain ? old : null);
        if (error.code === "23505") throw new OrdersError("La mesa ya tiene una comanda activa. Actualiza y abre esa comanda.", "OCCUPIED");
        throw error;
    }
}

export async function executeOrderCommand(command, payload) {
    const ctx = context(PERMISSIONS[command] || "__invalid__"), clean = structuredClone(payload);
    validate(command, clean);
    const deviceId = await getLocalDeviceId();
    check(ctx);
    if (!deviceId) fail("Registra este navegador en Equipos antes de trabajar con comandas.", "DEVICE_REQUIRED");
    const p = {
        key: ctx.key,
        businessId: ctx.businessId,
        actorId: ctx.actorId,
        deviceId: deviceId,
        operationId: uuid(),
        command: command,
        payload: clean,
        clientCreatedAt: (new Date).toISOString(),
        uncertain: false
    };
    await journal(ctx, old => {
        if (old) fail("Resuelve primero la operación de comanda pendiente.", "PENDING_OPERATION");
        return p;
    });
    ping(ctx);
    return send(ctx, p);
}

export async function retryPendingOrderOperation() {
    const ctx = context(), p = pendingOf(await journal(ctx), ctx);
    if (!p) fail("No hay operaciones pendientes.", "NO_PENDING");
    return send(ctx, p);
}

export function watchOrders(refresh, {onStatus: onStatus = () => {}} = {}) {
    const ctx = context(), events = new AbortController;
    let disposed = false, client, channel, timer;
    const invoke = () => {
        if (!disposed) {
            try {
                check(ctx);
                refresh();
            } catch {}
        }
    };
    void (async () => {
        client = await db.getClient();
        if (disposed) return;
        check(ctx);
        channel = client.channel("orders:" + ctx.businessId + ":" + uuid());
        for (const [table, permission] of [ [ "tpv_orders", "orders.read" ], [ "tpv_order_items", "orders.read" ], [ "tpv_products", "catalog.read" ], [ "tpv_categories", "catalog.read" ], [ "tpv_tax_rates", "catalog.read" ], [ "tpv_tables", "layout.read" ], [ "tpv_zones", "layout.read" ] ]) {
            if (auth.can(permission)) for (const event of [ "INSERT", "UPDATE" ]) channel.on("postgres_changes", {
                event: event,
                schema: "public",
                table: table,
                filter: "business_id=eq." + ctx.businessId
            }, () => {
                clearTimeout(timer);
                timer = setTimeout(invoke, 200);
            });
        }
        channel.subscribe(status => {
            if (!disposed) {
                onStatus(status);
                if (status === "SUBSCRIBED") invoke();
            }
        });
    })().catch(() => {
        if (!disposed) onStatus("CHANNEL_ERROR");
    });
    const poll = setInterval(() => {
        if (document.visibilityState !== "hidden") invoke();
    }, 3e4);
    document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") invoke();
    }, {
        signal: events.signal
    });
    window.addEventListener("online", invoke, {
        signal: events.signal
    });
    return {
        dispose() {
            disposed = true;
            events.abort();
            clearTimeout(timer);
            clearInterval(poll);
            if (client && channel) void client.removeChannel(channel).catch(() => {});
        }
    };
}

function el(tag, cls = "", value = null) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (value !== null) e.textContent = String(value);
    return e;
}

function button(label, primary = false) {
    const e = el("button", "swp-button" + (primary ? "" : " swp-button-secondary"), label);
    e.type = "button";
    return e;
}

function money(cents) {
    return new Intl.NumberFormat("es-ES", {
        style: "currency",
        currency: "EUR"
    }).format(cents / 100);
}

function norm(s) {
    return String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

function sorted(a) {
    return [ ...a ].sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0) || a.name.localeCompare(b.name, "es", {
        numeric: true
    }));
}

export function printPreparation(detail, station = "kitchen", location = "Sin mesa") {
    const scope = context();
    if (detail?.order?.business_id !== scope.businessId) fail("La comanda no corresponde al negocio actual.");
    if (![ "kitchen", "bar" ].includes(station)) fail("Destino no válido.");
    const lines = detail.items.filter(i => i.station === station && i.sent_at && i.preparation_status !== "cancelled");
    if (!lines.length) fail("No hay líneas enviadas para este destino.");
    const win = window.open("", "_blank");
    if (!win) fail("Permite abrir la vista de impresión en este sitio.", "POPUP_BLOCKED");
    const d = win.document;
    d.title = "Preparación " + LABELS[station];
    d.documentElement.lang = "es";
    const link = d.createElement("link");
    link.rel = "stylesheet";
    link.href = new URL("../css/orders.css", import.meta.url).href;
    d.head.append(link);
    d.body.className = "orders-print";
    const ctx = auth.getAuthState();
    d.body.append(el("h1", "", ctx.business.display_name), el("h2", "", LABELS[station]), el("p", "", "COMANDA DE PREPARACIÓN · SIN VALOR FISCAL"), el("p", "", location + " · " + (detail.order.label || "Sin referencia")), el("p", "", "ID: " + detail.order.id), el("p", "", "Exportada: " + (new Date).toLocaleString("es-ES", {
        timeZone: "Europe/Madrid"
    })));
    if (detail.order.notes) d.body.append(el("p", "", "Nota general: " + detail.order.notes));
    for (const i of lines) {
        const row = el("section");
        row.append(el("h3", "", i.quantity + " × " + i.product_name), el("p", "", LABELS[i.preparation_status] || i.preparation_status));
        if (i.notes) row.append(el("p", "", "Nota: " + i.notes));
        d.body.append(row);
    }
    d.body.append(el("p", "", "Reimpresión del estado actual. No crea otro envío. Incluye todas las líneas enviadas no anuladas de este destino."));
    const action = button("Imprimir / Guardar como PDF");
    action.classList.add("orders-no-print");
    action.addEventListener("click", () => win.print());
    d.body.prepend(action);
    return win;
}

export function mountOrders(container) {
    const ctx = context(), events = new AbortController;
    let disposed = false, snapshot = null, detail = null, selected = null, pending = null, busy = false, loading = null, again = false, dialog = null, broadcast, stopAuth, stale = true, generation = 0;
    const root = el("div", "orders-page"), heading = el("header", "app-page-heading");
    heading.append(el("p", "swp-eyebrow", "EL SERVICIO EN MARCHA"));
    const title = el("h1", "", "Comandas");
    title.id = "view-title";
    title.tabIndex = -1;
    heading.append(title, el("p", "app-lead", ""));
    const tools = el("div", "swp-actions"), create = button("Nueva comanda", true), reload = button("Actualizar"), sync = el("span", "app-small");
    create.id = "orders-create";
    reload.id = "orders-reload";
    tools.append(create, reload, sync);
    const message = el("p", "orders-message", "Consultando comandas…");
    message.id = "orders-feedback";
    message.setAttribute("role", "status");
    const panel = el("section", "swp-card orders-pending"), retry = button("Reintentar la misma operación", true);
    panel.id = "orders-pending";
    retry.id = "orders-retry";
    panel.hidden = true;
    panel.append(el("h2", "", "Operación pendiente de confirmar"), el("p", "", "Reintenta con la misma cuenta. Se conservará el identificador original para evitar duplicados."), retry);
    const grid = el("div", "orders-grid"), aside = el("aside", "swp-card orders-list"), list = el("div", "orders-order-list"), work = el("section", "orders-work");
    list.id = "orders-list";
    work.id = "orders-detail";
    aside.append(el("h2", "", "Comandas activas"), list);
    grid.append(aside, work);
    root.append(heading, tools, message, panel, grid);
    container.replaceChildren(root);
    const on = (e, type, fn) => e.addEventListener(type, fn);
    function alive() {
        if (disposed) return false;
        try {
            check(ctx);
            return true;
        } catch {
            return false;
        }
    }
    function tell(value) {
        if (alive()) message.textContent = value;
    }
    function can(permission) {
        return auth.can(permission);
    }
    function location(o) {
        const t = snapshot?.tables.find(t => t.id === o.table_id), z = snapshot?.zones.find(z => z.id === t?.zone_id);
        return t ? (z ? z.name + " · " : "") + t.name : o.table_id ? "Mesa " + o.table_id.slice(0, 8) : "Sin mesa";
    }
    function label(o) {
        return (o.label ? o.label + " · " : "") + location(o);
    }
    function controls() {
        create.hidden = !can("orders.write");
        for (const b of root.querySelectorAll("[data-write]")) b.disabled = busy || stale || !!pending;
        create.disabled = busy || stale || !!pending;
        reload.disabled = busy;
        retry.disabled = busy || !pending || !can(PERMISSIONS[pending?.command] || "orders.read");
        panel.hidden = !pending;
    }
    async function refresh() {
        if (!alive()) return;
        if (busy) {
            again = true;
            return;
        }
        if (loading) {
            again = true;
            return loading;
        }
        loading = (async () => {
            do {
                again = false;
                try {
                    const epoch = generation, next = await loadOrders({
                        signal: events.signal
                    });
                    if (!alive()) return;
                    if (busy || generation !== epoch) {
                        again = !busy;
                        continue;
                    }
                    if (selected && !next.orders.some(o => o.id === selected)) selected = null;
                    const target = selected, nextDetail = target ? await loadOrder(target, {
                        signal: events.signal
                    }) : null, p = await getPendingOrderOperation();
                    if (!alive()) return;
                    if (busy || generation !== epoch) {
                        again = !busy;
                        continue;
                    }
                    if (target !== selected) {
                        again = true;
                        continue;
                    }
                    snapshot = next;
                    detail = nextDetail;
                    pending = p;
                    stale = false;
                    render();
                    if (dialog) {
                        dialog.stale.textContent = "Los datos pueden haber cambiado. Al guardar se comprobará la versión original.";
                    }
                    tell("Actualizado · " + snapshot.orders.length + " comandas activas.");
                } catch (error) {
                    if (alive()) {
                        stale = true;
                        detail = null;
                        work.replaceChildren(el("p", "swp-card", "No hay una comanda verificada. Pulsa Actualizar para recuperar el servicio."));
                        tell(error.message);
                        controls();
                    }
                }
            } while (again && alive());
        })().finally(() => {
            loading = null;
        });
        return loading;
    }
    async function run(command, payload) {
        if (busy || !alive()) return null;
        if (stale) fail("Actualiza antes de continuar.");
        busy = true;
        generation++;
        controls();
        try {
            const result = await executeOrderCommand(command, payload);
            if (!alive()) return null;
            if (command === "order.open") selected = result.id;
            return result;
        } finally {
            if (alive()) {
                busy = false;
                generation++;
                stale = true;
                try {
                    pending = await getPendingOrderOperation();
                } catch {
                    stale = true;
                }
                controls();
                await refresh();
            }
        }
    }
    function action(label, permission, fn, primary = false) {
        const b = button(label, primary);
        b.dataset.write = "";
        b.hidden = !can(permission);
        on(b, "click", () => {
            if (!b.disabled && alive()) Promise.resolve().then(fn).catch(e => tell(e.message));
        });
        return b;
    }
    function freeTables(order = null) {
        return sorted((snapshot?.tables || []).filter(t => t.active && snapshot.zones.some(z => z.id === t.zone_id && z.active) && !snapshot.orders.some(o => o.table_id === t.id && o.id !== order?.id)));
    }
    function tableOptions(order = null) {
        return [ [ "", "Sin mesa / para llevar" ], ...freeTables(order).map(t => [ t.id, location({
            table_id: t.id
        }) ]) ];
    }
    function openForm(name, fields, submit) {
        if (dialog || busy || stale || pending || !alive()) return;
        const d = el("dialog", "swp-dialog orders-dialog"), form = el("form"), h = el("h2", "", name), note = el("p", "app-small"), error = el("p", "orders-message"), fieldset = el("fieldset", "orders-fields"), actions = el("div", "swp-actions"), cancel = button("Cancelar"), save = button("Guardar", true), inputs = {};
        d.id = "orders-dialog";
        h.id = "orders-dialog-title";
        d.setAttribute("aria-labelledby", h.id);
        error.id = "orders-editor-message";
        error.setAttribute("role", "alert");
        save.type = "submit";
        save.id = "orders-editor-save";
        cancel.id = "orders-editor-cancel";
        for (const f of fields) {
            const wrap = el("label", "orders-field"), caption = el("span", "", f.label), input = el(f.options ? "select" : f.multiline ? "textarea" : "input");
            input.id = "orders-field-" + f.key;
            input.name = f.key;
            if (f.options) {
                for (const [v, t] of f.options) {
                    const option = el("option", "", t);
                    option.value = v;
                    input.append(option);
                }
            } else if (!f.multiline) input.type = f.type || "text";
            if (f.type === "number") {
                input.min = f.min ?? "0";
                input.max = f.max ?? "2147483647";
                input.step = f.step ?? "1";
            }
            if (f.required) input.required = true;
            if (f.maxLength) input.maxLength = f.maxLength;
            input.value = f.value ?? "";
            inputs[f.key] = input;
            wrap.append(caption, input);
            if (f.hint) wrap.append(el("small", "", f.hint));
            fieldset.append(wrap);
        }
        actions.append(cancel, save);
        form.append(h, note, error, fieldset, actions);
        d.append(form);
        document.body.append(d);
        dialog = {
            element: d,
            stale: note
        };
        let saving = false;
        function close() {
            if (saving) return;
            d.close();
            d.remove();
            dialog = null;
        }
        cancel.addEventListener("click", close);
        d.addEventListener("cancel", e => {
            e.preventDefault();
            close();
        });
        form.addEventListener("submit", async e => {
            e.preventDefault();
            if (saving || !form.reportValidity() || !alive()) return;
            saving = true;
            fieldset.disabled = true;
            save.disabled = true;
            cancel.disabled = true;
            error.textContent = "Guardando…";
            try {
                await submit(Object.fromEntries(Object.entries(inputs).map(([k, i]) => [ k, i.value ])));
                if (alive()) {
                    saving = false;
                    close();
                }
            } catch (err) {
                if (alive()) {
                    error.textContent = err.message;
                    try {
                        pending = await getPendingOrderOperation();
                    } catch {
                        stale = true;
                    }
                    if (pending) error.textContent += " Operación pendiente de confirmar: cancela este formulario y pulsa Reintentar la misma operación.";
                    controls();
                }
            } finally {
                saving = false;
                fieldset.disabled = false;
                save.disabled = !!pending || stale;
                cancel.disabled = false;
            }
        });
        d.showModal();
        return d;
    }
    function render() {
        if (!snapshot) return;
        list.replaceChildren();
        for (const o of [ ...snapshot.orders ].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))) {
            const b = button(label(o));
            b.dataset.orderId = o.id;
            b.setAttribute("aria-pressed", String(o.id === selected));
            b.append(el("small", "", o.status === "bill_requested" ? "Cuenta pedida" : o.guests + " comensales · Abierta"));
            on(b, "click", () => {
                if (busy) return;
                selected = o.id;
                detail = null;
                stale = true;
                work.replaceChildren(el("p", "", "Consultando comanda…"));
                controls();
                void refresh();
            });
            list.append(b);
        }
        if (!snapshot.orders.length) list.append(el("p", "", "No hay comandas abiertas."));
        work.replaceChildren();
        if (!detail) {
            work.append(el("p", "swp-card", "Selecciona una comanda o pulsa Nueva comanda."));
            controls();
            return;
        }
        const o = detail.order;
        if (!ACTIVE.includes(o.status)) {
            work.append(el("p", "swp-card", "Esta comanda ya está cerrada o anulada. Actualiza la lista."));
            controls();
            return;
        }
        const card = el("section", "swp-card"), h = el("h2", "", label(o));
        card.append(h, el("p", "", o.guests + " comensales · " + (o.status === "bill_requested" ? "Cuenta pedida" : "Abierta")), el("p", "app-small", "Referencia: " + o.id));
        if (o.notes) card.append(el("p", "orders-notes", "Nota general: " + o.notes));
        const a = el("div", "swp-actions");
        a.append(action("Datos y notas", "orders.write", () => openForm("Datos de la comanda", [ {
            key: "label",
            label: "Referencia",
            value: o.label || "",
            maxLength: 120
        }, {
            key: "guests",
            label: "Comensales",
            type: "number",
            min: 1,
            value: o.guests,
            required: true
        }, {
            key: "notes",
            label: "Notas generales",
            value: o.notes,
            multiline: true,
            maxLength: 2e3
        } ], v => run("order.update", {
            id: o.id,
            expected_version: version(o.version),
            label: v.label,
            guests: Number(v.guests),
            notes: v.notes
        }))), action(o.status === "bill_requested" ? "Reabrir servicio" : "Pedir cuenta", "orders.write", () => run("order.bill", {
            id: o.id,
            expected_version: version(o.version),
            requested: o.status !== "bill_requested"
        })), action("Cambiar de mesa", "orders.write", () => openForm("Cambiar de mesa", [ {
            key: "table_id",
            label: "Destino libre",
            options: tableOptions(o),
            value: o.table_id || ""
        } ], v => run("order.move", {
            id: o.id,
            expected_version: version(o.version),
            table_id: v.table_id || null
        }))), action("Descuento", "orders.discount", () => openForm("Descuento de la comanda", [ {
            key: "kind",
            label: "Tipo",
            options: [ [ "none", "Sin descuento" ], [ "percent", "Porcentaje" ], [ "fixed", "Importe en euros" ] ],
            value: o.discount_kind
        }, {
            key: "value",
            label: "Valor",
            value: o.discount_kind === "fixed" ? String(Number(o.discount_value) / 100) : String(o.discount_value),
            hint: ""
        }, {
            key: "reason",
            label: "Motivo",
            value: o.discount_reason || "",
            maxLength: 500
        } ], v => run("order.discount", {
            id: o.id,
            expected_version: version(o.version),
            kind: v.kind,
            value: v.kind === "fixed" ? parseEuroCents(v.value) : v.kind === "percent" ? v.value.replace(",", ".") : 0,
            reason: v.reason
        }))), action("Anular comanda", "orders.cancel", () => openForm("Anular toda la comanda", [ {
            key: "reason",
            label: "Motivo de anulación",
            required: true,
            maxLength: 500
        } ], async v => {
            if (await confirmAction({
                title: "Anular comanda",
                message: "Se anularán sus líneas y la mesa quedará libre. El registro se conserva.",
                confirmLabel: "Anular comanda"
            })) await run("order.cancel", {
                id: o.id,
                expected_version: version(o.version),
                reason: v.reason
            });
        })));
        card.append(a);
        work.append(card);
        const lines = el("section", "swp-card");
        lines.append(el("h2", "", "Productos de la comanda"));
        lines.id = "orders-lines";
        for (const i of detail.items) {
            const row = el("article", "orders-line" + (i.preparation_status === "cancelled" ? " orders-cancelled" : ""));
            row.dataset.itemId = i.id;
            row.append(el("h3", "", i.quantity + " × " + i.product_name), el("p", "", money(i.unit_price_cents) + " / unidad · IVA " + i.tax_rate + " % · " + (i.prices_include_tax ? "incluido" : "añadido")), el("p", "", LABELS[i.station] + " · " + (!i.sent_at && i.preparation_status !== "cancelled" ? "Sin enviar" : LABELS[i.preparation_status])));
            if (i.notes) row.append(el("p", "orders-notes", "Nota: " + i.notes));
            if (i.preparation_status !== "cancelled") {
                const actions = el("div", "swp-actions");
                actions.append(action("Editar línea", "orders.write", () => {
                    const fields = [ {
                        key: "notes",
                        label: "Notas del producto",
                        value: i.notes,
                        multiline: true,
                        maxLength: 2e3
                    } ];
                    if (!i.sent_at) fields.unshift({
                        key: "quantity",
                        label: "Cantidad",
                        value: i.quantity,
                        required: true,
                        hint: ""
                    });
                    openForm("Editar " + i.product_name, fields, v => run("item.update", {
                        order_id: o.id,
                        expected_version: version(o.version),
                        item_id: i.id,
                        item_version: version(i.version),
                        notes: v.notes,
                        ...!i.sent_at ? {
                            quantity: parseQuantity(v.quantity)
                        } : {}
                    }));
                }), action("Anular línea", "orders.cancel", () => openForm("Anular " + i.product_name, [ {
                    key: "reason",
                    label: "Motivo",
                    required: true,
                    maxLength: 500
                } ], v => run("item.cancel", {
                    order_id: o.id,
                    expected_version: version(o.version),
                    item_id: i.id,
                    item_version: version(i.version),
                    reason: v.reason
                }))));
                if (i.sent_at && i.preparation_status !== "served" && can("preparation.update")) for (const status of {
                    pending: [ "preparing", "ready", "served" ],
                    preparing: [ "ready", "served" ],
                    ready: [ "served" ]
                }[i.preparation_status] || []) actions.append(action("Marcar " + LABELS[status].toLowerCase(), "preparation.update", () => run("preparation.set", {
                    item_id: i.id,
                    expected_version: version(i.version),
                    status: status
                })));
                row.append(actions);
            }
            lines.append(row);
        }
        if (!detail.items.length) lines.append(el("p", "", "Añade el primer producto desde el catálogo inferior."));
        const send = action("Enviar pendientes a cocina / barra", "orders.write", () => run("order.send", {
            id: o.id,
            expected_version: version(o.version)
        }), true);
        send.id = "orders-send";
        lines.append(send);
        const printTools = el("div", "swp-actions");
        for (const station of [ "kitchen", "bar" ]) {
            const b = button("PDF de " + LABELS[station].toLowerCase());
            b.disabled = stale;
            on(b, "click", () => {
                try {
                    if (stale || !detail) fail("Actualiza la comanda antes de exportar.");
                    printPreparation(detail, station, location(detail.order));
                } catch (e) {
                    tell(e.message);
                }
            });
            printTools.append(b);
        }
        lines.append(printTools);
        work.append(lines);
        const totals = el("section", "swp-card orders-totals");
        totals.id = "orders-totals";
        totals.append(el("h2", "", "Resumen de la cuenta"), el("p", "", "Base imponible: " + money(detail.quote.net_cents)), el("p", "", "IVA: " + money(detail.quote.tax_cents)), el("strong", "", "Total: " + money(detail.quote.total_cents)), el("p", "", "Pendiente de cobro: " + money(detail.quote.remaining_cents)), el("p", "app-small", "Descuento: " + (o.discount_kind === "fixed" ? money(Number(o.discount_value)) : o.discount_kind === "percent" ? o.discount_value + " %" : "sin descuento") + ". Cobra y divide esta cuenta desde el módulo Caja (entorno DEMO)."));
        if (auth.can("cash.read")) {
            const link = el("a", "swp-text-link", "Ir a Caja");
            link.href = "#caja";
            totals.append(link);
        }
        work.append(totals);
        if (can("orders.write")) renderCatalog(o);
        controls();
    }
    function renderCatalog(o) {
        const card = el("section", "swp-card");
        card.append(el("h2", "", "Añadir productos"));
        const filters = el("div", "orders-filters"), search = el("input"), category = el("select"), products = el("div", "orders-products"), pager = el("div", "swp-actions"), previous = button("Anterior"), next = button("Siguiente"), count = el("span", "app-small");
        let page = 0;
        search.type = "search";
        search.placeholder = "Buscar producto";
        search.setAttribute("aria-label", "Buscar producto");
        search.id = "orders-product-search";
        category.setAttribute("aria-label", "Categoría");
        const option = el("option", "", "Todas las categorías");
        option.value = "";
        category.append(option);
        for (const c of sorted(snapshot.categories.filter(c => c.active))) {
            const e = el("option", "", c.name);
            e.value = c.id;
            category.append(e);
        }
        filters.append(search, category);
        pager.append(previous, count, next);
        card.append(filters, products, pager);
        work.append(card);
        function draw() {
            products.replaceChildren();
            const all = sorted(snapshot.products.filter(p => p.active && snapshot.categories.some(c => c.id === p.category_id && c.active) && snapshot.taxes.some(t => t.id === p.tax_rate_id && t.active) && (!category.value || p.category_id === category.value) && norm(p.name + " " + (p.sku || "")).includes(norm(search.value))));
            page = Math.min(page, Math.max(0, Math.ceil(all.length / 24) - 1));
            for (const p of all.slice(page * 24, page * 24 + 24)) {
                const b = action(p.name + " · " + money(p.unit_price_cents), "orders.write", () => openForm("Añadir " + p.name, [ {
                    key: "quantity",
                    label: "Cantidad",
                    value: "1",
                    required: true,
                    hint: ""
                }, {
                    key: "notes",
                    label: "Notas del producto",
                    value: "",
                    multiline: true,
                    maxLength: 2e3
                } ], v => run("item.add", {
                    order_id: o.id,
                    expected_version: version(o.version),
                    item_id: uuid(),
                    product_id: p.id,
                    quantity: parseQuantity(v.quantity),
                    notes: v.notes
                })));
                b.dataset.productId = p.id;
                b.append(el("small", "", (LABELS[p.preparation_station] || "") + (p.track_stock ? " · Existencias: " + p.stock_quantity : "") + " · Precio de catálogo"));
                products.append(b);
            }
            if (!all.length) products.append(el("p", "", can("catalog.read") ? "No hay productos activos con categoría e IVA activos." : "Este perfil necesita catalog.read para añadir productos."));
            previous.disabled = page === 0;
            next.disabled = (page + 1) * 24 >= all.length;
            count.textContent = all.length + " productos · Página " + (page + 1);
            controls();
        }
        on(search, "input", () => {
            page = 0;
            draw();
        });
        on(category, "change", () => {
            page = 0;
            draw();
        });
        on(previous, "click", () => {
            page--;
            draw();
        });
        on(next, "click", () => {
            page++;
            draw();
        });
        draw();
    }
    on(create, "click", () => openForm("Nueva comanda", [ {
        key: "table_id",
        label: "Mesa o puesto de barra libre",
        options: tableOptions(),
        hint: can("layout.read") ? "Elige un puesto libre o Sin mesa." : "Este perfil no puede consultar la distribución."
    }, {
        key: "label",
        label: "Referencia opcional",
        value: "",
        maxLength: 120
    }, {
        key: "guests",
        label: "Número de comensales",
        type: "number",
        min: 1,
        value: 1,
        required: true
    }, {
        key: "notes",
        label: "Notas generales",
        value: "",
        multiline: true,
        maxLength: 2e3
    } ], v => run("order.open", {
        id: uuid(),
        table_id: v.table_id || null,
        label: v.label,
        guests: Number(v.guests),
        notes: v.notes
    })));
    on(reload, "click", () => void refresh());
    on(retry, "click", async () => {
        if (busy || !pending) return;
        busy = true;
        generation++;
        controls();
        try {
            const result = await retryPendingOrderOperation();
            if (alive()) {
                if (result.order && ACTIVE.includes(result.order.status)) selected = result.order.id;
                tell("Operación confirmada.");
            }
        } catch (e) {
            tell(e.message);
        } finally {
            if (alive()) {
                busy = false;
                generation++;
                stale = true;
                try {
                    pending = await getPendingOrderOperation();
                } catch {
                    stale = true;
                }
                await refresh();
                controls();
            }
        }
    });
    const watcher = watchOrders(() => void refresh(), {
        onStatus: status => {
            if (alive()) sync.textContent = status === "SUBSCRIBED" ? "Sincronizado" : "Reconectando · respaldo de consulta cada 30 segundos";
        }
    });
    try {
        broadcast = new BroadcastChannel("swp-orders:" + ctx.prefix);
        broadcast.onmessage = () => void refresh();
    } catch {}
    stopAuth = auth.subscribeAuth(() => {
        if (!alive()) dispose();
    });
    function dispose() {
        if (disposed) return;
        disposed = true;
        events.abort();
        watcher.dispose();
        broadcast?.close();
        stopAuth?.();
        dialog?.element.remove();
        dialog = null;
        root.remove();
        snapshot = null;
        detail = null;
    }
    controls();
    void refresh();
    return {
        dispose: dispose
    };
}
