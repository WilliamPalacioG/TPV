import * as auth from "./auth.js";

import * as db from "./db.js";

import { executeOrderCommand, getPendingOrderOperation, retryPendingOrderOperation } from "./orders.js";

import { confirmAction } from "./ui.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ACTIVE = [ "pending", "preparing", "ready" ];

const LABELS = {
    pending: "Pendiente",
    preparing: "En preparación",
    ready: "Lista",
    served: "Servida",
    cancelled: "ANULADA · NO PREPARAR",
    kitchen: "Cocina",
    bar: "Barra"
};

const NEXT = {
    pending: [ "preparing", "ready", "served" ],
    preparing: [ "ready", "served" ],
    ready: [ "served" ]
};

const ITEMS = "id,business_id,order_id,product_name,quantity,notes,station,preparation_status,sent_at,cancellation_reason,version,updated_at";

const ORDERS = "id,business_id,table_id,label,notes,guests,status,version";

export class PreparationError extends Error {
    constructor(message, code = "PREPARATION_ERROR") {
        super(message);
        this.name = "PreparationError";
        this.code = code;
    }
}

function fail(message, code = "INVALID_DATA") {
    throw new PreparationError(message, code);
}

function context(write = false) {
    auth.requirePermission("preparation.read");
    auth.requirePermission("orders.read");
    auth.requirePermission("business.read");
    if (write) auth.requirePermission("preparation.update");
    const s = auth.getAuthState();
    return {
        businessId: s.business.id,
        actorId: s.user.id,
        write: write,
        prefix: db.getConnectionInfo().host + ":" + s.business.id
    };
}

function check(c) {
    const now = context(c.write);
    if (now.businessId !== c.businessId || now.actorId !== c.actorId) fail("La sesión o el negocio han cambiado.", "CONTEXT_CHANGED");
}

function freeze(o) {
    if (o && typeof o === "object" && !Object.isFrozen(o)) {
        Object.values(o).forEach(freeze);
        Object.freeze(o);
    }
    return o;
}

function version(v) {
    if (typeof v === "number" && !Number.isSafeInteger(v) || !/^[1-9][0-9]{0,17}$/.test(String(v))) fail("Versión de línea no válida. Actualiza la pantalla.", "INVALID_RESPONSE");
    return String(v);
}

function itemOf(i, c) {
    if (!i || !UUID.test(i.id) || i.business_id !== c.businessId || !UUID.test(i.order_id) || ![ "kitchen", "bar" ].includes(i.station) || ![ "pending", "preparing", "ready", "served", "cancelled" ].includes(i.preparation_status) || !Number.isFinite(Date.parse(i.sent_at)) || !Number.isFinite(Date.parse(i.updated_at)) || typeof i.product_name !== "string" || typeof i.notes !== "string" || !/^(?:0|[1-9][0-9]{0,8})(\.[0-9]{1,3})?$/.test(String(i.quantity)) || Number(i.quantity) <= 0) fail("Una línea de preparación no es válida.", "INVALID_RESPONSE");
    if (i.preparation_status === "cancelled" && (typeof i.cancellation_reason !== "string" || !i.cancellation_reason.trim())) fail("Falta el motivo de la anulación.", "INVALID_RESPONSE");
    return {
        ...i,
        version: version(i.version)
    };
}

async function pages(table, columns, c, {signal: signal, filter: filter = q => q} = {}) {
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
        if (error || !Array.isArray(data)) fail("No se pudo consultar la preparación. Pulsa Actualizar.", "READ_FAILED");
        if (!data.length) break;
        for (const r of data) if (!UUID.test(r.id) || r.business_id !== c.businessId) fail("Respuesta de preparación no válida.", "INVALID_RESPONSE");
        const next = data.at(-1).id;
        if (last && next <= last) fail("La consulta paginada no avanza.", "INVALID_RESPONSE");
        out.push(...data);
        last = next;
    }
    return out;
}

export async function loadPreparation({history: history = false, signal: signal} = {}) {
    const c = context(), since = new Date(Date.now() - (history ? 24 * 60 : 30) * 6e4).toISOString();
    const base = q => q.in("station", [ "kitchen", "bar" ]).not("sent_at", "is", null);
    const [active, recent] = await Promise.all([ pages("tpv_order_items", ITEMS, c, {
        signal: signal,
        filter: q => base(q).in("preparation_status", ACTIVE)
    }), pages("tpv_order_items", ITEMS, c, {
        signal: signal,
        filter: q => base(q).in("preparation_status", history ? [ "served", "cancelled" ] : [ "cancelled" ]).gte("updated_at", since)
    }) ]);
    const map = new Map;
    for (const raw of [ ...active, ...recent ]) {
        const i = itemOf(raw, c), old = map.get(i.id);
        if (!old || BigInt(i.version) >= BigInt(old.version)) map.set(i.id, i);
    }
    const items = [ ...map.values() ], ids = [ ...new Set(items.map(i => i.order_id)) ], orders = [];
    for (let n = 0; n < ids.length; n += 100) orders.push(...await pages("tpv_orders", ORDERS, c, {
        signal: signal,
        filter: q => q.in("id", ids.slice(n, n + 100))
    }));
    for (const o of orders) {
        if (![ "open", "bill_requested", "closed", "cancelled" ].includes(o.status) || typeof o.notes !== "string" || !Number.isInteger(o.guests) || o.guests < 1 || o.table_id !== null && !UUID.test(o.table_id)) fail("La comanda no se pudo verificar.", "INVALID_RESPONSE");
        version(o.version);
    }
    if (items.some(i => !orders.some(o => o.id === i.order_id))) fail("Falta acceso a una comanda de preparación. Actualiza o revisa los permisos.", "ORDER_UNAVAILABLE");
    let tables = [], zones = [];
    if (auth.can("layout.read")) [tables, zones] = await Promise.all([ pages("tpv_tables", "id,business_id,zone_id,name", c, {
        signal: signal
    }), pages("tpv_zones", "id,business_id,name", c, {
        signal: signal
    }) ]);
    check(c);
    return freeze({
        items: items.filter(i => i.preparation_status === "cancelled" || orders.find(o => o.id === i.order_id).status !== "cancelled"),
        orders: orders,
        tables: tables,
        zones: zones,
        history: history,
        loadedAt: (new Date).toISOString()
    });
}

export async function setPreparationStatus(item, status) {
    const c = context(true);
    if (!item || item.business_id !== c.businessId || !UUID.test(item.id) || !NEXT[item.preparation_status]?.includes(status) || !item.sent_at) fail("La transición no está disponible. Actualiza la preparación.");
    const result = await executeOrderCommand("preparation.set", {
        item_id: item.id,
        expected_version: version(item.version),
        status: status
    });
    check(c);
    return result;
}

export async function retryPreparationOperation() {
    const c = context(true), p = await getPendingOrderOperation();
    check(c);
    if (!p || p.command !== "preparation.set") fail("Resuelve la operación pendiente desde Comandas.", "OTHER_PENDING");
    const result = await retryPendingOrderOperation();
    check(c);
    return result;
}

export function watchPreparation(refresh, {onStatus: onStatus = () => {}} = {}) {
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
        channel = client.channel("preparation:" + c.businessId + ":" + crypto.randomUUID());
        for (const table of [ "tpv_orders", "tpv_order_items", ...auth.can("layout.read") ? [ "tpv_tables", "tpv_zones" ] : [] ]) for (const event of [ "INSERT", "UPDATE" ]) channel.on("postgres_changes", {
            event: event,
            schema: "public",
            table: table,
            filter: "business_id=eq." + c.businessId
        }, () => {
            clearTimeout(timer);
            timer = setTimeout(invoke, 180);
        });
        channel.subscribe(s => {
            if (!disposed) {
                onStatus(s);
                if (s === "SUBSCRIBED") invoke();
            }
        });
    })().catch(() => {
        if (!disposed) onStatus("CHANNEL_ERROR");
    });
    const poll = setInterval(() => {
        if (document.visibilityState !== "hidden") invoke();
    }, 15e3);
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

function location(o, snapshot) {
    const table = snapshot.tables.find(t => t.id === o.table_id), zone = snapshot.zones.find(z => z.id === table?.zone_id);
    return table ? (zone ? zone.name + " · " : "") + table.name : o.table_id ? "Mesa " + o.table_id.slice(0, 8) : "Sin mesa / para llevar";
}

function qty(value) {
    return new Intl.NumberFormat("es-ES", {
        maximumFractionDigits: 3
    }).format(Number(value));
}

function minutes(sent) {
    const n = Math.max(0, Math.floor((Date.now() - Date.parse(sent)) / 6e4));
    return n < 60 ? n + " min" : Math.floor(n / 60) + " h " + n % 60 + " min";
}

function normalized(v) {
    return String(v || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLocaleLowerCase("es-ES");
}

function lineCard(i, snapshot, {print: print = false} = {}) {
    const o = snapshot.orders.find(o => o.id === i.order_id), card = el("article", "prep-card prep-" + i.preparation_status);
    card.dataset.prepItem = i.id;
    card.dataset.status = i.preparation_status;
    card.append(el("p", "prep-station", LABELS[i.station] + " · " + LABELS[i.preparation_status]), el("h3", "", qty(i.quantity) + " × " + i.product_name), el("p", "prep-location", location(o, snapshot)), el("p", "", o.label || "Comanda " + o.id.slice(0, 8)), el("p", "prep-small", o.guests + " comensales · ID " + o.id));
    if (o.status === "closed") card.append(el("strong", "prep-closed", "Comanda cerrada / cobrada: preparación independiente"));
    if (o.status === "bill_requested") card.append(el("span", "prep-small", "Cuenta pedida"));
    if (o.status === "cancelled") card.append(el("strong", "", "COMANDA ANULADA"));
    if (o.notes) card.append(el("p", "prep-notes", "Nota general: " + o.notes));
    if (i.notes) card.append(el("p", "prep-notes", "Nota del producto: " + i.notes));
    if (i.preparation_status === "cancelled") card.append(el("p", "prep-cancellation", "Motivo: " + i.cancellation_reason));
    const time = el("p", "prep-small", print ? "Enviado: " + new Date(i.sent_at).toLocaleString("es-ES", {
        timeZone: "Europe/Madrid"
    }) : minutes(i.sent_at) + " desde el envío");
    if (!print) time.dataset.sentAt = i.sent_at;
    card.append(time);
    return card;
}

export function printPreparationBoard(snapshot, items, {station: station = "all"} = {}) {
    const c = context();
    if (!snapshot || items.some(i => i.business_id !== c.businessId || !snapshot.items.some(original => original.id === i.id && original.version === i.version))) fail("La vista de preparación no está verificada.");
    if (!items.length) fail("No hay líneas para exportar.");
    const url = new URL("../ticket-print.html", import.meta.url), w = window.open(url.href, "_blank");
    if (!w) fail("Permite ventanas emergentes para abrir la vista PDF.", "POPUP_BLOCKED");
    function fill() {
        if (w.closed) return;
        try {
            if (w.location.href !== url.href) return;
            w.removeEventListener("load", fill);
            check(c);
            const d = w.document, link = d.createElement("link");
            link.rel = "stylesheet";
            link.href = new URL("../css/preparation.css", import.meta.url).href;
            d.head.append(link);
            d.title = "Preparación-" + (station === "all" ? "cocina-y-barra" : LABELS[station]);
            const tools = el("section", "tickets-print-tools"), b = button("Imprimir / Guardar como PDF", true), error = el("p");
            tools.append(el("p", "", "Copia del estado guardado · 80 mm · Sin valor fiscal. No es un nuevo envío."), b, error);
            const sheet = el("main", "prep-print-sheet");
            sheet.append(el("h1", "", auth.getAuthState().business.display_name), el("h2", "", "COMANDA DE PREPARACIÓN"), el("p", "", "SIN VALOR FISCAL · " + (station === "all" ? "Cocina y barra" : LABELS[station])), el("p", "", "Consulta: " + new Date(snapshot.loadedAt).toLocaleString("es-ES", {
                timeZone: "Europe/Madrid"
            })));
            for (const i of items) sheet.append(lineCard(i, snapshot, {
                print: true
            }));
            d.body.replaceChildren(d.adoptNode(tools), d.adoptNode(sheet));
            b.addEventListener("click", async () => {
                try {
                    check(c);
                    await (d.fonts?.ready);
                    w.focus();
                    w.print();
                } catch (e) {
                    error.textContent = e.message;
                }
            });
        } catch (e) {
            try {
                w.document.body.replaceChildren(el("p", "", e.message));
            } catch {}
        }
    }
    w.addEventListener("load", fill);
    if (w.document.readyState === "complete") fill();
    return w;
}

export function mountPreparation(container) {
    const c = context(), events = new AbortController;
    let disposed = false, snapshot = null, pending = null, busy = false, stale = true, loading = null, again = false, generation = 0, station = "all", page = 0, historyPage = 0, stopAuth, broadcast;
    const root = el("div", "prep-page"), heading = el("header", "app-page-heading");
    heading.append(el("p", "swp-eyebrow", "EL PEDIDO EN SU DESTINO"));
    const title = el("h1", "", "Cocina y barra");
    title.id = "view-title";
    title.tabIndex = -1;
    heading.append(title, el("p", "app-lead", ""));
    const filters = el("section", "swp-card prep-filters"), stations = el("div", "prep-stations");
    stations.setAttribute("role", "radiogroup");
    stations.setAttribute("aria-label", "Destino de preparación");
    for (const [v, label] of [ [ "all", "Ambos destinos" ], [ "kitchen", "Cocina" ], [ "bar", "Barra" ] ]) {
        const wrap = el("label"), r = el("input");
        r.type = "radio";
        r.name = "prep-station";
        r.value = v;
        r.checked = v === "all";
        r.addEventListener("change", () => {
            station = v;
            page = historyPage = 0;
            render();
        }, {
            signal: events.signal
        });
        wrap.append(r, document.createTextNode(label));
        stations.append(wrap);
    }
    const search = el("input"), status = el("select"), history = el("input"), reload = button("Actualizar"), print = button("PDF de esta vista"), sync = el("span", "app-small");
    search.type = "search";
    search.placeholder = "Producto, mesa, referencia o nota";
    search.id = "prep-search";
    search.setAttribute("aria-label", "Buscar en preparación");
    status.id = "prep-status";
    status.setAttribute("aria-label", "Filtrar estado");
    for (const [value, label] of [ [ "", "Todos los estados" ], ...[ "pending", "preparing", "ready", "served", "cancelled" ].map(k => [ k, LABELS[k] ]) ]) {
        const o = el("option", "", label);
        o.value = value;
        status.append(o);
    }
    history.type = "checkbox";
    history.id = "prep-history";
    const historyLabel = el("label", "prep-history-label");
    historyLabel.append(history, document.createTextNode("Mostrar servidas y anuladas de las últimas 24 horas"));
    reload.id = "prep-reload";
    print.id = "prep-print";
    filters.append(stations, search, status, historyLabel, reload, print, sync);
    const message = el("p", "prep-message", "Consultando preparación…");
    message.id = "prep-feedback";
    message.setAttribute("role", "status");
    const pendingPanel = el("section", "swp-card prep-pending"), retry = button("Reintentar el mismo cambio", true);
    pendingPanel.id = "prep-pending";
    retry.id = "prep-retry";
    pendingPanel.hidden = true;
    pendingPanel.append(el("h2", "", "Operación de comanda pendiente"), el("p", "", "Los cambios de preparación comparten el diario de Comandas. Resuelve la operación antes de continuar."), retry);
    const commandsLink = el("a", "swp-text-link", "Ir a Comandas");
    commandsLink.href = "#comandas";
    pendingPanel.append(commandsLink);
    const metrics = el("div", "prep-metrics"), board = el("section", "prep-board"), finished = el("section", "prep-finished");
    metrics.id = "prep-metrics";
    board.id = "prep-board";
    finished.id = "prep-finished";
    root.append(heading, filters, message, pendingPanel, metrics, board, finished);
    container.replaceChildren(root);
    const on = (e, t, f) => e.addEventListener(t, f, {
        signal: events.signal
    });
    function alive() {
        if (disposed) return false;
        try {
            check(c);
            return true;
        } catch {
            return false;
        }
    }
    function tell(v) {
        if (alive()) message.textContent = v;
    }
    function canWrite() {
        return auth.can("preparation.update");
    }
    function visible() {
        return (snapshot?.items || []).filter(i => {
            const o = snapshot.orders.find(o => o.id === i.order_id);
            return (station === "all" || i.station === station) && (!status.value || i.preparation_status === status.value) && normalized([ i.product_name, i.notes, o.notes, o.label, o.id, location(o, snapshot) ].join(" ")).includes(normalized(search.value));
        });
    }
    function controls() {
        for (const b of root.querySelectorAll("[data-transition]")) b.disabled = busy || stale || !!pending;
        reload.disabled = busy;
        print.disabled = busy || stale || !snapshot || !visible().length;
        pendingPanel.hidden = !pending;
        retry.hidden = pending?.command !== "preparation.set";
        retry.disabled = busy || !canWrite() || !pending;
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
                    const epoch = generation, [next, p] = await Promise.all([ loadPreparation({
                        history: history.checked,
                        signal: events.signal
                    }), getPendingOrderOperation() ]);
                    if (!alive()) return;
                    if (epoch !== generation || busy) {
                        again = !busy;
                        continue;
                    }
                    snapshot = next;
                    pending = p;
                    stale = false;
                    render();
                    tell(next.items.filter(i => ACTIVE.includes(i.preparation_status)).length + " líneas en curso · " + (next.history ? "Incluye servidas y anuladas de las últimas 24 h." : "Anulaciones recientes visibles durante 30 min."));
                } catch (e) {
                    if (alive()) {
                        stale = true;
                        snapshot = null;
                        board.replaceChildren();
                        finished.replaceChildren();
                        metrics.replaceChildren();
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
    async function transition(i, target) {
        if (busy || stale || pending || !alive()) return;
        if (target === "served" && !await confirmAction({
            title: "Marcar como servida",
            message: qty(i.quantity) + " × " + i.product_name + "\nComprueba que se haya entregado. Este estado no permite retroceder.",
            confirmLabel: "Marcar servida",
            signal: events.signal
        })) return;
        if (!alive() || busy || stale || pending) return;
        busy = true;
        generation++;
        controls();
        let error;
        try {
            await setPreparationStatus(i, target);
        } catch (e) {
            error = e;
        } finally {
            if (alive()) {
                busy = false;
                generation++;
                stale = true;
                try {
                    pending = await getPendingOrderOperation();
                } catch {}
                await refresh();
                controls();
                if (error) tell(error.message + (pending ? " Operación pendiente: reintenta el mismo cambio." : ""));
            }
        }
    }
    function pager(parent, total, current, set) {
        const row = el("div", "swp-actions prep-pager"), prev = button("Anterior"), next = button("Siguiente");
        prev.disabled = current === 0;
        next.disabled = (current + 1) * 24 >= total;
        prev.addEventListener("click", () => set(current - 1));
        next.addEventListener("click", () => set(current + 1));
        row.append(prev, el("span", "app-small", total + " líneas · Página " + (current + 1)), next);
        parent.append(row);
    }
    function render() {
        if (!snapshot) {
            controls();
            return;
        }
        const all = visible(), active = all.filter(i => ACTIVE.includes(i.preparation_status)).sort((a, b) => Date.parse(a.sent_at) - Date.parse(b.sent_at) || a.id.localeCompare(b.id)), terminal = all.filter(i => !ACTIVE.includes(i.preparation_status)).sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
        metrics.replaceChildren();
        for (const s of ACTIVE) {
            const box = el("div", "swp-card");
            box.append(el("span", "", LABELS[s]), el("strong", "", active.filter(i => i.preparation_status === s).length));
            metrics.append(box);
        }
        board.replaceChildren();
        page = Math.min(page, Math.max(0, Math.ceil(active.length / 24) - 1));
        const current = active.slice(page * 24, page * 24 + 24);
        for (const s of ACTIVE) {
            const column = el("section", "prep-column prep-column-" + s);
            column.append(el("h2", "", LABELS[s]));
            const lines = current.filter(i => i.preparation_status === s);
            for (const i of lines) {
                const card = lineCard(i, snapshot);
                if (canWrite()) {
                    const actions = el("div", "swp-actions");
                    for (const next of NEXT[s]) {
                        const b = button(next === "preparing" ? "Preparar" : next === "ready" ? "Marcar lista" : "Marcar servida", true);
                        b.dataset.transition = next;
                        b.addEventListener("click", () => void transition(i, next));
                        actions.append(b);
                    }
                    card.append(actions);
                }
                column.append(card);
            }
            if (!lines.length) column.append(el("p", "app-small", "Sin líneas en esta página."));
            board.append(column);
        }
        if (!active.length) board.append(el("p", "swp-card", "No hay líneas activas para estos filtros. Las líneas sin enviar no aparecen."));
        pager(board, active.length, page, value => {
            page = value;
            render();
        });
        finished.replaceChildren();
        if (terminal.length) {
            finished.append(el("h2", "", "Anulaciones recientes" + (history.checked ? " y servidas (24 h)" : "")), el("p", "app-small", "Las anuladas no se deben preparar. Son avisos de estado, no nuevos pedidos."));
            historyPage = Math.min(historyPage, Math.max(0, Math.ceil(terminal.length / 24) - 1));
            const cards = el("div", "prep-history-grid");
            for (const i of terminal.slice(historyPage * 24, historyPage * 24 + 24)) cards.append(lineCard(i, snapshot));
            finished.append(cards);
            pager(finished, terminal.length, historyPage, value => {
                historyPage = value;
                render();
            });
        }
        controls();
    }
    on(search, "input", () => {
        page = historyPage = 0;
        render();
    });
    on(status, "change", () => {
        page = historyPage = 0;
        if (status.value === "served" && !history.checked) {
            history.checked = true;
            generation++;
            stale = true;
            controls();
            void refresh();
        } else render();
    });
    on(history, "change", () => {
        if (!history.checked && status.value === "served") status.value = "";
        generation++;
        page = historyPage = 0;
        stale = true;
        controls();
        void refresh();
    });
    on(reload, "click", () => void refresh());
    on(print, "click", () => {
        try {
            if (busy || stale || !snapshot) fail("Actualiza la vista antes de exportar.");
            printPreparationBoard(snapshot, visible(), {
                station: station
            });
        } catch (e) {
            tell(e.message);
        }
    });
    on(retry, "click", async () => {
        if (busy || !pending || !alive()) return;
        busy = true;
        generation++;
        controls();
        let error;
        try {
            await retryPreparationOperation();
        } catch (e) {
            error = e;
        } finally {
            if (alive()) {
                busy = false;
                generation++;
                stale = true;
                await refresh();
                controls();
                if (error) tell(error.message);
            }
        }
    });
    const watcher = watchPreparation(() => void refresh(), {
        onStatus: s => {
            if (alive()) sync.textContent = s === "SUBSCRIBED" ? "Sincronizado" : "Reconectando · consulta de respaldo cada 15 s";
        }
    });
    try {
        broadcast = new BroadcastChannel("swp-orders:" + c.prefix);
        broadcast.onmessage = () => void refresh();
    } catch {}
    const clock = setInterval(() => {
        if (alive() && document.visibilityState !== "hidden") for (const e of root.querySelectorAll("[data-sent-at]")) e.textContent = minutes(e.dataset.sentAt) + " desde el envío";
    }, 15e3);
    stopAuth = auth.subscribeAuth(() => {
        if (!alive()) dispose();
    });
    function dispose() {
        if (disposed) return;
        disposed = true;
        events.abort();
        clearInterval(clock);
        watcher.dispose();
        broadcast?.close();
        stopAuth?.();
        root.remove();
        snapshot = null;
    }
    controls();
    void refresh();
    return {
        dispose: dispose
    };
}
