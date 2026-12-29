import * as auth from "./auth.js";

import * as db from "./db.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const TYPES = {
    simplified: "Ticket simplificado",
    invoice: "Factura completa",
    rectifying: "Rectificativa"
};

const METHODS = {
    cash: "Efectivo",
    card: "Tarjeta",
    bizum: "Bizum"
};

const META = "id,business_id,sale_id,series_id,number,document_type,original_document_id,issued_at";

const FULL = META + ",issuer_snapshot,customer_snapshot,content_snapshot,template_version";

const SERIES = "id,business_id,code,document_type,fiscal_year";

const ZONE = "Europe/Madrid";

export class TicketsError extends Error {
    constructor(message, code = "TICKETS_ERROR") {
        super(message);
        this.name = "TicketsError";
        this.code = code;
    }
}

function fail(message, code = "INVALID_DATA") {
    throw new TicketsError(message, code);
}

function context() {
    auth.requirePermission("documents.read");
    auth.requirePermission("business.read");
    const s = auth.getAuthState();
    return {
        businessId: s.business.id,
        actorId: s.user.id
    };
}

function check(c) {
    const now = context();
    if (now.businessId !== c.businessId || now.actorId !== c.actorId) fail("La sesión o el negocio han cambiado.", "CONTEXT_CHANGED");
}

function freeze(o) {
    if (o && typeof o === "object" && !Object.isFrozen(o)) {
        Object.values(o).forEach(freeze);
        Object.freeze(o);
    }
    return o;
}

function obj(o) {
    return !!o && typeof o === "object" && !Array.isArray(o);
}

function integer(v) {
    return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

function cents(v) {
    if (!integer(v) || v > 99999999999999) fail("Un importe del documento no es válido.", "INVALID_DOCUMENT");
    return BigInt(v);
}

function number(v) {
    if (typeof v === "number" && !Number.isSafeInteger(v) || !/^[1-9][0-9]{0,17}$/.test(String(v))) fail("Número de documento no válido.", "INVALID_DOCUMENT");
    return String(v);
}

function quantity(v) {
    if (!/^(?:0|[1-9][0-9]{0,8})(\.[0-9]{1,3})?$/.test(String(v)) || Number(v) <= 0) fail("Cantidad histórica no válida.", "INVALID_DOCUMENT");
    return Number(v);
}

function rate(v) {
    if (!/^[0-9]{1,3}(\.[0-9]{1,4})?$/.test(String(v)) || Number(v) > 100) fail("Tipo de IVA no válido.", "INVALID_DOCUMENT");
    return String(Number(v));
}

function timestamp(v) {
    if (typeof v !== "string" || !Number.isFinite(Date.parse(v))) fail("Fecha del documento no válida.", "INVALID_DOCUMENT");
    return v;
}

function date(v) {
    if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v) || !Number.isFinite(Date.parse(v + "T00:00:00Z")) || new Date(v + "T00:00:00Z").toISOString().slice(0, 10) !== v || Number(v.slice(0, 4)) < 2e3) fail("Revisa las fechas de emisión.");
    return v;
}

function madridDate() {
    return new Intl.DateTimeFormat("sv-SE", {
        timeZone: ZONE,
        year: "numeric",
        month: "2-digit",
        day: "2-digit"
    }).format(new Date);
}

function midnightUTC(ymd) {
    const target = Date.parse(ymd + "T00:00:00Z"), fmt = new Intl.DateTimeFormat("en-GB", {
        timeZone: ZONE,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23"
    });
    let t = target;
    for (let n = 0; n < 3; n++) {
        const parts = Object.fromEntries(fmt.formatToParts(new Date(t)).filter(p => p.type !== "literal").map(p => [ p.type, Number(p.value) ]));
        const represented = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
        t += target - represented;
    }
    return new Date(t).toISOString();
}

export function ticketDateWindow(from, to) {
    date(from);
    date(to);
    const days = (Date.parse(to) - Date.parse(from)) / 864e5;
    if (days < 0 || days > 365) fail("Selecciona de 1 a 366 días por consulta.");
    const end = new Date(Date.parse(to + "T00:00:00Z") + 864e5).toISOString().slice(0, 10);
    date(end);
    return {
        start: midnightUTC(from),
        end: midnightUTC(end)
    };
}

function meta(row, c) {
    if (!obj(row) || !UUID.test(row.id) || row.business_id !== c.businessId || !UUID.test(row.sale_id) || !UUID.test(row.series_id) || !TYPES[row.document_type]) fail("Metadatos del documento no válidos.", "INVALID_DOCUMENT");
    number(row.number);
    timestamp(row.issued_at);
    if (row.document_type === "rectifying" ? !UUID.test(row.original_document_id || "") : row.original_document_id !== null) fail("Referencia de rectificación no válida.", "INVALID_DOCUMENT");
    return row;
}

function seriesOf(row, c) {
    if (!obj(row) || !UUID.test(row.id) || row.business_id !== c.businessId || typeof row.code !== "string" || !row.code.trim() || !TYPES[row.document_type] || !Number.isInteger(row.fiscal_year) || row.fiscal_year < 2e3 || row.fiscal_year > 9999) fail("Serie documental no válida.", "INVALID_DOCUMENT");
    return row;
}

function label(document, series) {
    return series.code + "/" + series.fiscal_year + "/" + number(document.number);
}

function sum(rows, key) {
    return rows.reduce((a, r) => a + cents(r[key]), 0n);
}

export function validateTicket(document, series, businessId) {
    const d = structuredClone(document), s = structuredClone(series), c = {
        businessId: businessId
    };
    meta(d, c);
    seriesOf(s, c);
    if (s.id !== d.series_id || s.document_type !== d.document_type || d.template_version !== "1") fail("Serie o versión de plantilla no compatible.", "INVALID_DOCUMENT");
    const content = d.content_snapshot, issuer = d.issuer_snapshot, customer = d.customer_snapshot;
    if (!obj(content) || content.environment !== "test" || !obj(issuer) || !obj(customer) || !Array.isArray(content.items) || !content.items.length || !Array.isArray(content.taxes) || !Array.isArray(content.payments)) fail("Documento histórico DEMO incompleto.", "INVALID_DOCUMENT");
    const sale = content.sale;
    if (!obj(sale) || sale.business_id !== businessId || sale.id !== d.sale_id || sale.currency !== issuer.currency || !/^[A-Z]{3}$/.test(sale.currency) || sale.kind !== (d.document_type === "rectifying" ? "refund" : "sale")) fail("Venta histórica no válida.", "INVALID_DOCUMENT");
    if (typeof issuer.display_name !== "string" || !issuer.display_name.trim() || !obj(issuer.address)) fail("Datos históricos del emisor incompletos.", "INVALID_DOCUMENT");
    const ids = new Set, taxes = new Map;
    for (const line of content.items) {
        if (!obj(line) || !UUID.test(line.id) || ids.has(line.id) || line.business_id !== businessId || line.sale_id !== sale.id || typeof line.product_name !== "string" || typeof line.notes !== "string" || typeof line.prices_include_tax !== "boolean") fail("Línea histórica no válida.", "INVALID_DOCUMENT");
        ids.add(line.id);
        quantity(line.quantity);
        cents(line.unit_price_cents);
        cents(line.discount_cents);
        if (cents(line.net_cents) + cents(line.tax_cents) !== cents(line.total_cents)) fail("Los importes de una línea no coinciden.", "INVALID_DOCUMENT");
        const key = rate(line.tax_rate), group = taxes.get(key) || {
            net: 0n,
            tax: 0n
        };
        group.net += cents(line.net_cents);
        group.tax += cents(line.tax_cents);
        taxes.set(key, group);
    }
    if (cents(sale.net_cents) + cents(sale.tax_cents) !== cents(sale.total_cents) || sum(content.items, "net_cents") !== cents(sale.net_cents) || sum(content.items, "tax_cents") !== cents(sale.tax_cents) || sum(content.items, "discount_cents") !== cents(sale.discount_cents)) fail("Los totales históricos no coinciden.", "INVALID_DOCUMENT");
    if (content.taxes.length !== taxes.size) fail("Desglose de IVA incompleto.", "INVALID_DOCUMENT");
    const taxKeys = new Set;
    for (const t of content.taxes) {
        const key = rate(t.tax_rate), expected = taxes.get(key);
        if (t.business_id !== businessId || t.sale_id !== sale.id || taxKeys.has(key) || !expected || cents(t.net_cents) !== expected.net || cents(t.tax_cents) !== expected.tax) fail("Desglose de IVA incoherente.", "INVALID_DOCUMENT");
        taxKeys.add(key);
    }
    const payIds = new Set;
    for (const p of content.payments) {
        if (!obj(p) || !UUID.test(p.id) || payIds.has(p.id) || p.business_id !== businessId || p.sale_id !== sale.id || !METHODS[p.method] || p.kind !== (sale.kind === "refund" ? "refund" : "collection") || cents(p.amount_cents) === 0n) fail("Pago histórico no válido.", "INVALID_DOCUMENT");
        payIds.add(p.id);
        cents(p.tip_cents);
        cents(p.change_cents);
        if (p.method === "cash" && p.kind === "collection") {
            if (cents(p.tendered_cents) < cents(p.amount_cents) + cents(p.tip_cents) || cents(p.tendered_cents) - cents(p.amount_cents) - cents(p.tip_cents) !== cents(p.change_cents)) fail("Cambio histórico incoherente.", "INVALID_DOCUMENT");
        } else if (p.tendered_cents !== null || p.change_cents !== 0 || p.kind === "refund" && p.tip_cents !== 0) fail("Devolución o pago electrónico incoherente.", "INVALID_DOCUMENT");
    }
    if (sum(content.payments, "amount_cents") !== cents(sale.total_cents)) fail("Los pagos no coinciden con el documento.", "INVALID_DOCUMENT");
    return freeze({
        document: d,
        series: s,
        label: label(d, s),
        original: null
    });
}

async function pages(table, columns, c, {signal: signal, filter: filter = q => q} = {}) {
    const client = await db.getClient(), result = [];
    check(c);
    let last;
    for (;;) {
        let q = client.from(table).select(columns).eq("business_id", c.businessId).order("id").limit(500);
        if (last) q = q.gt("id", last);
        q = filter(q);
        if (signal) q = q.abortSignal(signal);
        const {data: data, error: error} = await q;
        check(c);
        if (error || !Array.isArray(data)) fail("No se pudieron consultar los documentos. Pulsa Actualizar.", "READ_FAILED");
        if (!data.length) break;
        const next = data.at(-1).id;
        if (!UUID.test(next) || last && next <= last) fail("La consulta paginada no avanza.", "INVALID_RESPONSE");
        result.push(...data);
        last = next;
    }
    return result;
}

export async function listTickets({from: from, to: to, signal: signal} = {}) {
    const c = context(), window = ticketDateWindow(from, to);
    const [documents, series] = await Promise.all([ pages("tpv_documents", META, c, {
        signal: signal,
        filter: q => q.gte("issued_at", window.start).lt("issued_at", window.end)
    }), pages("tpv_document_series", SERIES, c, {
        signal: signal
    }) ]);
    check(c);
    const map = new Map(series.map(s => [ s.id, seriesOf(s, c) ]));
    return freeze(documents.map(d => {
        meta(d, c);
        const s = map.get(d.series_id);
        if (!s || s.document_type !== d.document_type) fail("No se pudo consultar la serie de un documento.", "INVALID_DOCUMENT");
        return {
            ...d,
            number: number(d.number),
            series: s,
            label: label(d, s)
        };
    }).sort((a, b) => Date.parse(b.issued_at) - Date.parse(a.issued_at) || a.label.localeCompare(b.label, "es", {
        numeric: true
    })));
}

async function one(table, columns, id, c, signal) {
    const client = await db.getClient();
    check(c);
    let q = client.from(table).select(columns).eq("business_id", c.businessId).eq("id", id).limit(2);
    if (signal) q = q.abortSignal(signal);
    const {data: data, error: error} = await q;
    check(c);
    if (error || !Array.isArray(data)) fail("No se pudo recuperar el documento. Pulsa Actualizar.", "READ_FAILED");
    if (data.length !== 1) fail("El documento no está disponible para esta cuenta.", "NOT_FOUND");
    return data[0];
}

export async function loadTicket(id, {signal: signal} = {}) {
    if (!UUID.test(id)) fail("Identificador de documento no válido.");
    const c = context(), d = await one("tpv_documents", FULL, id, c, signal), s = await one("tpv_document_series", SERIES, d.series_id, c, signal), result = validateTicket(d, s, c.businessId);
    let original = null;
    if (d.original_document_id) {
        try {
            const old = await one("tpv_documents", META, d.original_document_id, c, signal);
            meta(old, c);
            const series = await one("tpv_document_series", SERIES, old.series_id, c, signal);
            seriesOf(series, c);
            original = label(old, series);
        } catch (e) {
            check(c);
            if (e.code !== "NOT_FOUND") throw e;
            original = "ID " + d.original_document_id;
        }
    }
    check(c);
    return freeze({
        ...result,
        original: original
    });
}

export function watchTickets(refresh, {onStatus: onStatus = () => {}} = {}) {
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
    if (auth.can("sales.read")) void (async () => {
        client = await db.getClient();
        if (disposed) return;
        check(c);
        channel = client.channel("tickets:" + c.businessId + ":" + crypto.randomUUID());
        channel.on("postgres_changes", {
            event: "INSERT",
            schema: "public",
            table: "tpv_sales",
            filter: "business_id=eq." + c.businessId
        }, () => {
            clearTimeout(timer);
            timer = setTimeout(invoke, 250);
        });
        channel.subscribe(status => {
            if (!disposed) {
                onStatus(status);
                if (status === "SUBSCRIBED") invoke();
            }
        });
    })().catch(() => {
        if (!disposed) onStatus("CHANNEL_ERROR");
    }); else onStatus("POLLING");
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

function money(value, currency) {
    return new Intl.NumberFormat("es-ES", {
        style: "currency",
        currency: currency
    }).format(value / 100);
}

function issued(value) {
    return new Intl.DateTimeFormat("es-ES", {
        timeZone: ZONE,
        dateStyle: "short",
        timeStyle: "short"
    }).format(new Date(value));
}

function plain(value) {
    return typeof value === "string" ? value : "";
}

function logo(value) {
    return typeof value === "string" && value.length <= 12e4 && /^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(value);
}

function amountRow(parent, name, value, currency, strong = false) {
    const row = el("div", "ticket-amount"), tag = strong ? "strong" : "span";
    row.append(el(tag, "", name), el(tag, "", money(value, currency)));
    parent.append(row);
}

export function renderTicket(detail, {paper: paper = "thermal"} = {}) {
    const c = context();
    if (!detail || detail.document?.business_id !== c.businessId || ![ "thermal", "a4" ].includes(paper)) fail("Documento o formato no válido.");
    const checked = validateTicket(detail.document, detail.series, c.businessId), d = checked.document, content = d.content_snapshot, sale = content.sale, issuer = d.issuer_snapshot, currency = sale.currency, refund = sale.kind === "refund";
    const article = el("article", "ticket-receipt");
    article.dataset.paper = paper;
    article.setAttribute("aria-label", "Documento " + checked.label);
    const header = el("header", "ticket-header");
    if (logo(issuer.logo_path)) {
        const img = el("img", "ticket-logo");
        img.src = issuer.logo_path;
        img.alt = "Logo del emisor guardado al emitir";
        header.append(img);
    }
    header.append(el("h2", "", issuer.display_name));
    if (plain(issuer.legal_name) && issuer.legal_name !== issuer.display_name) header.append(el("p", "", issuer.legal_name));
    if (plain(issuer.tax_id)) header.append(el("p", "", "NIF: " + issuer.tax_id));
    const address = issuer.address;
    for (const value of [ plain(address.line1), [ plain(address.postal_code), plain(address.city) ].filter(Boolean).join(" "), plain(address.province), plain(issuer.country_code) ]) if (value) header.append(el("p", "", value));
    header.append(el("p", "ticket-demo", "DOCUMENTO DE PRUEBA\nSIN VALIDEZ FISCAL"), el("h3", "", TYPES[d.document_type] + " DEMO"), el("p", "ticket-number", checked.label), el("p", "", "Emitido: " + issued(d.issued_at) + " (Madrid)"), el("p", "ticket-copy", "REIMPRESIÓN · Datos históricos guardados"));
    article.append(header);
    if (d.document_type === "rectifying") {
        const original = el("section", "ticket-section");
        original.append(el("strong", "", "DEVOLUCIÓN"), el("p", "", "Documento original: " + (detail.original || d.original_document_id)), el("p", "", "Importes positivos expresan cantidades a devolver."));
        if (plain(sale.reason)) original.append(el("p", "", "Motivo: " + sale.reason));
        article.append(original);
    }
    const customer = d.customer_snapshot;
    if (Object.values(customer).some(v => typeof v === "string" && v.trim())) {
        const section = el("section", "ticket-section");
        section.append(el("h3", "", "Cliente"));
        for (const [key, prefix] of [ [ "name", "" ], [ "tax_id", "NIF: " ], [ "address", "" ], [ "email", "" ] ]) if (plain(customer[key])) section.append(el("p", "", prefix + customer[key]));
        article.append(section);
    }
    const items = el("section", "ticket-section");
    items.append(el("h3", "", "Detalle"));
    for (const i of content.items) {
        const row = el("section", "ticket-line");
        row.append(el("h4", "", i.product_name));
        amountRow(row, new Intl.NumberFormat("es-ES", {
            maximumFractionDigits: 3
        }).format(quantity(i.quantity)) + " × " + money(i.unit_price_cents, currency), i.total_cents, currency);
        row.append(el("p", "ticket-small", "IVA " + rate(i.tax_rate) + " % · Precio unitario " + (i.prices_include_tax ? "con IVA" : "sin IVA")));
        if (i.discount_cents > 0) row.append(el("p", "ticket-small", "Descuento aplicado: " + money(i.discount_cents, currency)));
        if (i.notes) row.append(el("p", "ticket-notes", "Nota: " + i.notes));
        items.append(row);
    }
    article.append(items);
    const totals = el("section", "ticket-section");
    if (sale.discount_cents > 0) amountRow(totals, "Descuento aplicado", sale.discount_cents, currency);
    amountRow(totals, "Base imponible", sale.net_cents, currency);
    amountRow(totals, "IVA", sale.tax_cents, currency);
    amountRow(totals, refund ? "TOTAL A DEVOLVER" : "TOTAL", sale.total_cents, currency, true);
    article.append(totals);
    const taxes = el("section", "ticket-section"), table = el("table", "ticket-tax-table");
    taxes.append(el("h3", "", "Desglose de IVA"));
    const head = el("thead"), hr = el("tr");
    for (const name of [ "IVA", "Base", "Cuota" ]) {
        const th = el("th", "", name);
        th.scope = "col";
        hr.append(th);
    }
    head.append(hr);
    const body = el("tbody");
    for (const t of [ ...content.taxes ].sort((a, b) => Number(a.tax_rate) - Number(b.tax_rate))) {
        const tr = el("tr");
        for (const value of [ rate(t.tax_rate) + " %", money(t.net_cents, currency), money(t.tax_cents, currency) ]) tr.append(el("td", "", value));
        body.append(tr);
    }
    table.append(head, body);
    taxes.append(table);
    article.append(taxes);
    const payments = el("section", "ticket-section");
    payments.append(el("h3", "", refund ? "Reembolsos registrados" : "Pagos registrados"));
    for (const p of content.payments) {
        const row = el("section", "ticket-payment");
        amountRow(row, METHODS[p.method], p.amount_cents, currency);
        if (p.tip_cents) amountRow(row, "Propina", p.tip_cents, currency);
        if (p.method === "cash" && p.kind === "collection") {
            amountRow(row, "Entregado", p.tendered_cents, currency);
            amountRow(row, "Cambio", p.change_cents, currency);
        }
        if (plain(p.external_reference)) row.append(el("p", "ticket-small", "Referencia: " + p.external_reference));
        payments.append(row);
    }
    if (!content.payments.length) payments.append(el("p", "", "Sin pagos: total cero."));
    const tips = Number(sum(content.payments, "tip_cents"));
    if (tips) {
        amountRow(payments, "Propinas (fuera de la cuenta)", tips, currency);
        amountRow(payments, "Total cuenta + propinas", sale.total_cents + tips, currency);
    }
    article.append(payments);
    const footer = el("footer", "ticket-section ticket-footer");
    if (plain(content.footer)) footer.append(el("p", "ticket-notes", content.footer));
    footer.append(el("p", "ticket-small", "Venta: " + d.sale_id), el("p", "ticket-small", "Documento: " + d.id), el("p", "ticket-small", "Plantilla " + d.template_version + " · Reimprimir no genera otro cobro."));
    article.append(footer);
    return article;
}

export function printTicket(detail, {paper: paper = "thermal"} = {}) {
    const c = context(), receipt = renderTicket(detail, {
        paper: paper
    }), target = new URL("../ticket-print.html", import.meta.url), w = window.open(target.href, "_blank");
    if (!w) fail("Permite ventanas emergentes para abrir la vista PDF.", "POPUP_BLOCKED");
    function fill() {
        if (w.closed) return;
        try {
            if (w.location.href !== target.href) return;
            w.removeEventListener("load", fill);
            check(c);
            const d = w.document;
            d.title = detail.label.replace(/[^A-Za-z0-9_-]/g, "-");
            d.body.className = "tickets-print";
            d.body.dataset.paper = paper;
            const controls = el("section", "tickets-print-tools"), b = button("Imprimir / Guardar como PDF", true), error = el("p", "tickets-message");
            error.setAttribute("role", "alert");
            controls.append(el("p", "", "Documento DEMO sin validez fiscal · " + (paper === "thermal" ? "80 mm paginado" : "A4") + ". Selecciona Guardar como PDF en el diálogo del navegador."), b, error);
            d.body.replaceChildren(d.adoptNode(controls), d.importNode(receipt, true));
            b.addEventListener("click", async () => {
                try {
                    check(c);
                    b.disabled = true;
                    await Promise.all([ ...d.images ].map(img => img.complete ? Promise.resolve() : new Promise(r => {
                        img.onload = img.onerror = r;
                    })));
                    await (d.fonts?.ready);
                    check(c);
                    w.focus();
                    w.print();
                } catch (e) {
                    error.textContent = e.message;
                } finally {
                    b.disabled = false;
                }
            });
        } catch (e) {
            try {
                w.document.body.replaceChildren(el("p", "tickets-message", e.message));
            } catch {}
        }
    }
    w.addEventListener("load", fill);
    if (w.document.readyState === "complete") fill();
    return w;
}

export function mountTickets(container) {
    const c = context(), events = new AbortController;
    let disposed = false, documents = null, selected = null, detail = null, stale = true, loading = null, again = false, generation = 0, paper = "thermal", page = 0, stopAuth;
    const root = el("div", "tickets-page"), header = el("header", "app-page-heading");
    header.append(el("p", "swp-eyebrow", "DOCUMENTOS DEL SERVICIO"));
    const h = el("h1", "", "Tickets");
    h.id = "view-title";
    h.tabIndex = -1;
    header.append(h, el("p", "app-lead", ""));
    const notice = el("section", "swp-card tickets-demo");
    notice.append(el("strong", "", "DOCUMENTOS DEMO · SIN VALIDEZ FISCAL"), el("p", "", ""));
    const filters = el("form", "tickets-filters"), from = el("input"), to = el("input"), type = el("select"), search = el("input"), apply = button("Consultar fechas"), reload = button("Actualizar"), sync = el("span", "app-small");
    from.type = to.type = "date";
    to.value = madridDate();
    from.value = new Date(Date.parse(to.value + "T00:00:00Z") - 30 * 864e5).toISOString().slice(0, 10);
    from.id = "tickets-from";
    to.id = "tickets-to";
    type.id = "tickets-type";
    search.id = "tickets-search";
    search.type = "search";
    search.placeholder = "Número, serie, ID de venta o documento";
    let range = {
        from: from.value,
        to: to.value
    };
    for (const [name, input] of [ [ "Desde (emisión en Madrid)", from ], [ "Hasta", to ], [ "Tipo", type ], [ "Buscar en estas fechas", search ] ]) {
        const label = el("label", "tickets-field", name);
        label.append(input);
        filters.append(label);
    }
    for (const [value, name] of [ [ "", "Todos" ], ...Object.entries(TYPES) ]) {
        const o = el("option", "", name);
        o.value = value;
        type.append(o);
    }
    apply.type = "submit";
    apply.id = "tickets-apply";
    reload.id = "tickets-reload";
    filters.append(apply, reload, sync);
    const feedback = el("p", "tickets-message", "Consultando documentos…");
    feedback.id = "tickets-feedback";
    feedback.setAttribute("role", "status");
    const grid = el("div", "tickets-grid"), aside = el("section", "swp-card"), list = el("div", "tickets-list"), work = el("section", "tickets-work");
    list.id = "tickets-list";
    work.id = "tickets-detail";
    aside.append(el("h2", "", "Documentos"), list);
    grid.append(aside, work);
    root.append(header, notice, filters, feedback, grid);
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
    function tell(message) {
        if (alive()) feedback.textContent = message;
    }
    function controls() {
        for (const b of work.querySelectorAll("[data-export]")) b.disabled = stale || !detail;
    }
    function filtered() {
        const q = search.value.trim().toLocaleLowerCase("es-ES");
        return (documents || []).filter(d => (!type.value || d.document_type === type.value) && (!q || [ d.label, d.number, d.id, d.sale_id ].some(v => String(v).toLocaleLowerCase("es-ES").includes(q))));
    }
    function renderList() {
        list.replaceChildren();
        if (documents === null) return;
        const rows = filtered(), max = Math.max(0, Math.ceil(rows.length / 24) - 1);
        page = Math.min(page, max);
        for (const d of rows.slice(page * 24, page * 24 + 24)) {
            const b = button(d.label);
            b.dataset.documentId = d.id;
            b.setAttribute("aria-pressed", String(selected === d.id));
            b.append(el("small", "", TYPES[d.document_type] + " · " + issued(d.issued_at)));
            on(b, "click", () => {
                selected = d.id;
                detail = null;
                stale = true;
                renderDetail();
                renderList();
                void refresh();
            });
            list.append(b);
        }
        if (!rows.length) list.append(el("p", "", "No hay documentos que coincidan. Comprueba las fechas y filtros."));
        const pager = el("div", "swp-actions"), previous = button("Anterior"), next = button("Siguiente");
        previous.disabled = page === 0;
        next.disabled = page === max;
        on(previous, "click", () => {
            page--;
            renderList();
        });
        on(next, "click", () => {
            page++;
            renderList();
        });
        pager.append(previous, el("span", "app-small", rows.length + " documentos · Página " + (page + 1)), next);
        list.append(pager);
    }
    function renderDetail() {
        work.replaceChildren();
        if (!detail) {
            work.append(el("p", "swp-card", selected ? "Consultando documento…" : "Selecciona un documento para ver su contenido."));
            return;
        }
        const tools = el("section", "swp-card tickets-preview-tools"), formats = el("div", "tickets-radios");
        formats.setAttribute("role", "radiogroup");
        formats.setAttribute("aria-label", "Formato del documento");
        for (const [value, name] of [ [ "thermal", "Ticket 80 mm" ], [ "a4", "A4" ] ]) {
            const wrap = el("label"), r = el("input");
            r.type = "radio";
            r.name = "ticket-paper";
            r.value = value;
            r.checked = paper === value;
            on(r, "change", () => {
                paper = value;
                renderDetail();
            });
            wrap.append(r, document.createTextNode(name));
            formats.append(wrap);
        }
        const print = button("Imprimir / Guardar PDF", true);
        print.id = "tickets-print";
        print.dataset.export = "";
        on(print, "click", () => {
            try {
                if (stale || !detail) fail("Actualiza el documento antes de exportar.");
                printTicket(detail, {
                    paper: paper
                });
            } catch (e) {
                tell(e.message);
            }
        });
        tools.append(formats, print, el("p", "app-small", ""));
        const preview = el("div", "tickets-preview");
        preview.id = "tickets-preview";
        preview.append(renderTicket(detail, {
            paper: paper
        }));
        work.append(tools, preview);
        controls();
    }
    async function refresh() {
        if (!alive()) return;
        if (loading) {
            again = true;
            return loading;
        }
        loading = (async () => {
            do {
                again = false;
                try {
                    const epoch = generation, rows = await listTickets({
                        ...range,
                        signal: events.signal
                    });
                    if (!alive()) return;
                    if (epoch !== generation) {
                        again = true;
                        continue;
                    }
                    if (selected && !rows.some(d => d.id === selected)) selected = null;
                    const target = selected, result = target ? await loadTicket(target, {
                        signal: events.signal
                    }) : null;
                    if (!alive()) return;
                    if (epoch !== generation || target !== selected) {
                        again = true;
                        continue;
                    }
                    documents = rows;
                    detail = result;
                    stale = false;
                    renderList();
                    renderDetail();
                    tell(rows.length + " documentos en las fechas consultadas.");
                } catch (e) {
                    if (alive()) {
                        stale = true;
                        documents = null;
                        detail = null;
                        list.replaceChildren();
                        work.replaceChildren(el("p", "swp-card", "No hay un documento verificado. Pulsa Actualizar para volver a consultar."));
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
    const watcher = watchTickets(() => void refresh(), {
        onStatus: status => {
            if (alive()) sync.textContent = status === "SUBSCRIBED" ? "Avisos de ventas activos · respaldo cada 30 s" : "Actualización automática cada 30 s";
        }
    });
    stopAuth = auth.subscribeAuth(() => {
        if (!alive()) dispose();
    });
    function dispose() {
        if (disposed) return;
        disposed = true;
        events.abort();
        watcher.dispose();
        stopAuth?.();
        root.remove();
        documents = null;
        detail = null;
    }
    void refresh();
    return {
        dispose: dispose
    };
}
