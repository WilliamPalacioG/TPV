import * as auth from "./auth.js";

import * as db from "./db.js";

import { getLocalDeviceId } from "./devices.js";

import { parseCashAmount, buildCheckoutPlan, getPendingCashOperation } from "./cash.js";

import { ticketDateWindow } from "./tickets.js";

import { confirmAction } from "./ui.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const METHODS = {
    cash: "Efectivo",
    card: "Tarjeta",
    bizum: "Bizum"
};

const META = "id,business_id,order_id,cash_session_id,kind,original_sale_id,reason,currency,net_cents,tax_cents,total_cents,discount_cents,created_at";

let databasePromise;

export class SalesError extends Error {
    constructor(message, code = "SALES_ERROR") {
        super(message);
        this.name = "SalesError";
        this.code = code;
    }
}

function fail(message, code = "INVALID_DATA") {
    throw new SalesError(message, code);
}

function context(refund = false) {
    auth.requirePermission("sales.read");
    auth.requirePermission("business.read");
    if (refund) {
        auth.requirePermission("payments.refund");
        auth.requirePermission("documents.issue");
        auth.requirePermission("cash.read");
    }
    const s = auth.getAuthState(), prefix = db.getConnectionInfo().host + ":" + s.business.id;
    return {
        businessId: s.business.id,
        actorId: s.user.id,
        prefix: prefix,
        key: prefix + ":" + s.user.id,
        refund: refund
    };
}

function check(c) {
    if (context(c.refund).key !== c.key) fail("La sesión o el negocio han cambiado.", "CONTEXT_CHANGED");
}

function freeze(o) {
    if (o && typeof o === "object" && !Object.isFrozen(o)) {
        Object.values(o).forEach(freeze);
        Object.freeze(o);
    }
    return o;
}

function cents(v) {
    if (!Number.isSafeInteger(v) || v < 0 || v > 99999999999999) fail("Importe histórico no válido.", "INVALID_RESPONSE");
    return v;
}

function units(v, zero = false) {
    const s = String(v).replace(",", ".");
    if (!/^(?:0|[1-9][0-9]{0,8})(\.[0-9]{1,3})?$/.test(s)) fail("Cantidad no válida (máximo tres decimales).");
    const [a, b = ""] = s.split("."), q = BigInt(a) * 1000n + BigInt(b.padEnd(3, "0"));
    if (!zero && !q) fail("La cantidad debe ser positiva.");
    return q;
}

function quantity(q) {
    return (q / 1000n).toString() + (q % 1000n ? "." + String(q % 1000n).padStart(3, "0").replace(/0+$/, "") : "");
}

function text(v, max, required = false) {
    if (typeof v !== "string" || v.length > max || v.includes("\0") || required && !v.trim()) fail("Revisa el texto (máximo " + max + " caracteres).");
}

function keys(p, allowed) {
    if (!p || typeof p !== "object" || Array.isArray(p) || Object.keys(p).some(k => !allowed.includes(k))) fail("Campos de devolución no válidos.");
}

function row(r, c) {
    if (!r || !UUID.test(r.id) || r.business_id !== c.businessId) fail("Respuesta de venta no válida.", "INVALID_RESPONSE");
    return r;
}

function saleOf(s, c) {
    row(s, c);
    if (![ "sale", "refund" ].includes(s.kind) || s.currency !== "EUR" || !Number.isFinite(Date.parse(s.created_at)) || cents(s.net_cents) + cents(s.tax_cents) !== cents(s.total_cents)) fail("Venta histórica no válida.", "INVALID_RESPONSE");
    cents(s.discount_cents);
    if (s.kind === "refund" && !UUID.test(s.original_sale_id)) fail("Falta la venta original.", "INVALID_RESPONSE");
    return s;
}

async function rows(table, c, {columns: columns = "*", signal: signal, filter: filter = q => q} = {}) {
    const client = await db.getClient(), out = [];
    check(c);
    let last;
    for (;;) {
        let q = client.from(table).select(columns).eq("business_id", c.businessId).order("id").limit(500);
        if (last) q = q.gt("id", last);
        q = filter(q);
        if (signal) q = q.abortSignal(signal);
        const {data: data, error: error} = await q;
        check(c);
        if (error || !Array.isArray(data)) fail("No se pudo consultar " + table + ". Pulsa Actualizar.", "READ_FAILED");
        if (!data.length) break;
        data.forEach(r => row(r, c));
        const next = data.at(-1).id;
        if (last && next <= last) fail("La paginación no avanza.", "INVALID_RESPONSE");
        out.push(...data);
        last = next;
    }
    return out;
}

export async function listSales({from: from, to: to, signal: signal} = {}) {
    const c = context(), window = ticketDateWindow(from, to), data = await rows("tpv_sales", c, {
        columns: META,
        signal: signal,
        filter: q => q.gte("created_at", window.start).lt("created_at", window.end)
    });
    check(c);
    return freeze(data.map(s => saleOf(s, c)).sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || a.id.localeCompare(b.id)));
}

export async function loadSale(id, {signal: signal} = {}) {
    if (!UUID.test(id)) fail("Venta no válida.");
    const c = context(), found = await rows("tpv_sales", c, {
        signal: signal,
        filter: q => q.eq("id", id)
    });
    if (found.length !== 1) fail("La venta no está disponible.", "NOT_FOUND");
    const sale = saleOf(found[0], c);
    const [items, payments, taxes, refunds] = await Promise.all([ rows("tpv_sale_items", c, {
        signal: signal,
        filter: q => q.eq("sale_id", id)
    }), rows("tpv_payments", c, {
        signal: signal,
        filter: q => q.eq("sale_id", id)
    }), readTaxes(id, c, signal), sale.kind === "sale" ? rows("tpv_sales", c, {
        signal: signal,
        filter: q => q.eq("original_sale_id", id)
    }) : [] ]);
    if (!items.length || items.some(i => i.sale_id !== id || typeof i.product_name !== "string" || typeof i.notes !== "string" || cents(i.net_cents) + cents(i.tax_cents) !== cents(i.total_cents))) fail("Líneas de venta incoherentes.", "INVALID_RESPONSE");
    items.forEach(i => {
        units(i.quantity);
        cents(i.discount_cents);
    });
    const sum = (rs, k) => rs.reduce((n, r) => n + BigInt(cents(r[k])), 0n);
    if (sum(items, "net_cents") !== BigInt(sale.net_cents) || sum(items, "tax_cents") !== BigInt(sale.tax_cents) || sum(items, "discount_cents") !== BigInt(sale.discount_cents) || sum(payments, "amount_cents") !== BigInt(sale.total_cents) || payments.some(p => p.sale_id !== id || !METHODS[p.method] || p.kind !== (sale.kind === "sale" ? "collection" : "refund"))) fail("Los importes históricos no coinciden.", "INVALID_RESPONSE");
    const returned = [];
    if (sale.kind === "sale") for (let n = 0; n < items.length; n += 100) {
        const ids = items.slice(n, n + 100).map(i => i.id);
        returned.push(...await rows("tpv_sale_items", c, {
            signal: signal,
            filter: q => q.in("original_sale_item_id", ids)
        }));
    }
    const groups = new Map;
    for (const t of taxes) {
        const key = String(Number(t.tax_rate));
        if (groups.has(key) || t.sale_id !== id) fail("Desglose de IVA incoherente.", "INVALID_RESPONSE");
        groups.set(key, t);
    }
    const itemRates = new Set(items.map(i => String(Number(i.tax_rate))));
    if (itemRates.size !== groups.size || [ ...itemRates ].some(k => {
        const group = groups.get(k), lines = items.filter(i => String(Number(i.tax_rate)) === k);
        return !group || sum(lines, "net_cents") !== BigInt(cents(group.net_cents)) || sum(lines, "tax_cents") !== BigInt(cents(group.tax_cents));
    })) fail("El IVA histórico no coincide.", "INVALID_RESPONSE");
    const refundIds = new Set(refunds.map(r => saleOf(r, c).id));
    if (returned.some(r => !refundIds.has(r.sale_id))) fail("Devoluciones históricas incoherentes. Actualiza la venta.", "READ_CHANGED");
    const detail = {
        sale: sale,
        items: items,
        payments: payments,
        taxes: taxes,
        refunds: refunds,
        returned: returned
    };
    if (sale.kind === "sale") refundBalances(detail);
    check(c);
    return freeze(detail);
}

async function readTaxes(id, c, signal) {
    const client = await db.getClient(), out = [];
    check(c);
    let last;
    for (;;) {
        let q = client.from("tpv_sale_taxes").select("*").eq("business_id", c.businessId).eq("sale_id", id).order("tax_rate").limit(500);
        if (last !== undefined) q = q.gt("tax_rate", last);
        if (signal) q = q.abortSignal(signal);
        const {data: data, error: error} = await q;
        check(c);
        if (error || !Array.isArray(data)) fail("No se pudo consultar el IVA.", "READ_FAILED");
        if (!data.length) break;
        for (const t of data) if (t.business_id !== c.businessId || t.sale_id !== id || !Number.isFinite(Number(t.tax_rate)) || Number(t.tax_rate) < 0 || Number(t.tax_rate) > 100) fail("IVA no válido.", "INVALID_RESPONSE");
        const next = Number(data.at(-1).tax_rate);
        if (last !== undefined && next <= last) fail("La consulta de IVA no avanza.");
        out.push(...data);
        last = next;
    }
    return out;
}

export function refundBalances(detail) {
    if (detail?.sale?.kind !== "sale" || !Array.isArray(detail.items) || !Array.isArray(detail.returned)) fail("Selecciona una venta original.");
    return detail.items.map(i => {
        let qty = 0n, net = 0, tax = 0, discount = 0;
        for (const r of detail.returned.filter(r => r.original_sale_item_id === i.id)) {
            qty += units(r.quantity);
            net += cents(r.net_cents);
            tax += cents(r.tax_cents);
            discount += cents(r.discount_cents);
        }
        const full = units(i.quantity);
        if (qty > full || net > cents(i.net_cents) || tax > cents(i.tax_cents) || discount > cents(i.discount_cents)) fail("La devolución histórica supera lo vendido.", "INVALID_RESPONSE");
        return {
            ...i,
            paid_quantity: quantity(qty),
            remaining_quantity: quantity(full - qty),
            paid_net_cents: net,
            paid_tax_cents: tax,
            paid_discount_cents: discount
        };
    });
}

export function refundState(detail) {
    return JSON.stringify(refundBalances(detail).map(i => [ i.id, i.paid_quantity, i.paid_net_cents, i.paid_tax_cents, i.paid_discount_cents ]).sort((a, b) => a[0].localeCompare(b[0])));
}

export function buildRefundPlan(detail, selection = null) {
    const balances = refundBalances(detail);
    if (!balances.some(i => units(i.remaining_quantity, true) > 0n)) fail("Esta venta ya está devuelta por completo.", "FULLY_REFUNDED");
    const mapped = selection === null ? null : selection.map(i => {
        keys(i, [ "sale_item_id", "quantity" ]);
        return {
            order_item_id: i.sale_item_id,
            quantity: i.quantity
        };
    }), plan = buildCheckoutPlan({
        items: balances
    }, mapped);
    return {
        ...plan,
        items: plan.items.map(({order_item_id: order_item_id, ...rest}) => ({
            sale_item_id: order_item_id,
            ...rest
        }))
    };
}

export async function loadRefundOptions() {
    const c = context(true), client = await db.getClient();
    check(c);
    const [sessions, registers, prefs] = await Promise.all([ rows("tpv_cash_sessions", c, {
        filter: q => q.is("closed_at", null)
    }), rows("tpv_cash_registers", c), client.from("tpv_businesses").select("id,enabled_payment_methods").eq("id", c.businessId).single() ]);
    check(c);
    if (prefs.error || prefs.data?.id !== c.businessId || !Array.isArray(prefs.data.enabled_payment_methods) || prefs.data.enabled_payment_methods.some(m => !METHODS[m])) fail("No se pudieron consultar los medios de devolución.", "READ_FAILED");
    return {
        sessions: sessions.filter(s => registers.some(r => r.id === s.register_id && r.active)),
        registers: registers,
        methods: prefs.data.enabled_payment_methods
    };
}

function validate(p) {
    keys(p, [ "sale_id", "cash_session_id", "items", "payments", "reason", "restock" ]);
    if (!UUID.test(p.sale_id) || !UUID.test(p.cash_session_id) || typeof p.restock !== "boolean") fail("Venta, jornada o reposición no válidas.");
    text(p.reason, 500, true);
    if (!Array.isArray(p.items) || !p.items.length || p.items.length > 500) fail("Selecciona cantidades para devolver.");
    const ids = new Set;
    for (const i of p.items) {
        keys(i, [ "sale_item_id", "quantity" ]);
        if (!UUID.test(i.sale_item_id) || ids.has(i.sale_item_id)) fail("Línea repetida o no válida.");
        ids.add(i.sale_item_id);
        units(i.quantity);
    }
    if (!Array.isArray(p.payments) || p.payments.length > 20) fail("Máximo veinte reembolsos por operación.");
    for (const pay of p.payments) {
        keys(pay, [ "method", "amount_cents", "tip_cents", "external_reference" ]);
        if (!METHODS[pay.method] || !cents(pay.amount_cents) || pay.amount_cents > 999999999999 || pay.tip_cents !== 0) fail("Medio o importe de reembolso no válido. Las propinas no se devuelven aquí.");
        text(pay.external_reference, 120);
    }
}

function openDatabase() {
    if (!databasePromise) databasePromise = new Promise((resolve, reject) => {
        let r, failed = false;
        const error = () => {
            failed = true;
            reject(new SalesError("Permite el almacenamiento del sitio antes de devolver.", "STORAGE"));
        };
        try {
            r = indexedDB.open("swp-tpv-refunds-v1", 1);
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
        tx.onabort = () => reject(failure || new SalesError("No se pudo conservar la devolución.", "STORAGE"));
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
        const channel = new BroadcastChannel("swp-refunds:" + c.prefix);
        channel.postMessage("changed");
        channel.close();
    } catch {}
}

function pendingOf(p, c) {
    if (!p) return null;
    if (p.key !== c.key || p.actorId !== c.actorId || p.businessId !== c.businessId || !UUID.test(p.operationId) || !UUID.test(p.deviceId) || p.command !== "refund" || typeof p.uncertain !== "boolean" || !Number.isFinite(Date.parse(p.clientCreatedAt))) fail("La devolución pendiente no es válida.", "INVALID_PENDING");
    validate(p.payload);
    return p;
}

async function editPending(c, id, edit) {
    await journal(c, old => old?.operationId === id ? edit(old) : old);
    ping(c);
}

export async function getPendingRefundOperation() {
    const c = context(), p = pendingOf(await journal(c), c);
    check(c);
    return p ? structuredClone(p) : null;
}

async function send(c, p) {
    check(c);
    pendingOf(p, c);
    let received = false;
    try {
        const response = await db.executeOperation({
            ...p,
            expectedActorId: c.actorId
        });
        received = true;
        const data = response.data;
        if (response.command !== "refund" || !UUID.test(data?.id) || data.sale?.id !== data.id || data.sale.business_id !== c.businessId || data.sale.kind !== "refund" || data.sale.original_sale_id !== p.payload.sale_id || data.document?.content_snapshot?.environment !== "test") fail("El resultado no se pudo confirmar. Reintenta la misma devolución.", "UNCONFIRMED");
        await editPending(c, p.operationId, () => null);
        check(c);
        return data;
    } catch (error) {
        if ([ "P0001", "23503", "23505", "23514", "CONFLICTO_VERSION", "22P02", "22003" ].includes(error.code) || error.code === "22023" && !String(error.message).includes("OPERATION_ID_REUTILIZADA")) await editPending(c, p.operationId, () => null); else if (error.outcomeUnknown || received || [ "STORAGE", "UNCONFIRMED" ].includes(error.code)) await editPending(c, p.operationId, old => ({
            ...old,
            uncertain: true
        })); else await editPending(c, p.operationId, old => old.uncertain ? old : null);
        throw error;
    }
}

export async function executeRefund(payload, {expectedState: expectedState} = {}) {
    const c = context(true), clean = structuredClone(payload);
    validate(clean);
    if (typeof expectedState !== "string") fail("Abre de nuevo la venta para verificar lo ya devuelto.");
    if (await getPendingCashOperation()) fail("Resuelve primero la operación pendiente de Caja.", "PENDING_CASH");
    const current = await loadSale(clean.sale_id);
    check(c);
    if (refundState(current) !== expectedState) fail("Otro equipo ha registrado una devolución. Actualiza la venta y revisa las cantidades.", "REFUND_CHANGED");
    const plan = buildRefundPlan(current, clean.items);
    if (clean.payments.reduce((n, p) => n + p.amount_cents, 0) !== plan.total_cents) fail("Los reembolsos deben sumar " + money(plan.total_cents) + ".");
    const deviceId = await getLocalDeviceId();
    check(c);
    if (!deviceId) fail("Registra este navegador en Equipos antes de devolver.", "DEVICE_REQUIRED");
    const p = {
        key: c.key,
        actorId: c.actorId,
        businessId: c.businessId,
        deviceId: deviceId,
        operationId: crypto.randomUUID(),
        command: "refund",
        payload: clean,
        clientCreatedAt: (new Date).toISOString(),
        uncertain: false
    };
    await journal(c, old => {
        if (old) fail("Resuelve primero la devolución pendiente.", "PENDING_OPERATION");
        return p;
    });
    ping(c);
    return send(c, p);
}

export async function retryPendingRefundOperation() {
    const c = context(true), p = pendingOf(await journal(c), c);
    if (!p) fail("No hay devoluciones pendientes.", "NO_PENDING");
    return send(c, p);
}

export function watchSales(refresh) {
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
        channel = client.channel("sales:" + c.businessId + ":" + crypto.randomUUID());
        channel.on("postgres_changes", {
            event: "INSERT",
            schema: "public",
            table: "tpv_sales",
            filter: "business_id=eq." + c.businessId
        }, () => {
            clearTimeout(timer);
            timer = setTimeout(invoke, 250);
        });
        channel.subscribe(s => {
            if (!disposed && s === "SUBSCRIBED") invoke();
        });
    })().catch(() => {});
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

function el(tag, cls = "", v = null) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (v !== null) e.textContent = String(v);
    return e;
}

function button(label, primary = false) {
    const b = el("button", "swp-button" + (primary ? "" : " swp-button-secondary"), label);
    b.type = "button";
    return b;
}

function money(v) {
    if (typeof v === "bigint") {
        const negative = v < 0n, a = negative ? -v : v;
        return (negative ? "-" : "") + new Intl.NumberFormat("es-ES").format(a / 100n) + "," + String(a % 100n).padStart(2, "0") + " €";
    }
    return new Intl.NumberFormat("es-ES", {
        style: "currency",
        currency: "EUR"
    }).format(v / 100);
}

function euros(v) {
    return (v / 100).toFixed(2);
}

function issued(v) {
    return new Intl.DateTimeFormat("es-ES", {
        timeZone: "Europe/Madrid",
        dateStyle: "short",
        timeStyle: "short"
    }).format(new Date(v));
}

export function mountSales(container) {
    const c = context(), events = new AbortController;
    let disposed = false, data = null, detail = null, selected = null, stale = true, busy = false, pending = null, loading = null, again = false, generation = 0, page = 0, dialog = null, broadcast, stopAuth, lastResult = null;
    const root = el("div", "sales-page"), header = el("header", "app-page-heading");
    header.append(el("p", "swp-eyebrow", "CONSULTA Y CORRECCIONES"));
    const h = el("h1", "", "Historial de ventas");
    h.id = "view-title";
    h.tabIndex = -1;
    header.append(h, el("p", "app-lead", ""));
    const notice = el("section", "swp-card sales-demo");
    notice.append(el("strong", "", "ENTORNO DEMO · Documentos sin validez fiscal"), el("p", "", "Una devolución confirmada guarda el reembolso y afecta al arqueo de la jornada elegida. No realiza transferencias bancarias."));
    const filters = el("form", "sales-filters"), from = el("input"), to = el("input"), type = el("select"), search = el("input"), apply = button("Consultar fechas"), reload = button("Actualizar");
    from.type = to.type = "date";
    to.value = new Intl.DateTimeFormat("sv-SE", {
        timeZone: "Europe/Madrid",
        year: "numeric",
        month: "2-digit",
        day: "2-digit"
    }).format(new Date);
    from.value = new Date(Date.parse(to.value + "T00:00:00Z") - 30 * 864e5).toISOString().slice(0, 10);
    let range = {
        from: from.value,
        to: to.value
    };
    from.id = "sales-from";
    to.id = "sales-to";
    search.id = "sales-search";
    search.type = "search";
    type.id = "sales-type";
    for (const [v, t] of [ [ "", "Ventas y devoluciones" ], [ "sale", "Ventas" ], [ "refund", "Devoluciones" ] ]) {
        const o = el("option", "", t);
        o.value = v;
        type.append(o);
    }
    for (const [label, input] of [ [ "Desde (registro en Madrid)", from ], [ "Hasta", to ], [ "Tipo", type ], [ "Buscar ID de venta, comanda o motivo", search ] ]) {
        const wrap = el("label", "sales-field", label);
        wrap.append(input);
        filters.append(wrap);
    }
    apply.type = "submit";
    reload.id = "sales-reload";
    filters.append(apply, reload);
    const feedback = el("p", "sales-message", "Consultando historial…");
    feedback.id = "sales-feedback";
    feedback.setAttribute("role", "status");
    const pendingPanel = el("section", "swp-card sales-pending"), retry = button("Reintentar la misma devolución", true);
    pendingPanel.id = "sales-pending";
    retry.id = "sales-retry";
    pendingPanel.hidden = true;
    pendingPanel.append(el("h2", "", "Devolución pendiente de confirmar"), el("p", "", "No repitas el reintegro manual. Reintenta con el identificador original para conocer el resultado."), retry);
    const metrics = el("section", "sales-metrics"), grid = el("div", "sales-grid"), aside = el("section", "swp-card"), list = el("div", "sales-list"), work = el("section", "sales-work");
    metrics.id = "sales-metrics";
    list.id = "sales-list";
    work.id = "sales-detail";
    aside.append(el("h2", "", "Operaciones"), list);
    grid.append(aside, work);
    root.append(header, notice, filters, feedback, pendingPanel, metrics, grid);
    container.replaceChildren(root);
    const on = (e, t, f) => e.addEventListener(t, f);
    function alive() {
        if (disposed) return false;
        try {
            check(c);
            return true;
        } catch {
            return false;
        }
    }
    function allowed() {
        return [ "payments.refund", "documents.issue", "cash.read" ].every(p => auth.can(p));
    }
    function tell(v) {
        if (alive()) feedback.textContent = v;
    }
    function controls() {
        for (const b of work.querySelectorAll("[data-refund]")) b.disabled = busy || stale || !!pending;
        retry.disabled = busy || !pending || !allowed();
        pendingPanel.hidden = !pending;
        apply.disabled = reload.disabled = busy;
    }
    function filtered() {
        const q = search.value.trim().toLocaleLowerCase("es-ES");
        return (data || []).filter(s => (!type.value || s.kind === type.value) && (!q || [ s.id, s.order_id, s.original_sale_id, s.reason, s.cash_session_id ].some(v => String(v || "").toLocaleLowerCase("es-ES").includes(q))));
    }
    function renderList() {
        list.replaceChildren();
        if (!data) return;
        const rows = filtered(), max = Math.max(0, Math.ceil(rows.length / 24) - 1);
        page = Math.min(page, max);
        for (const s of rows.slice(page * 24, page * 24 + 24)) {
            const b = button((s.kind === "refund" ? "Devolución −" : "Venta ") + money(s.total_cents));
            b.dataset.saleId = s.id;
            b.setAttribute("aria-pressed", String(selected === s.id));
            b.append(el("small", "", issued(s.created_at) + " · " + s.id.slice(0, 8)));
            on(b, "click", () => {
                if (busy) return;
                selected = s.id;
                detail = null;
                stale = true;
                renderList();
                renderDetail();
                void refresh();
            });
            list.append(b);
        }
        if (!rows.length) list.append(el("p", "", "No hay operaciones que coincidan. Revisa las fechas y filtros."));
        const pager = el("div", "swp-actions"), prev = button("Anterior"), next = button("Siguiente");
        prev.disabled = page === 0;
        next.disabled = page === max;
        on(prev, "click", () => {
            page--;
            renderList();
        });
        on(next, "click", () => {
            page++;
            renderList();
        });
        pager.append(prev, el("span", "app-small", rows.length + " operaciones · Página " + (page + 1)), next);
        list.append(pager);
    }
    function renderMetrics() {
        metrics.replaceChildren();
        if (!data) return;
        const gross = data.filter(s => s.kind === "sale").reduce((n, s) => n + BigInt(s.total_cents), 0n), refunds = data.filter(s => s.kind === "refund").reduce((n, s) => n + BigInt(s.total_cents), 0n);
        for (const [label, v] of [ [ "Ventas del intervalo", gross ], [ "Devoluciones del intervalo", refunds ], [ "Neto del intervalo", gross - refunds ] ]) {
            const card = el("div", "swp-card");
            card.append(el("p", "", label), el("strong", "", money(v)));
            metrics.append(card);
        }
        metrics.append(el("p", "app-small", "Totales de todas las operaciones del intervalo, sin propinas. Los filtros de tipo y texto solo cambian la lista."));
    }
    function linkSale(id, label) {
        const b = button(label);
        on(b, "click", async () => {
            if (busy) return;
            selected = id;
            stale = true;
            detail = null;
            renderDetail();
            try {
                const result = await loadSale(id, {
                    signal: events.signal
                });
                if (alive() && selected === id) {
                    detail = result;
                    stale = false;
                    renderDetail();
                    controls();
                    tell("Operación consultada por enlace, aunque esté fuera del intervalo.");
                }
            } catch (e) {
                if (alive()) tell(e.message);
            }
        });
        return b;
    }
    function renderDetail() {
        work.replaceChildren();
        if (!detail) {
            work.append(el("p", "swp-card", selected ? "Consultando operación…" : "Selecciona una operación del historial."));
            return;
        }
        const s = detail.sale, card = el("section", "swp-card");
        card.append(el("h2", "", s.kind === "refund" ? "Devolución registrada" : "Venta registrada"), el("p", "sales-notes", "ID: " + s.id), el("p", "", issued(s.created_at) + " · " + s.currency), el("p", "sales-notes", "Jornada: " + s.cash_session_id));
        if (s.order_id) card.append(el("p", "sales-notes", "Comanda: " + s.order_id));
        if (s.reason) card.append(el("p", "sales-notes", "Motivo: " + s.reason));
        if (s.kind === "refund") card.append(linkSale(s.original_sale_id, "Ver venta original"));
        card.append(el("p", "", "Base: " + money(s.net_cents) + " · IVA: " + money(s.tax_cents)), el("strong", "sales-total", (s.kind === "refund" ? "Reembolso: " : "Total: ") + money(s.total_cents)));
        if (s.discount_cents) card.append(el("p", "", "Descuento original aplicado: " + money(s.discount_cents)));
        if (auth.can("documents.read")) {
            const a = el("a", "swp-text-link", "Ir a Tickets para consultar el documento / PDF");
            a.href = "#tickets";
            card.append(a, el("p", "app-small", "Busca por el ID de esta operación. Las devoluciones generan una rectificativa DEMO."));
        }
        if (s.kind === "sale" && allowed()) {
            const b = button("Registrar devolución", true);
            b.id = "sales-refund";
            b.dataset.refund = "";
            on(b, "click", () => {
                if (!b.disabled) void openRefund().catch(e => tell(e.message));
            });
            card.append(b);
        }
        work.append(card);
        const lines = el("section", "swp-card");
        lines.append(el("h2", "", "Productos"));
        const balances = s.kind === "sale" ? refundBalances(detail) : [];
        for (const i of detail.items) {
            const r = el("article", "sales-line");
            r.append(el("h3", "", i.quantity + " × " + i.product_name), el("p", "", money(i.total_cents) + " · Base " + money(i.net_cents) + " · IVA " + money(i.tax_cents)));
            if (i.notes) r.append(el("p", "sales-notes", i.notes));
            const balance = balances.find(b => b.id === i.id);
            if (balance) r.append(el("p", "", "Devuelto: " + balance.paid_quantity + " · Disponible para devolver: " + balance.remaining_quantity));
            lines.append(r);
        }
        work.append(lines);
        const pays = el("section", "swp-card");
        pays.append(el("h2", "", s.kind === "refund" ? "Reembolsos" : "Pagos originales"));
        for (const p of detail.payments) {
            pays.append(el("p", "", METHODS[p.method] + ": " + money(p.amount_cents) + (p.tip_cents ? " · Propina " + money(p.tip_cents) : "")));
            if (p.method === "cash" && p.kind === "collection") pays.append(el("p", "", "Entregado " + money(p.tendered_cents) + " · Cambio " + money(p.change_cents)));
            if (p.external_reference) pays.append(el("p", "sales-notes", "Referencia: " + p.external_reference));
        }
        if (!detail.payments.length) pays.append(el("p", "", "Sin pagos: total cero."));
        work.append(pays);
        if (s.kind === "sale") {
            const history = el("section", "swp-card");
            history.append(el("h2", "", "Devoluciones de esta venta"));
            for (const r of detail.refunds) history.append(linkSale(r.id, issued(r.created_at) + " · " + money(r.total_cents) + " · " + (r.reason || "")));
            if (!detail.refunds.length) history.append(el("p", "", "No hay devoluciones registradas."));
            work.append(history);
        }
        if (lastResult) {
            const result = el("section", "swp-card sales-result");
            result.id = "sales-last-result";
            result.append(el("h2", "", "Devolución confirmada"), el("p", "", "Reembolso " + money(lastResult.sale.total_cents)), el("p", "sales-notes", "ID: " + lastResult.id), el("p", "", "Rectificativa DEMO sin validez fiscal guardada."));
            work.append(result);
        }
        controls();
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
                    const epoch = generation, records = await listSales({
                        ...range,
                        signal: events.signal
                    });
                    if (!alive()) return;
                    if (epoch !== generation || busy) {
                        again = !busy;
                        continue;
                    }
                    const target = selected, result = target ? await loadSale(target, {
                        signal: events.signal
                    }) : null, p = await getPendingRefundOperation();
                    if (!alive()) return;
                    if (epoch !== generation || busy || target !== selected) {
                        again = !busy;
                        continue;
                    }
                    data = records;
                    detail = result;
                    pending = p;
                    stale = false;
                    renderList();
                    renderDetail();
                    renderMetrics();
                    controls();
                    tell(records.length + " operaciones en las fechas consultadas.");
                    if (dialog) dialog.note.textContent = "Puede haber nuevas devoluciones. Se comprobarán antes de registrar la selección.";
                } catch (e) {
                    if (alive()) {
                        stale = true;
                        data = null;
                        detail = null;
                        list.replaceChildren();
                        metrics.replaceChildren();
                        work.replaceChildren(el("p", "swp-card", "No hay una venta verificada. Pulsa Actualizar."));
                        tell(e.message);
                        controls();
                    }
                }
            } while (again && alive());
        })().finally(() => {
            loading = null;
        });
        return loading;
    }
    function field(parent, key, label, value = "", options = null) {
        const wrap = el("label", "sales-field"), input = el(options ? "select" : "input");
        wrap.append(el("span", "", label), input);
        input.id = "sales-field-" + key;
        input.name = key;
        if (options) for (const [v, t] of options) {
            const o = el("option", "", t);
            o.value = v;
            input.append(o);
        } else input.type = "text";
        input.value = options && value === "" ? options[0]?.[0] ?? "" : value;
        parent.append(wrap);
        return input;
    }
    async function openRefund() {
        if (dialog || busy || stale || pending || !detail || detail.sale.kind !== "sale" || !allowed()) return;
        const captured = detail, expectedState = refundState(captured);
        buildRefundPlan(captured);
        const options = await loadRefundOptions();
        if (!alive() || dialog || busy || stale || pending || detail?.sale.id !== captured.sale.id) return;
        if (!options.sessions.length) fail("Abre una jornada de caja activa antes de devolver.");
        if (!options.methods.length) fail("No hay medios de reembolso habilitados.");
        const d = el("dialog", "swp-dialog sales-dialog"), form = el("form"), title = el("h2", "", "Devolución DEMO"), note = el("p", "app-small"), error = el("p", "sales-message"), fields = el("fieldset", "sales-fields"), actions = el("div", "swp-actions"), cancel = button("Cancelar"), save = button("Revisar devolución", true);
        d.id = "sales-dialog";
        title.id = "sales-dialog-title";
        d.setAttribute("aria-labelledby", title.id);
        error.id = "sales-editor-message";
        error.setAttribute("role", "alert");
        save.type = "submit";
        save.id = "sales-editor-save";
        cancel.id = "sales-editor-cancel";
        let saving = false, mode = "all", plan, entries = [];
        actions.append(cancel, save);
        form.append(title, note, error, fields, actions);
        d.append(form);
        document.body.append(d);
        dialog = {
            element: d,
            note: note
        };
        fields.append(el("p", "", "Esta acción registra un reembolso. Comprueba el reintegro en efectivo, terminal o banco. Las propinas no se devuelven en esta operación."));
        const session = field(fields, "session", "Jornada abierta para el reembolso", "", options.sessions.map(s => [ s.id, (options.registers.find(r => r.id === s.register_id)?.name || "Caja") + " · " + s.business_date + " · " + s.id.slice(0, 8) ])), scope = el("div", "sales-radios");
        for (const [v, t] of [ [ "all", "Todo lo disponible" ], [ "selected", "Seleccionar cantidades" ] ]) {
            const label = el("label"), r = el("input");
            r.type = "radio";
            r.name = "refund-scope";
            r.value = v;
            r.checked = v === "all";
            on(r, "change", () => {
                mode = v;
                update(true);
            });
            label.append(r, document.createTextNode(t));
            scope.append(label);
        }
        fields.append(scope);
        const qtyRows = [];
        for (const i of refundBalances(captured).filter(i => units(i.remaining_quantity, true) > 0n)) {
            const input = field(fields, "qty-" + i.id, i.product_name + " · Disponible " + i.remaining_quantity, i.remaining_quantity);
            input.inputMode = "decimal";
            input.dataset.refundItem = i.id;
            qtyRows.push({
                id: i.id,
                input: input
            });
            on(input, "input", () => update(true));
        }
        const summary = el("section", "sales-plan");
        summary.id = "sales-refund-plan";
        fields.append(summary);
        const payBox = el("section", "sales-payments"), add = button("Añadir medio de reembolso");
        add.id = "sales-add-payment";
        fields.append(payBox, add);
        const reason = field(fields, "reason", "Motivo obligatorio");
        reason.maxLength = 500;
        reason.required = true;
        const restock = field(fields, "restock", "Reposición de mercancía", "false", [ [ "false", "No reponer stock" ], [ "true", "Sí, reponer mercancía recuperada" ] ]);
        fields.append(el("p", "app-small", "La reposición solo se aplica a productos cuyo stock se descontó al vender. No repongas productos consumidos o no recuperables."));
        function selection() {
            return mode === "all" ? null : qtyRows.map(i => ({
                sale_item_id: i.id,
                quantity: i.input.value.trim() || "0"
            })).filter(i => units(i.quantity, true) > 0n);
        }
        function update(reset = false) {
            for (const i of qtyRows) i.input.readOnly = mode === "all";
            try {
                plan = buildRefundPlan(captured, selection());
                summary.replaceChildren(el("p", "", "Base " + money(plan.net_cents) + " · IVA " + money(plan.tax_cents)), el("strong", "", "A devolver: " + money(plan.total_cents)));
                if (reset && entries.length === 1) entries[0].amount.value = euros(plan.total_cents);
            } catch (e) {
                plan = null;
                summary.replaceChildren(el("p", "", e.message));
            }
        }
        function addPay() {
            if (entries.length >= 20) return;
            const box = el("section", "sales-payment"), id = crypto.randomUUID(), method = field(box, "method-" + id, "Medio de reembolso", "", options.methods.map(m => [ m, METHODS[m] ])), amount = field(box, "amount-" + id, "Importe en euros", entries.length ? "0" : euros(plan?.total_cents || 0)), reference = field(box, "reference-" + id, "Referencia opcional");
            amount.inputMode = "decimal";
            reference.maxLength = 120;
            const remove = button("Quitar medio"), entry = {
                box: box,
                method: method,
                amount: amount,
                reference: reference
            };
            on(remove, "click", () => {
                entries.splice(entries.indexOf(entry), 1);
                box.remove();
            });
            box.append(remove);
            entries.push(entry);
            payBox.append(box);
        }
        update();
        addPay();
        on(add, "click", addPay);
        function close() {
            if (saving) return;
            d.close();
            d.remove();
            dialog = null;
        }
        on(cancel, "click", close);
        on(d, "cancel", e => {
            e.preventDefault();
            close();
        });
        on(form, "submit", async e => {
            e.preventDefault();
            if (saving || !form.reportValidity() || !alive()) return;
            saving = true;
            fields.disabled = true;
            cancel.disabled = save.disabled = true;
            error.textContent = "Comprobando…";
            try {
                update();
                if (!plan) fail("Revisa las cantidades seleccionadas.");
                const payments = entries.map(p => ({
                    method: p.method.value,
                    amount_cents: parseCashAmount(p.amount.value),
                    tip_cents: 0,
                    external_reference: p.reference.value
                })).filter(p => plan.total_cents !== 0 || p.amount_cents !== 0);
                const payload = {
                    sale_id: captured.sale.id,
                    cash_session_id: session.value,
                    items: plan.items.map(({sale_item_id: sale_item_id, quantity: quantity}) => ({
                        sale_item_id: sale_item_id,
                        quantity: quantity
                    })),
                    payments: payments,
                    reason: reason.value,
                    restock: restock.value === "true"
                };
                validate(payload);
                if (payments.reduce((n, p) => n + p.amount_cents, 0) !== plan.total_cents) fail("Los reembolsos deben sumar " + money(plan.total_cents) + ".");
                if (!await confirmAction({
                    title: "Confirmar devolución DEMO",
                    message: "Venta " + captured.sale.id + "\nReembolso: " + money(plan.total_cents) + "\n" + payments.map(p => METHODS[p.method] + ": " + money(p.amount_cents)).join("\n") + "\nReposición: " + (payload.restock ? "Sí" : "No") + "\nMotivo: " + payload.reason + "\nSe guardará una rectificativa DEMO y se modificará el arqueo de la jornada seleccionada.",
                    confirmLabel: "Registrar devolución DEMO",
                    signal: events.signal
                })) fail("Devolución cancelada.");
                busy = true;
                generation++;
                controls();
                try {
                    const result = await executeRefund(payload, {
                        expectedState: expectedState
                    });
                    if (alive()) lastResult = result;
                } finally {
                    if (alive()) {
                        busy = false;
                        generation++;
                        stale = true;
                        try {
                            pending = await getPendingRefundOperation();
                        } catch {}
                        await refresh();
                    }
                }
                if (alive()) {
                    saving = false;
                    close();
                }
            } catch (err) {
                if (alive()) {
                    try {
                        pending = await getPendingRefundOperation();
                    } catch {
                        stale = true;
                    }
                    error.textContent = err.message + (pending ? " Devolución pendiente: cancela este formulario y reintenta la misma operación." : "");
                    controls();
                }
            } finally {
                saving = false;
                fields.disabled = false;
                save.disabled = !!pending || stale;
                cancel.disabled = false;
            }
        });
        d.showModal();
    }
    on(filters, "submit", e => {
        e.preventDefault();
        try {
            ticketDateWindow(from.value, to.value);
            range = {
                from: from.value,
                to: to.value
            };
            generation++;
            page = 0;
            stale = true;
            controls();
            void refresh();
        } catch (error) {
            tell(error.message);
        }
    });
    on(reload, "click", () => void refresh());
    for (const [input, event] of [ [ search, "input" ], [ type, "change" ] ]) on(input, event, () => {
        page = 0;
        renderList();
    });
    on(retry, "click", async () => {
        if (busy || !pending) return;
        busy = true;
        generation++;
        controls();
        let error;
        try {
            const r = await retryPendingRefundOperation();
            if (alive()) {
                lastResult = r;
                selected = r.sale.original_sale_id;
            }
        } catch (e) {
            error = e;
        } finally {
            if (alive()) {
                busy = false;
                generation++;
                stale = true;
                try {
                    pending = await getPendingRefundOperation();
                } catch {}
                await refresh();
                controls();
                if (error) tell(error.message);
            }
        }
    });
    const watcher = watchSales(() => void refresh());
    try {
        broadcast = new BroadcastChannel("swp-refunds:" + c.prefix);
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
        data = detail = lastResult = null;
    }
    void refresh();
    return {
        dispose: dispose
    };
}
