import * as auth from "./auth.js";

import * as db from "./db.js";

import { getLocalDeviceId } from "./devices.js";

import { confirmAction } from "./ui.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MAX = 999999999999;

const METHODS = {
    cash: "Efectivo",
    card: "Tarjeta",
    bizum: "Bizum"
};

const PERMISSIONS = {
    "register.save": "cash.manage",
    "cash.open": "cash.operate",
    "cash.move": "cash.operate",
    "cash.close": "cash.operate",
    checkout: "payments.collect"
};

let databasePromise;

export class CashError extends Error {
    constructor(message, code = "CASH_ERROR") {
        super(message);
        this.name = "CashError";
        this.code = code;
    }
}

function fail(message, code = "INVALID_DATA") {
    throw new CashError(message, code);
}

function context(permission = "cash.read") {
    auth.requirePermission("cash.read");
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

function check(c, permission = c.permission) {
    if (context(permission).key !== c.key) fail("La sesión o el negocio han cambiado.", "CONTEXT_CHANGED");
}

function uuid() {
    if (!crypto.randomUUID) fail("Utiliza HTTPS o localhost.", "SECURE_CONTEXT");
    return crypto.randomUUID();
}

function version(v) {
    if (typeof v === "number" && !Number.isSafeInteger(v) || !/^[1-9][0-9]{0,17}$/.test(String(v))) fail("Actualiza los datos antes de guardar.", "INVALID_VERSION");
    return String(v);
}

function cents(v, signed = false) {
    if (!Number.isSafeInteger(v) || Math.abs(v) > MAX || !signed && v < 0) fail("Importe en céntimos no válido.");
    return v;
}

function text(v, max, required = false) {
    if (typeof v !== "string" || v.length > max || v.includes("\0") || required && !v.trim()) fail("Revisa el texto (máximo " + max + " caracteres).");
}

function keys(v, allowed) {
    if (!v || typeof v !== "object" || Array.isArray(v) || Object.keys(v).some(k => !allowed.includes(k))) fail("Campos de operación no válidos.");
}

function date(v) {
    if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v) || !Number.isFinite(Date.parse(v + "T00:00:00Z")) || new Date(v + "T00:00:00Z").toISOString().slice(0, 10) !== v) fail("Fecha no válida.");
    return v;
}

export function parseCashAmount(input, signed = false) {
    const raw = String(input).trim().replace(",", "."), negative = signed && raw.startsWith("-"), s = negative ? raw.slice(1) : raw;
    if (!/^(?:0|[1-9][0-9]{0,9})(\.[0-9]{1,2})?$/.test(s)) fail("Escribe euros sin separador de miles, con un máximo de dos decimales.");
    const [a, b = ""] = s.split(".");
    return cents((negative ? -1 : 1) * (Number(a) * 100 + Number(b.padEnd(2, "0"))), signed);
}

function units(v, zero = false) {
    const s = String(v).trim().replace(",", ".");
    if (!/^(?:0|[1-9][0-9]{0,8})(\.[0-9]{1,3})?$/.test(s)) fail("Cantidad no válida: hasta tres decimales.");
    const [a, b = ""] = s.split("."), q = BigInt(a) * 1000n + BigInt(b.padEnd(3, "0"));
    if (!zero && q === 0n) fail("La cantidad debe ser mayor que cero.");
    return q;
}

function quantity(q) {
    return (q / 1000n).toString() + (q % 1000n ? "." + String(q % 1000n).padStart(3, "0").replace(/0+$/, "") : "");
}

function roundRatio(a, b, c) {
    if (c <= 0n || a < 0n || b < 0n) fail("Reparto de importes no válido.");
    return (2n * a * b + c) / (2n * c);
}

export function buildCheckoutPlan(quote, selection = null) {
    if (!quote || !Array.isArray(quote.items)) fail("Resumen de comanda no válido.");
    const requested = new Map;
    if (selection !== null) {
        if (!Array.isArray(selection) || !selection.length) fail("Selecciona al menos una línea.");
        for (const s of selection) {
            keys(s, [ "order_item_id", "quantity" ]);
            if (!UUID.test(s.order_item_id) || requested.has(s.order_item_id)) fail("Línea repetida o no válida.");
            requested.set(s.order_item_id, units(s.quantity));
        }
    }
    const items = [];
    let net = 0, tax = 0, discount = 0;
    const seen = new Set;
    for (const line of quote.items) {
        if (!UUID.test(line.id) || seen.has(line.id)) fail("Líneas del resumen no válidas.");
        seen.add(line.id);
        const full = units(line.quantity), paid = units(line.paid_quantity, true);
        if (paid > full) fail("Cantidades cobradas incoherentes.");
        const q = selection === null ? full - paid : requested.get(line.id) || 0n;
        if (!q) continue;
        if (paid + q > full) fail("La cantidad supera la pendiente.");
        const values = {};
        for (const part of [ "net", "tax", "discount" ]) {
            const total = cents(line[part + "_cents"]), already = cents(line["paid_" + part + "_cents"]);
            const v = Number(roundRatio(BigInt(total), paid + q, full)) - already;
            cents(v);
            values[part + "_cents"] = v;
        }
        net += values.net_cents;
        tax += values.tax_cents;
        discount += values.discount_cents;
        items.push({
            order_item_id: line.id,
            quantity: quantity(q),
            product_name: line.product_name,
            ...values,
            total_cents: values.net_cents + values.tax_cents
        });
    }
    if (selection !== null && [ ...requested.keys() ].some(id => !seen.has(id))) fail("La selección incluye líneas de otra comanda.");
    if (!items.length) fail("No quedan cantidades pendientes de cobrar.");
    cents(net);
    cents(tax);
    cents(net + tax);
    return {
        items: items,
        net_cents: net,
        tax_cents: tax,
        discount_cents: discount,
        total_cents: net + tax
    };
}

export function checkoutItems(quote, selection = null) {
    return buildCheckoutPlan(quote, selection).items.map(({order_item_id: order_item_id, quantity: quantity}) => ({
        order_item_id: order_item_id,
        quantity: quantity
    }));
}

function validate(command, p) {
    if (command === "register.save") {
        keys(p, [ "id", "data" ]);
        if (!UUID.test(p.id)) fail("Caja no válida.");
        keys(p.data, [ "name", "active" ]);
        text(p.data.name, 80, true);
        if (p.data.active !== true) fail("La caja nueva debe estar activa.");
        return;
    }
    if (command === "cash.open") {
        keys(p, [ "id", "register_id", "business_date", "opening_cash_cents" ]);
        if (!UUID.test(p.id) || !UUID.test(p.register_id)) fail("Caja o jornada no válida.");
        date(p.business_date);
        cents(p.opening_cash_cents);
        return;
    }
    if (command === "cash.move" || command === "cash.close") {
        keys(p, command === "cash.move" ? [ "session_id", "expected_version", "kind", "amount_cents", "reason" ] : [ "session_id", "expected_version", "counted_cash_cents", "counted_card_cents", "counted_bizum_cents", "notes" ]);
        if (!UUID.test(p.session_id)) fail("Jornada no válida.");
        version(p.expected_version);
        if (command === "cash.move") {
            if (![ "in", "out" ].includes(p.kind) || cents(p.amount_cents) === 0) fail("El movimiento debe tener importe positivo.");
            text(p.reason, 500, true);
        } else {
            for (const method of Object.keys(METHODS)) cents(p["counted_" + method + "_cents"], method !== "cash");
            text(p.notes, 2e3);
        }
        return;
    }
    if (command === "checkout") {
        keys(p, [ "order_id", "expected_version", "cash_session_id", "items", "payments", "customer", "document_type" ]);
        if (!UUID.test(p.order_id) || !UUID.test(p.cash_session_id)) fail("Comanda o jornada no válida.");
        version(p.expected_version);
        if (p.items !== null) {
            if (!Array.isArray(p.items) || !p.items.length || p.items.length > 500) fail("Selección de cobro no válida.");
            const ids = new Set;
            for (const i of p.items) {
                keys(i, [ "order_item_id", "quantity" ]);
                if (!UUID.test(i.order_item_id) || ids.has(i.order_item_id)) fail("Línea de cobro repetida o no válida.");
                ids.add(i.order_item_id);
                units(i.quantity);
            }
        }
        if (!Array.isArray(p.payments) || p.payments.length > 20) fail("Se admiten hasta veinte medios de pago por cobro.");
        for (const a of p.payments) {
            keys(a, [ "method", "amount_cents", "tip_cents", "tendered_cents", "external_reference" ]);
            if (!METHODS[a.method] || cents(a.amount_cents) === 0) fail("Medio o importe de pago no válido.");
            cents(a.tip_cents);
            if (a.method === "cash") {
                if (cents(a.tendered_cents) < a.amount_cents + a.tip_cents) fail("El efectivo entregado es insuficiente.");
            } else if ("tendered_cents" in a) fail("El importe entregado solo se usa con efectivo.");
            text(a.external_reference, 120);
        }
        if (![ "simplified", "invoice" ].includes(p.document_type)) fail("Tipo de documento no válido.");
        keys(p.customer, [ "name", "tax_id", "address", "email" ]);
        for (const key of [ "name", "tax_id", "address", "email" ]) text(p.customer[key] || "", key === "address" ? 500 : 150, p.document_type === "invoice" && key !== "email");
        return;
    }
    fail("Comando de caja no permitido.");
}

async function readRows(table, c, {permission: permission = "cash.read", signal: signal, filter: filter = q => q} = {}) {
    if (!auth.can(permission)) return [];
    const client = await db.getClient(), result = [];
    check(c);
    let last;
    for (;;) {
        let q = client.from(table).select("*").eq("business_id", c.businessId).order("id").limit(500);
        if (last) q = q.gt("id", last);
        q = filter(q);
        if (signal) q = q.abortSignal(signal);
        const {data: data, error: error} = await q;
        check(c);
        auth.requirePermission(permission);
        if (error || !Array.isArray(data)) fail("No se pudo consultar " + table + ". Actualiza antes de continuar.", "READ_FAILED");
        if (!data.length) break;
        for (const r of data) {
            if (!UUID.test(r.id) || r.business_id !== c.businessId) fail("Respuesta de caja no válida.", "INVALID_RESPONSE");
            if ("version" in r) version(r.version);
        }
        const next = data.at(-1).id;
        if (last && next <= last) fail("La consulta paginada no avanza.", "INVALID_RESPONSE");
        result.push(...data);
        last = next;
    }
    return result;
}

async function loadPreferences(c, signal) {
    const client = await db.getClient();
    check(c);
    let q = client.from("tpv_businesses").select("id,enabled_payment_methods,default_document_type,timezone,version").eq("id", c.businessId).single();
    if (signal) q = q.abortSignal(signal);
    const {data: data, error: error} = await q;
    check(c);
    if (error || data?.id !== c.businessId || !Array.isArray(data.enabled_payment_methods) || data.enabled_payment_methods.some(m => !METHODS[m]) || ![ "simplified", "invoice" ].includes(data.default_document_type)) fail("No se pudieron consultar las preferencias de cobro.", "READ_FAILED");
    version(data.version);
    return data;
}

export async function loadCash({from: from, to: to, signal: signal} = {}) {
    const c = context();
    date(from);
    date(to);
    if (from > to || (Date.parse(to) - Date.parse(from)) / 864e5 > 366) fail("Selecciona un intervalo de hasta 366 días.");
    const [registers, open, history, orders, tables, zones, preferences] = await Promise.all([ readRows("tpv_cash_registers", c, {
        signal: signal
    }), readRows("tpv_cash_sessions", c, {
        signal: signal,
        filter: q => q.is("closed_at", null)
    }), readRows("tpv_cash_sessions", c, {
        signal: signal,
        filter: q => q.gte("business_date", from).lte("business_date", to)
    }), readRows("tpv_orders", c, {
        permission: "orders.read",
        signal: signal,
        filter: q => q.in("status", [ "open", "bill_requested" ])
    }), readRows("tpv_tables", c, {
        permission: "layout.read",
        signal: signal
    }), readRows("tpv_zones", c, {
        permission: "layout.read",
        signal: signal
    }), loadPreferences(c, signal) ]);
    check(c);
    const sessions = [ ...new Map([ ...history, ...open ].map(s => [ s.id, s ])).values() ];
    return {
        registers: registers,
        sessions: sessions,
        orders: orders,
        tables: tables,
        zones: zones,
        preferences: preferences
    };
}

export async function loadCashSession(id, {signal: signal} = {}) {
    if (!UUID.test(id)) fail("Jornada no válida.");
    const c = context();
    for (let n = 0; n < 3; n++) {
        const before = await db.getCashTotals(c.businessId, id);
        check(c);
        if (before?.session?.id !== id || before.session.business_id !== c.businessId) fail("Arqueo no válido.", "INVALID_RESPONSE");
        const [movements, sales] = await Promise.all([ readRows("tpv_cash_movements", c, {
            signal: signal,
            filter: q => q.eq("cash_session_id", id)
        }), readRows("tpv_sales", c, {
            permission: "sales.read",
            signal: signal,
            filter: q => q.eq("cash_session_id", id)
        }) ]);
        const after = await db.getCashTotals(c.businessId, id);
        check(c);
        if (after?.session?.id !== id || after.session.business_id !== c.businessId) fail("Arqueo no válido.", "INVALID_RESPONSE");
        if (version(before.session.version) !== version(after.session.version)) continue;
        for (const m of Object.keys(METHODS)) cents(after["expected_" + m + "_cents"], true);
        if (after.session.closed_at) for (const m of Object.keys(METHODS)) {
            cents(after.session["expected_" + m + "_cents"], true);
            cents(after.session["counted_" + m + "_cents"], m !== "cash");
        }
        return {
            session: after.session,
            totals: after,
            movements: movements,
            sales: sales,
            salesAvailable: auth.can("sales.read")
        };
    }
    fail("La caja está cambiando en otro equipo. Actualiza para consultar un arqueo coherente.", "BUSY_SESSION");
}

export async function loadCheckoutQuote(id) {
    const c = context();
    auth.requirePermission("orders.read");
    if (!UUID.test(id)) fail("Comanda no válida.");
    const quote = await db.getOrderQuote(c.businessId, id);
    check(c);
    if (quote?.order?.id !== id || quote.order.business_id !== c.businessId || ![ "open", "bill_requested" ].includes(quote.order.status)) fail("La comanda no está abierta.");
    version(quote.order.version);
    buildCheckoutPlan(quote);
    return quote;
}

function openDatabase() {
    if (!databasePromise) databasePromise = new Promise((resolve, reject) => {
        let r, failed = false;
        const error = () => {
            failed = true;
            reject(new CashError("Permite el almacenamiento del sitio antes de operar con caja.", "STORAGE"));
        };
        try {
            r = indexedDB.open("swp-tpv-cash-v1", 1);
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

async function journal(c, edit) {
    const d = await openDatabase();
    return new Promise((resolve, reject) => {
        const tx = d.transaction("pending", edit ? "readwrite" : "readonly"), store = tx.objectStore("pending");
        let value, failure;
        tx.oncomplete = () => resolve(value);
        tx.onerror = () => {};
        tx.onabort = () => reject(failure || new CashError("No se pudo conservar la operación de caja.", "STORAGE"));
        store.get(c.key).onsuccess = e => {
            try {
                value = e.target.result || null;
                if (edit) {
                    value = edit(value);
                    if (value) store.put(value); else store.delete(c.key);
                }
            } catch (error) {
                failure = error;
                tx.abort();
            }
        };
    });
}

function ping(c) {
    try {
        const channel = new BroadcastChannel("swp-cash:" + c.prefix);
        channel.postMessage("changed");
        channel.close();
    } catch {}
}

function pendingOf(p, c) {
    if (!p) return null;
    if (p.key !== c.key || p.actorId !== c.actorId || p.businessId !== c.businessId || !UUID.test(p.operationId) || !UUID.test(p.deviceId) || typeof p.uncertain !== "boolean" || !Number.isFinite(Date.parse(p.clientCreatedAt))) fail("La operación pendiente no es válida.", "INVALID_PENDING");
    validate(p.command, p.payload);
    return p;
}

async function editPending(c, id, edit) {
    await journal(c, old => old?.operationId === id ? edit(old) : old);
    ping(c);
}

export async function getPendingCashOperation() {
    const c = context(), p = pendingOf(await journal(c), c);
    check(c);
    return p ? structuredClone(p) : null;
}

async function send(c, p) {
    check(c, PERMISSIONS[p.command]);
    if (p.command === "checkout") {
        auth.requirePermission("documents.issue");
        auth.requirePermission("orders.read");
    }
    pendingOf(p, c);
    let received = false;
    try {
        const response = await db.executeOperation({
            ...p,
            expectedActorId: c.actorId
        });
        received = true;
        const data = response.data;
        if (response.command !== p.command || !data || !UUID.test(data.id)) fail("El resultado no se pudo confirmar. Reintenta la misma operación.", "UNCONFIRMED");
        if (p.command === "checkout") {
            if (data.sale?.id !== data.id || data.sale.business_id !== c.businessId || data.sale.order_id !== p.payload.order_id || data.order?.id !== p.payload.order_id || data.document?.content_snapshot?.environment !== "test") fail("El resultado del cobro no se pudo verificar.", "UNCONFIRMED");
        } else {
            const expected = p.payload.session_id || p.payload.id, row = p.command === "register.save" ? data.after : data.session;
            if (data.id !== expected || row?.id !== expected || row.business_id !== c.businessId) fail("El resultado de caja no se pudo verificar.", "UNCONFIRMED");
        }
        await editPending(c, p.operationId, () => null);
        check(c, PERMISSIONS[p.command]);
        return data;
    } catch (error) {
        if ([ "CONFLICTO_VERSION", "23505", "23503", "23514", "P0001", "22003", "22P02" ].includes(error.code) || error.code === "22023" && !String(error.message).includes("OPERATION_ID_REUTILIZADA")) await editPending(c, p.operationId, () => null); else if (error.outcomeUnknown || received || [ "STORAGE", "UNCONFIRMED" ].includes(error.code)) await editPending(c, p.operationId, old => ({
            ...old,
            uncertain: true
        })); else await editPending(c, p.operationId, old => old.uncertain ? old : null);
        if (error.code === "23505") throw new CashError("La caja ya tiene una jornada abierta o su nombre está repetido. Actualiza la lista.", "DUPLICATE");
        throw error;
    }
}

export async function executeCashCommand(command, payload) {
    const c = context(PERMISSIONS[command] || "__invalid__"), clean = structuredClone(payload);
    validate(command, clean);
    if (command === "checkout") {
        auth.requirePermission("orders.read");
        auth.requirePermission("documents.issue");
        if (clean.items === null) {
            const quote = await loadCheckoutQuote(clean.order_id);
            check(c);
            if (version(quote.order.version) !== version(clean.expected_version)) fail("Otro equipo modificó la comanda. Actualiza antes de cobrar.", "CONFLICTO_VERSION");
            clean.items = checkoutItems(quote);
        }
    }
    const deviceId = await getLocalDeviceId();
    check(c);
    if (!deviceId) fail("Registra este navegador en Equipos antes de operar con caja.", "DEVICE_REQUIRED");
    const p = {
        key: c.key,
        actorId: c.actorId,
        businessId: c.businessId,
        deviceId: deviceId,
        operationId: uuid(),
        command: command,
        payload: clean,
        clientCreatedAt: (new Date).toISOString(),
        uncertain: false
    };
    await journal(c, old => {
        if (old) fail("Resuelve primero la operación de caja pendiente.", "PENDING_OPERATION");
        return p;
    });
    ping(c);
    return send(c, p);
}

export async function retryPendingCashOperation() {
    const c = context(), p = pendingOf(await journal(c), c);
    if (!p) fail("No hay operaciones pendientes.", "NO_PENDING");
    return send(c, p);
}

export function watchCash(refresh, {onStatus: onStatus = () => {}} = {}) {
    const c = context(), events = new AbortController;
    let disposed = false, client, channel, timer;
    const invoke = () => {
        if (!disposed) {
            try {
                check(c);
                refresh();
            } catch {}
        }
    };
    void (async () => {
        client = await db.getClient();
        if (disposed) return;
        check(c);
        channel = client.channel("cash:" + c.businessId + ":" + uuid());
        for (const [table, permission] of [ [ "tpv_businesses", "business.read" ], [ "tpv_cash_registers", "cash.read" ], [ "tpv_cash_sessions", "cash.read" ], [ "tpv_orders", "orders.read" ], [ "tpv_order_items", "orders.read" ], [ "tpv_sales", "sales.read" ] ]) if (auth.can(permission)) for (const event of [ "INSERT", "UPDATE" ]) channel.on("postgres_changes", {
            event: event,
            schema: "public",
            table: table,
            filter: (table === "tpv_businesses" ? "id" : "business_id") + "=eq." + c.businessId
        }, () => {
            clearTimeout(timer);
            timer = setTimeout(invoke, 200);
        });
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
    const b = el("button", "swp-button" + (primary ? "" : " swp-button-secondary"), label);
    b.type = "button";
    return b;
}

function money(v) {
    return new Intl.NumberFormat("es-ES", {
        style: "currency",
        currency: "EUR"
    }).format(v / 100);
}

function euros(v) {
    return (v / 100).toFixed(2);
}

function businessDay() {
    const zone = auth.getAuthState().business.timezone || "Europe/Madrid";
    return new Intl.DateTimeFormat("sv-SE", {
        timeZone: zone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit"
    }).format(new Date);
}

export function printCashReport(detail, registerName) {
    const c = context();
    if (detail?.session?.business_id !== c.businessId) fail("Jornada no válida.");
    const w = window.open("", "_blank");
    if (!w) fail("Permite abrir la vista de impresión.", "POPUP_BLOCKED");
    const d = w.document;
    d.title = "Arqueo de caja";
    d.documentElement.lang = "es";
    const link = d.createElement("link");
    link.rel = "stylesheet";
    link.href = new URL("../css/cash.css", import.meta.url).href;
    d.head.append(link);
    d.body.className = "cash-print";
    const s = detail.session;
    d.body.append(el("h1", "", auth.getAuthState().business.display_name), el("h2", "", "Arqueo · " + registerName), el("p", "", "ENTORNO DEMO · INFORME INTERNO · SIN VALIDEZ FISCAL"), el("p", "", "Fecha de negocio: " + s.business_date), el("p", "", "Jornada: " + s.id), el("p", "", s.closed_at ? "Cerrada: " + new Date(s.closed_at).toLocaleString("es-ES") : "Jornada abierta: informe provisional"), el("p", "", "Fondo inicial: " + money(s.opening_cash_cents)));
    for (const m of Object.keys(METHODS)) {
        const expected = s.closed_at ? s["expected_" + m + "_cents"] : detail.totals["expected_" + m + "_cents"];
        d.body.append(el("h3", "", METHODS[m]), el("p", "", "Esperado: " + money(expected)));
        if (s.closed_at) d.body.append(el("p", "", "Contado: " + money(s["counted_" + m + "_cents"]) + " · Diferencia: " + money(s["counted_" + m + "_cents"] - expected)));
    }
    if (s.closing_notes) d.body.append(el("p", "", "Notas: " + s.closing_notes));
    const b = button("Imprimir / Guardar como PDF");
    b.className = "cash-no-print";
    b.addEventListener("click", () => w.print());
    d.body.prepend(b);
    return w;
}

export function mountCash(container) {
    const c = context(), events = new AbortController;
    let disposed = false, snapshot = null, detail = null, selected = null, pending = null, busy = false, stale = true, loading = null, again = false, generation = 0, dialog = null, broadcast, stopAuth, lastResult = null;
    const root = el("div", "cash-page"), header = el("header", "app-page-heading");
    header.append(el("p", "swp-eyebrow", "COBROS Y ARQUEO"));
    const h = el("h1", "", "Caja");
    h.id = "view-title";
    h.tabIndex = -1;
    header.append(h, el("p", "app-lead", ""));
    const notice = el("section", "swp-card cash-demo");
    notice.append(el("strong", "", "ENTORNO DEMO · Documentos sin validez fiscal"), el("p", "", "Tarjeta y Bizum: confirma el pago en el terminal o banco."));
    const tools = el("div", "swp-actions"), create = button("Nueva caja"), open = button("Abrir jornada", true), reload = button("Actualizar"), sync = el("span", "app-small");
    create.id = "cash-create-register";
    open.id = "cash-open";
    reload.id = "cash-reload";
    tools.append(create, open, reload, sync);
    const feedback = el("p", "cash-message", "Consultando caja…");
    feedback.id = "cash-feedback";
    feedback.setAttribute("role", "status");
    const panel = el("section", "swp-card cash-pending"), retry = button("Reintentar la misma operación", true);
    panel.id = "cash-pending";
    retry.id = "cash-retry";
    panel.hidden = true;
    panel.append(el("h2", "", "Operación de caja pendiente"), el("p", "", "Cobro sin confirmar. Reintenta con la misma cuenta; no lo dupliques."), retry);
    const filters = el("form", "cash-filters"), from = el("input"), to = el("input"), apply = button("Consultar fechas");
    let currentFrom, currentTo;
    to.type = from.type = "date";
    to.value = businessDay();
    from.value = new Date(Date.parse(to.value + "T00:00:00Z") - 30 * 864e5).toISOString().slice(0, 10);
    currentFrom = from.value;
    currentTo = to.value;
    from.id = "cash-from";
    to.id = "cash-to";
    for (const [name, input] of [ [ "Desde", from ], [ "Hasta", to ] ]) {
        const label = el("label", "cash-field", name);
        label.append(input);
        filters.append(label);
    }
    apply.type = "submit";
    filters.append(apply, el("p", "app-small", "Historial por fecha de negocio. Las jornadas abiertas siempre se incluyen."));
    const grid = el("div", "cash-grid"), aside = el("aside", "swp-card cash-aside"), list = el("div", "cash-session-list"), work = el("section", "cash-work");
    list.id = "cash-sessions";
    work.id = "cash-detail";
    aside.append(el("h2", "", "Jornadas"), list);
    grid.append(aside, work);
    root.append(header, notice, tools, feedback, panel, filters, grid);
    container.replaceChildren(root);
    const on = (e, type, fn) => e.addEventListener(type, fn);
    function alive() {
        if (disposed) return false;
        try {
            check(c);
            return true;
        } catch {
            return false;
        }
    }
    function tell(message) {
        if (alive()) feedback.textContent = message;
    }
    function can(p) {
        return auth.can(p);
    }
    function registerName(id) {
        return snapshot?.registers.find(r => r.id === id)?.name || "Caja " + id.slice(0, 8);
    }
    function orderName(o) {
        const t = snapshot?.tables.find(t => t.id === o.table_id), z = snapshot?.zones.find(z => z.id === t?.zone_id);
        return (o.label ? o.label + " · " : "") + (t ? (z ? z.name + " · " : "") + t.name : o.table_id ? "Mesa " + o.table_id.slice(0, 8) : "Sin mesa") + " · " + o.id.slice(0, 8);
    }
    function controls() {
        create.hidden = !can("cash.manage");
        open.hidden = !can("cash.operate");
        for (const b of root.querySelectorAll("[data-write]")) b.disabled = busy || stale || !!pending;
        create.disabled = open.disabled = busy || stale || !!pending;
        reload.disabled = busy;
        apply.disabled = busy;
        panel.hidden = !pending;
        retry.disabled = busy || !pending || !can(PERMISSIONS[pending?.command] || "cash.read") || pending?.command === "checkout" && (!can("documents.issue") || !can("orders.read"));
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
                    const epoch = generation, next = await loadCash({
                        from: currentFrom,
                        to: currentTo,
                        signal: events.signal
                    });
                    if (!alive()) return;
                    if (busy || epoch !== generation) {
                        again = !busy;
                        continue;
                    }
                    if (selected && !next.sessions.some(s => s.id === selected)) selected = null;
                    if (!selected) selected = [ ...next.sessions ].sort((a, b) => Number(!!a.closed_at) - Number(!!b.closed_at) || b.opened_at.localeCompare(a.opened_at))[0]?.id || null;
                    const target = selected, nextDetail = target ? await loadCashSession(target, {
                        signal: events.signal
                    }) : null, p = await getPendingCashOperation();
                    if (!alive()) return;
                    if (busy || epoch !== generation) {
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
                    tell("Caja actualizada.");
                    if (dialog) dialog.stale.textContent = "Puede haber cambios en otros equipos. Se comprobarán al guardar; tu selección y sus importes se mantienen.";
                } catch (error) {
                    if (alive()) {
                        stale = true;
                        detail = null;
                        work.replaceChildren(el("p", "swp-card", "No hay un arqueo verificado. Pulsa Actualizar para recuperar la caja."));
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
        if (busy || !alive()) fail("Espera a que termine la operación.");
        if (stale) fail("Actualiza antes de continuar.");
        busy = true;
        generation++;
        controls();
        try {
            const result = await executeCashCommand(command, payload);
            if (!alive()) return null;
            if (command === "cash.open") selected = result.id;
            lastResult = command === "checkout" ? result : null;
            return result;
        } finally {
            if (alive()) {
                busy = false;
                generation++;
                stale = true;
                try {
                    pending = await getPendingCashOperation();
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
    function createDialog(title) {
        if (dialog || busy || stale || pending || !alive()) return null;
        const d = el("dialog", "swp-dialog cash-dialog"), form = el("form"), heading = el("h2", "", title), note = el("p", "app-small"), error = el("p", "cash-message"), fieldset = el("fieldset", "cash-fields"), actions = el("div", "swp-actions"), cancel = button("Cancelar"), save = button("Guardar", true);
        let saving = false;
        d.id = "cash-dialog";
        heading.id = "cash-dialog-title";
        d.setAttribute("aria-labelledby", heading.id);
        error.id = "cash-editor-message";
        error.setAttribute("role", "alert");
        save.type = "submit";
        save.id = "cash-editor-save";
        cancel.id = "cash-editor-cancel";
        actions.append(cancel, save);
        form.append(heading, note, error, fieldset, actions);
        d.append(form);
        document.body.append(d);
        dialog = {
            element: d,
            stale: note
        };
        const close = () => {
            if (saving) return;
            d.close();
            d.remove();
            dialog = null;
        };
        on(cancel, "click", close);
        on(d, "cancel", e => {
            e.preventDefault();
            close();
        });
        return {
            element: d,
            form: form,
            fieldset: fieldset,
            save: save,
            error: error,
            close: close,
            show() {
                d.showModal();
            },
            submit(fn) {
                on(form, "submit", async e => {
                    e.preventDefault();
                    if (saving || !form.reportValidity() || !alive()) return;
                    saving = true;
                    fieldset.disabled = true;
                    save.disabled = true;
                    cancel.disabled = true;
                    error.textContent = "Comprobando…";
                    try {
                        await fn();
                        if (alive()) {
                            saving = false;
                            close();
                        }
                    } catch (err) {
                        if (alive()) {
                            try {
                                pending = await getPendingCashOperation();
                            } catch {
                                stale = true;
                            }
                            error.textContent = err.message + (pending ? " Operación pendiente: cancela el formulario y pulsa Reintentar la misma operación." : "");
                            controls();
                        }
                    } finally {
                        saving = false;
                        fieldset.disabled = false;
                        save.disabled = !!pending || stale;
                        cancel.disabled = false;
                    }
                });
            }
        };
    }
    function field(parent, {key: key, label: label, value: value = "", options: options, type: type = "text", required: required = false, hint: hint = "", multiline: multiline = false, maxLength: maxLength = 2e3}) {
        const wrap = el("label", "cash-field"), caption = el("span", "", label), input = el(options ? "select" : multiline ? "textarea" : "input");
        input.id = "cash-field-" + key;
        input.name = key;
        if (options) for (const [v, t] of options) {
            const o = el("option", "", t);
            o.value = v;
            input.append(o);
        } else if (!multiline) input.type = type;
        if (type === "text" && !options && !multiline) input.maxLength = maxLength;
        input.required = required;
        input.value = options && value === "" ? options[0]?.[0] ?? "" : value;
        if (key.includes("amount") || key.includes("counted") || key === "opening") input.inputMode = "decimal";
        wrap.append(caption, input);
        if (hint) wrap.append(el("small", "", hint));
        parent.append(wrap);
        return input;
    }
    function form(title, fields, submit) {
        const m = createDialog(title);
        if (!m) return;
        const inputs = {};
        for (const f of fields) inputs[f.key] = field(m.fieldset, f);
        m.submit(() => submit(Object.fromEntries(Object.entries(inputs).map(([k, i]) => [ k, i.value ]))));
        m.show();
    }
    function render() {
        if (!snapshot) return;
        list.replaceChildren();
        let page = 0;
        const sessions = [ ...snapshot.sessions ].sort((a, b) => Number(!!a.closed_at) - Number(!!b.closed_at) || b.opened_at.localeCompare(a.opened_at)), cards = el("div"), pager = el("div", "swp-actions"), prev = button("Anterior"), next = button("Siguiente"), count = el("span", "app-small");
        function draw() {
            cards.replaceChildren();
            for (const s of sessions.slice(page * 20, page * 20 + 20)) {
                const b = button(registerName(s.register_id) + " · " + s.business_date);
                b.dataset.sessionId = s.id;
                b.setAttribute("aria-pressed", String(s.id === selected));
                b.append(el("small", "", s.closed_at ? "Cerrada" : "Abierta"));
                on(b, "click", () => {
                    if (busy) return;
                    selected = s.id;
                    stale = true;
                    controls();
                    void refresh();
                });
                cards.append(b);
            }
            if (!sessions.length) cards.append(el("p", "", "No hay jornadas en este intervalo."));
            prev.disabled = page === 0;
            next.disabled = (page + 1) * 20 >= sessions.length;
            count.textContent = "Página " + (page + 1);
        }
        on(prev, "click", () => {
            page--;
            draw();
        });
        on(next, "click", () => {
            page++;
            draw();
        });
        pager.append(prev, count, next);
        list.append(cards, pager);
        draw();
        work.replaceChildren();
        if (!detail) {
            work.append(el("p", "swp-card", "Pulsa Abrir jornada para empezar. Si falta una caja, el administrador puede crearla con Nueva caja."));
            controls();
            return;
        }
        const s = detail.session, closed = !!s.closed_at, summary = el("section", "swp-card"), totals = el("div", "cash-totals");
        summary.append(el("h2", "", registerName(s.register_id)), el("p", "", s.business_date + " · " + (closed ? "Jornada cerrada" : "Jornada abierta")), el("p", "app-small", "ID: " + s.id), el("p", "", "Fondo inicial: " + money(s.opening_cash_cents)));
        for (const method of Object.keys(METHODS)) {
            const expected = closed ? s["expected_" + method + "_cents"] : detail.totals["expected_" + method + "_cents"], card = el("div", "cash-total");
            card.dataset.method = method;
            card.append(el("h3", "", METHODS[method]), el("strong", "", money(expected)), el("p", "", "Esperado"));
            if (closed) card.append(el("p", "", "Contado: " + money(s["counted_" + method + "_cents"])), el("p", "", "Diferencia: " + money(s["counted_" + method + "_cents"] - expected)));
            totals.append(card);
        }
        summary.append(totals);
        if (s.closing_notes) summary.append(el("p", "cash-notes", "Notas: " + s.closing_notes));
        const actions = el("div", "swp-actions");
        if (!closed) actions.append(action("Entrada / salida de efectivo", "cash.operate", () => form("Movimiento de efectivo", [ {
            key: "kind",
            label: "Tipo",
            options: [ [ "in", "Entrada" ], [ "out", "Salida" ] ]
        }, {
            key: "amount",
            label: "Importe en euros",
            required: true
        }, {
            key: "reason",
            label: "Motivo",
            required: true,
            maxLength: 500
        } ], v => run("cash.move", {
            session_id: s.id,
            expected_version: version(s.version),
            kind: v.kind,
            amount_cents: parseCashAmount(v.amount),
            reason: v.reason
        }))), action("Cerrar y arquear", "cash.operate", () => form("Cierre y arqueo", [ ...Object.keys(METHODS).map(method => ({
            key: "counted_" + method,
            label: METHODS[method] + " contado / confirmado en euros",
            value: "",
            required: true,
            hint: "Esperado: " + money(detail.totals["expected_" + method + "_cents"]) + ". Introduce lo que has contado o verificado."
        })), {
            key: "notes",
            label: "Notas y explicación de diferencias",
            multiline: true
        } ], async v => {
            const p = {
                session_id: s.id,
                expected_version: version(s.version),
                notes: v.notes
            };
            for (const method of Object.keys(METHODS)) p["counted_" + method + "_cents"] = parseCashAmount(v["counted_" + method], method !== "cash");
            if (Object.keys(METHODS).some(m => p["counted_" + m + "_cents"] !== detail.totals["expected_" + m + "_cents"]) && !v.notes.trim()) fail("Explica las diferencias de arqueo.");
            if (!await confirmAction({
                title: "Confirmar cierre",
                message: "Se cerrará esta jornada. Efectivo contado: " + money(p.counted_cash_cents) + ". Tarjeta: " + money(p.counted_card_cents) + ". Bizum: " + money(p.counted_bizum_cents) + ". El cierre se conserva y no se edita.",
                confirmLabel: "Cerrar jornada"
            })) fail("Cierre cancelado.");
            await run("cash.close", p);
        }), true));
        const print = button("PDF del arqueo");
        on(print, "click", () => {
            try {
                if (stale || !detail) fail("Actualiza el arqueo antes de exportar.");
                printCashReport(detail, registerName(detail.session.register_id));
            } catch (e) {
                tell(e.message);
            }
        });
        actions.append(print);
        summary.append(actions);
        work.append(summary);
        if (lastResult?.sale) {
            const receipt = el("section", "swp-card cash-result");
            receipt.id = "cash-last-result";
            receipt.append(el("h2", "", "Cobro registrado"), el("p", "", "Venta DEMO: " + lastResult.sale.id), el("strong", "", money(lastResult.sale.total_cents)), el("p", "", "Documento DEMO nº " + lastResult.document.number + " · Sin validez fiscal"));
            for (const p of lastResult.payments || []) receipt.append(el("p", "", METHODS[p.method] + ": " + money(p.amount_cents) + " · Propina: " + money(p.tip_cents) + " · Cambio: " + money(p.change_cents)));
            work.append(receipt);
        }
        if (!closed) {
            const orders = el("section", "swp-card");
            orders.append(el("h2", "", "Cobrar una comanda"), el("p", "app-small", ""));
            if (can("payments.collect") && can("documents.issue") && can("orders.read")) for (const o of snapshot.orders) {
                const b = action("Cobrar " + orderName(o), "payments.collect", () => startCheckout(o.id), true);
                b.dataset.checkoutOrder = o.id;
                orders.append(b);
            } else orders.append(el("p", "", "Este perfil necesita orders.read, payments.collect y documents.issue para cobrar."));
            if (!snapshot.orders.length) orders.append(el("p", "", "No hay comandas abiertas. Créalas primero en Comandas."));
            work.append(orders);
        }
        const movements = el("section", "swp-card");
        movements.append(el("h2", "", "Movimientos de efectivo"));
        for (const m of [ ...detail.movements ].sort((a, b) => a.created_at.localeCompare(b.created_at))) {
            const row = el("p", "cash-notes", (m.kind === "in" ? "+ " : "− ") + money(m.amount_cents) + " · " + m.reason);
            row.dataset.movementId = m.id;
            movements.append(row);
        }
        if (!detail.movements.length) movements.append(el("p", "", "Sin entradas ni salidas manuales."));
        work.append(movements);
        const sales = el("section", "swp-card");
        sales.id = "cash-sales";
        sales.append(el("h2", "", "Ventas de esta jornada"));
        if (!detail.salesAvailable) sales.append(el("p", "", "Este perfil no tiene permiso para consultar ventas.")); else {
            for (const sale of [ ...detail.sales ].sort((a, b) => b.created_at.localeCompare(a.created_at))) {
                const row = el("p", "cash-sale", (sale.kind === "refund" ? "Devolución · " : "Venta DEMO · ") + money(sale.total_cents) + " · " + new Date(sale.created_at).toLocaleString("es-ES") + " · " + sale.id);
                row.dataset.saleId = sale.id;
                sales.append(row);
            }
            if (!detail.sales.length) sales.append(el("p", "", "Sin ventas en esta jornada."));
        }
        work.append(sales);
        controls();
    }
    async function startCheckout(id) {
        if (dialog || busy || stale || pending || !detail || detail.session.closed_at) return;
        const sessionId = detail.session.id, quote = await loadCheckoutQuote(id);
        if (!alive() || sessionId !== detail?.session.id) return;
        const methods = snapshot.preferences.enabled_payment_methods.filter(k => METHODS[k]);
        if (!methods.length) fail("Activa al menos un medio de pago en Configuración.");
        const m = createDialog("Cobrar comanda · DEMO");
        if (!m) return;
        m.save.textContent = "Revisar y registrar cobro";
        const captured = {
            quote: quote,
            sessionId: sessionId
        }, rows = [], payments = [];
        let plan = null;
        m.fieldset.append(el("p", "cash-demo-text", "Documento DEMO sin validez fiscal. Esta acción guardará la venta y descontará stock."));
        m.fieldset.append(el("p", "", "Comanda: " + orderName(quote.order) + " · Jornada: " + registerName(detail.session.register_id) + " · " + detail.session.business_date));
        const scope = el("div", "cash-radio-group");
        scope.setAttribute("role", "radiogroup");
        scope.setAttribute("aria-label", "Repartir cuenta");
        let selectionMode = "all";
        for (const [v, label] of [ [ "all", "Todo lo pendiente" ], [ "selected", "Dividir por productos / cantidades" ] ]) {
            const wrap = el("label"), radio = el("input");
            radio.type = "radio";
            radio.name = "scope";
            radio.value = v;
            radio.checked = v === "all";
            on(radio, "change", () => {
                selectionMode = v;
                updatePlan(true);
            });
            wrap.append(radio, document.createTextNode(label));
            scope.append(wrap);
        }
        m.fieldset.append(scope);
        const lineBox = el("section", "cash-checkout-lines");
        for (const i of quote.items) {
            if (units(i.remaining_quantity, true) === 0n) continue;
            const input = field(lineBox, {
                key: "qty-" + i.id,
                label: i.product_name + " · Pendiente " + i.remaining_quantity,
                value: i.remaining_quantity,
                hint: ""
            });
            input.inputMode = "decimal";
            input.dataset.lineId = i.id;
            on(input, "input", () => updatePlan(true));
            rows.push({
                line: i,
                input: input
            });
        }
        m.fieldset.append(lineBox);
        const planBox = el("section", "cash-plan");
        planBox.id = "cash-checkout-plan";
        m.fieldset.append(planBox);
        const paymentBox = el("section", "cash-payments");
        paymentBox.append(el("h3", "", "Medios de pago"));
        const addPayment = button("Añadir medio de pago");
        addPayment.id = "cash-add-payment";
        m.fieldset.append(paymentBox, addPayment);
        function addRow() {
            if (payments.length >= 20) return;
            if (!methods.length) fail("Activa al menos un medio de pago en Configuración.");
            const row = el("section", "cash-payment"), index = uuid(), method = field(row, {
                key: "method-" + index,
                label: "Medio",
                options: methods.map(k => [ k, METHODS[k] ])
            }), amount = field(row, {
                key: "amount-" + index,
                label: "Importe de la cuenta en euros",
                value: payments.length ? "0" : euros(plan?.total_cents || 0),
                required: true
            }), tip = field(row, {
                key: "tip-" + index,
                label: "Propina en euros",
                value: "0",
                required: true
            }), tendered = field(row, {
                key: "tendered-" + index,
                label: "Efectivo entregado en euros",
                value: euros(plan?.total_cents || 0)
            }), reference = field(row, {
                key: "reference-" + index,
                label: "Referencia de tarjeta / Bizum (opcional)",
                maxLength: 120
            }), change = el("p", "cash-change"), remove = button("Quitar pago");
            row.append(change, remove);
            const entry = {
                row: row,
                method: method,
                amount: amount,
                tip: tip,
                tendered: tendered,
                reference: reference,
                change: change
            };
            payments.push(entry);
            paymentBox.append(row);
            function update() {
                tendered.closest("label").hidden = method.value !== "cash";
                try {
                    const a = parseCashAmount(amount.value), t = parseCashAmount(tip.value), given = parseCashAmount(tendered.value);
                    change.textContent = method.value === "cash" ? "Cambio: " + money(given - a - t) : "Comprueba el abono en el terminal o banco.";
                } catch {
                    change.textContent = "Revisa los importes.";
                }
            }
            on(remove, "click", () => {
                payments.splice(payments.indexOf(entry), 1);
                row.remove();
            });
            for (const input of [ method, amount, tip, tendered ]) on(input, "input", update);
            entry.update = update;
            update();
            return entry;
        }
        function selection() {
            return selectionMode === "all" ? null : rows.map(({line: line, input: input}) => ({
                order_item_id: line.id,
                quantity: input.value.trim() || "0"
            })).filter(i => units(i.quantity, true) > 0n);
        }
        function updatePlan(resetPayment = false) {
            for (const r of rows) r.input.readOnly = selectionMode === "all";
            try {
                plan = buildCheckoutPlan(captured.quote, selection());
                planBox.replaceChildren(el("p", "", "Base: " + money(plan.net_cents) + " · IVA: " + money(plan.tax_cents)), el("strong", "", "A cobrar ahora: " + money(plan.total_cents)));
                if (resetPayment && payments.length === 1) {
                    const p = payments[0];
                    p.amount.value = euros(plan.total_cents);
                    p.tendered.value = euros(plan.total_cents);
                    p.update();
                }
            } catch (e) {
                plan = null;
                planBox.replaceChildren(el("p", "", e.message));
            }
        }
        updatePlan();
        addRow();
        on(addPayment, "click", () => {
            try {
                addRow();
            } catch (e) {
                m.error.textContent = e.message;
            }
        });
        const docs = el("section", "cash-radio-group");
        docs.setAttribute("role", "radiogroup");
        docs.setAttribute("aria-label", "Documento de prueba");
        let documentType = snapshot.preferences.default_document_type === "invoice" ? "invoice" : "simplified";
        for (const [v, label] of [ [ "simplified", "Ticket simplificado DEMO" ], [ "invoice", "Factura completa DEMO" ] ]) {
            const wrap = el("label"), r = el("input");
            r.type = "radio";
            r.name = "document-type";
            r.value = v;
            r.checked = v === documentType;
            on(r, "change", () => {
                documentType = v;
                customerBox.hidden = v !== "invoice";
            });
            wrap.append(r, document.createTextNode(label));
            docs.append(wrap);
        }
        m.fieldset.append(docs);
        const customerBox = el("section", "cash-customer"), customer = {};
        for (const [key, label] of [ [ "name", "Nombre o razón social" ], [ "tax_id", "NIF del cliente" ], [ "address", "Dirección del cliente" ], [ "email", "Correo (opcional)" ] ]) customer[key] = field(customerBox, {
            key: "customer-" + key,
            label: label,
            maxLength: key === "address" ? 500 : 150
        });
        customerBox.hidden = documentType !== "invoice";
        m.fieldset.append(customerBox);
        m.submit(async () => {
            updatePlan();
            if (!plan) fail("Revisa las cantidades de la selección.");
            const values = [];
            for (const row of payments) {
                const a = parseCashAmount(row.amount.value), t = parseCashAmount(row.tip.value);
                if (plan.total_cents === 0 && a === 0 && t === 0) continue;
                const value = {
                    method: row.method.value,
                    amount_cents: a,
                    tip_cents: t,
                    external_reference: row.reference.value
                };
                if (value.method === "cash") value.tendered_cents = parseCashAmount(row.tendered.value);
                values.push(value);
            }
            if (values.reduce((sum, p) => sum + p.amount_cents, 0) !== plan.total_cents) fail("Los importes de los pagos deben sumar " + money(plan.total_cents) + ". Las propinas se indican aparte.");
            const p = {
                order_id: captured.quote.order.id,
                expected_version: version(captured.quote.order.version),
                cash_session_id: captured.sessionId,
                items: checkoutItems(captured.quote, selection()),
                payments: values,
                document_type: documentType,
                customer: documentType === "invoice" ? Object.fromEntries(Object.entries(customer).map(([k, i]) => [ k, i.value ])) : {}
            };
            validate("checkout", p);
            const descriptions = values.map(v => METHODS[v.method] + ": " + money(v.amount_cents) + (v.tip_cents ? " + propina " + money(v.tip_cents) : "") + (v.method === "cash" ? " · Cambio " + money(v.tendered_cents - v.amount_cents - v.tip_cents) : ""));
            if (!await confirmAction({
                title: "Registrar cobro DEMO",
                message: "Comanda: " + orderName(captured.quote.order) + "\nTotal de esta selección: " + money(plan.total_cents) + "\n" + descriptions.join("\n") + "\nSe guardará la venta y se descontará stock. Confirma los pagos de tarjeta/Bizum en el terminal o banco.",
                confirmLabel: "Registrar cobro DEMO"
            })) fail("Cobro cancelado.");
            await run("checkout", p);
        });
        m.show();
    }
    on(create, "click", () => form("Nueva caja", [ {
        key: "name",
        label: "Nombre de la caja",
        required: true,
        maxLength: 80
    } ], v => run("register.save", {
        id: uuid(),
        data: {
            name: v.name.trim(),
            active: true
        }
    })));
    on(open, "click", () => {
        const available = snapshot?.registers.filter(r => r.active && !snapshot.sessions.some(s => s.register_id === r.id && !s.closed_at)) || [];
        if (!available.length) {
            tell("No hay cajas activas sin jornada abierta. Selecciona la jornada existente o crea otra caja con el administrador.");
            return;
        }
        form("Abrir jornada", [ {
            key: "register_id",
            label: "Caja",
            options: available.map(r => [ r.id, r.name ])
        }, {
            key: "business_date",
            label: "Fecha de negocio",
            type: "date",
            value: businessDay(),
            required: true
        }, {
            key: "opening",
            label: "Fondo inicial en efectivo (euros)",
            value: "0",
            required: true,
            hint: ""
        } ], v => run("cash.open", {
            id: uuid(),
            register_id: v.register_id,
            business_date: v.business_date,
            opening_cash_cents: parseCashAmount(v.opening)
        }));
    });
    on(reload, "click", () => void refresh());
    on(filters, "submit", e => {
        e.preventDefault();
        try {
            date(from.value);
            date(to.value);
            if (from.value > to.value || (Date.parse(to.value) - Date.parse(from.value)) / 864e5 > 366) fail("Selecciona un intervalo de hasta 366 días.");
            currentFrom = from.value;
            currentTo = to.value;
            generation++;
            stale = true;
            controls();
            void refresh();
        } catch (error) {
            tell(error.message);
        }
    });
    on(retry, "click", async () => {
        if (busy || !pending) return;
        busy = true;
        generation++;
        controls();
        let error;
        try {
            const result = await retryPendingCashOperation();
            if (alive()) {
                if (result.sale) lastResult = result; else if (result.session) selected = result.session.id;
            }
        } catch (e) {
            error = e;
        } finally {
            if (alive()) {
                busy = false;
                generation++;
                stale = true;
                try {
                    pending = await getPendingCashOperation();
                } catch {
                    stale = true;
                }
                await refresh();
                controls();
                if (error) tell(error.message);
            }
        }
    });
    const watcher = watchCash(() => void refresh(), {
        onStatus: status => {
            if (alive()) sync.textContent = status === "SUBSCRIBED" ? "Sincronizado" : "Reconectando · consulta de respaldo cada 30 segundos";
        }
    });
    try {
        broadcast = new BroadcastChannel("swp-cash:" + c.prefix);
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
        lastResult = null;
    }
    controls();
    void refresh();
    return {
        dispose: dispose
    };
}
