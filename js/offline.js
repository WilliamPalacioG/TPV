import { installNavigation, requestedBusiness } from "./navigation.js";

import * as store from "./offline-store.js";

import { getSupabaseConfig } from "./config.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const LABEL = {
    draft: "Borrador local",
    queued: "Pendiente de sincronizar",
    sending: "Envío pendiente de confirmar",
    blocked: "Necesita revisión",
    synced: "Confirmada por Supabase",
    cancelled: "Descartada localmente",
    replaced: "Sustituida por una revisión"
};

const METHODS = {
    cash: "Efectivo",
    card: "Tarjeta",
    bizum: "Bizum"
};

const REQUIRED = [ "business.read", "orders.read", "orders.write", "catalog.read" ];

const $ = id => document.getElementById(id);

let snapshot = null, selected = null, db, auth, devices, busy = false, running = false, dirty = false, stopAuth, registration;

installNavigation({
    business: () => snapshot?.business_id || requestedBusiness()
});

const channel = typeof BroadcastChannel === "function" ? new BroadcastChannel("swp-offline:" + new URL("../", import.meta.url).pathname) : null;

function tell(s) {
    $("status").textContent = s;
}

function fail(s) {
    throw new Error(s);
}

function id() {
    return crypto.randomUUID();
}

function ctxKey(s) {
    return new URL(getSupabaseConfig().url).host + ":" + s.business_id + ":" + s.actor_id;
}

function same(s) {
    const a = auth?.getAuthState();
    return a?.status === "authenticated" && a.user.id === s.actor_id && a.business.id === s.business_id;
}

function node(tag, text = "", cls = "") {
    const e = document.createElement(tag);
    e.textContent = text;
    if (cls) e.className = cls;
    return e;
}

function button(text, fn) {
    const b = node("button", text);
    b.type = "button";
    b.addEventListener("click", () => guard(fn));
    return b;
}

function label(text, input) {
    const wrap = node("div"), e = node("label", text);
    if (!input.id) input.id = "offline-field-" + id();
    e.htmlFor = input.id;
    wrap.append(e, input);
    return wrap;
}

function input(value = "", type = "text", max = 2e3) {
    const e = document.createElement("input");
    e.type = type;
    e.value = value;
    e.maxLength = max;
    return e;
}

function option(s, value, text) {
    const o = node("option", text);
    o.value = value;
    s.append(o);
}

function money(n) {
    return new Intl.NumberFormat("es-ES", {
        style: "currency",
        currency: "EUR"
    }).format(n / 100);
}

function confirmLeave() {
    return !dirty || confirm("Hay cambios sin guardar. ¿Quieres abandonar esos cambios?");
}

async function guard(fn) {
    try {
        await fn();
    } catch (e) {
        tell(e.message || "No se pudo completar la acción.");
    } finally {
        controls();
    }
}

function announce() {
    channel?.postMessage(snapshot?.key || "changed");
}

function scope() {
    if (!snapshot || store.unlockedScope() !== snapshot.key) fail("Verifica la sesión y prepara este equipo para abrir sus datos locales.");
    return snapshot;
}

function checkedSnapshot(s) {
    if (!s || s.api_version !== 1 || ![ s.actor_id, s.business_id, s.device_id ].every(v => UUID.test(v)) || !Array.isArray(s.products) || !Array.isArray(s.orders) || !Array.isArray(s.tables) || !Array.isArray(s.cash_sessions) || !Array.isArray(s.payment_methods) || typeof s.prices_include_tax !== "boolean") fail("Copia local o respuesta no válida. Vuelve a preparar el equipo.");
    for (const p of s.products) if (!UUID.test(p.id) || !Number.isSafeInteger(p.unit_price_cents) || p.unit_price_cents < 0 || !Number.isFinite(Number(p.tax_rate)) || Number(p.tax_rate) < 0 || Number(p.tax_rate) > 100) fail("Catálogo no válido.");
    if (s.key && s.key !== ctxKey(s)) fail("La copia corresponde a otro proyecto.");
    return s;
}

function integerDecimal(value, digits) {
    const t = String(value).trim().replace(",", ".");
    if (!new RegExp("^(?:0|[1-9][0-9]{0,9})(?:\\.[0-9]{1," + digits + "})?$").test(t)) fail("Cantidad o importe no válido.");
    const [a, b = ""] = t.split(".");
    return BigInt(a) * 10n ** BigInt(digits) + BigInt(b.padEnd(digits, "0"));
}

function round(n, d) {
    return (n + d / 2n) / d;
}

export function lineAmounts(p, quantity, include) {
    const q = integerDecimal(quantity, 3);
    if (q <= 0n || q > 1000000000n) fail("Cantidad entre 0,001 y 1.000.000.");
    const price = BigInt(p.unit_price_cents), rate = integerDecimal(p.tax_rate, 4), basis = round(q * price, 1000n);
    const net = include ? round(basis * 1000000n, 1000000n + rate) : basis;
    const tax = include ? basis - net : round(net * rate, 1000000n);
    if (net + tax > 999999999999n) fail("Importe demasiado alto.");
    return {
        net: Number(net),
        tax: Number(tax),
        total: Number(net + tax)
    };
}

export function draftTotals(d) {
    const total = {
        net: d.base?.net_cents || 0,
        tax: d.base?.tax_cents || 0,
        total: d.base?.total_cents || 0
    };
    for (const l of d.lines) {
        const a = lineAmounts(l, l.quantity, d.include);
        total.net += a.net;
        total.tax += a.tax;
        total.total += a.total;
    }
    if (!Number.isSafeInteger(total.total) || total.total > 999999999999) fail("Importe demasiado alto.");
    return total;
}

function controls() {
    const open = !!snapshot && store.unlockedScope() === snapshot.key;
    $("work").hidden = !open;
    $("work").inert = busy || running;
    $("prepare").disabled = busy || running || !auth?.getAuthState().business || navigator.onLine === false;
    $("verify").disabled = busy || running || navigator.onLine === false;
    $("business").disabled = busy || running;
    $("sync").disabled = !open || busy || running || navigator.onLine === false;
    $("export").disabled = !open || busy;
    $("new").disabled = !open || busy || running;
    $("profile").textContent = open ? snapshot.business_name + " · Usuario " + snapshot.actor_id + " · Equipo " + snapshot.device_id + " · Copia del " + new Date(snapshot.captured_at).toLocaleString("es-ES") : "Sin copia abierta. Verifica tu sesión con internet.";
}

async function connect() {
    if (navigator.onLine === false) fail("Sin conexión: puedes guardar borradores preparados, pero no verificar acceso remoto.");
    if (!auth) {
        [db, auth, devices] = await Promise.all([ import("./db.js"), import("./auth.js"), import("./devices.js") ]);
        stopAuth = auth.subscribeAuth(s => {
            if ([ "anonymous", "no_access", "signing_in", "signing_out" ].includes(s.status)) {
                store.clearOfflineUnlocks();
                snapshot = null;
                selected = null;
                dirty = false;
                $("drafts").replaceChildren();
                $("editor").replaceChildren();
                controls();
            }
        });
        await auth.initializeAuth();
    }
    await auth.refreshAuth();
    return auth.getAuthState();
}

async function verify() {
    busy = true;
    controls();
    try {
        const s = await connect();
        $("business").replaceChildren();
        for (const b of s.businesses || []) option($("business"), b.id, b.display_name);
        if (s.business) $("business").value = s.business.id;
        const requested = requestedBusiness();
        if (requested && (s.businesses || []).some(b => b.id === requested)) $("business").value = requested;
        if (![ "authenticated", "business_required" ].includes(s.status)) fail("Inicia sesión en el TPV y vuelve a esta pantalla.");
        if (!s.business && s.businesses.length) {
            await auth.selectBusiness(s.businesses[0].id);
        }
        tell("Sesión verificada. Selecciona tu negocio y pulsa Preparar / actualizar copia.");
    } finally {
        busy = false;
        controls();
    }
}

async function rpc(name, args, actorId) {
    const client = await db.getClient();
    const session = await client.auth.getSession();
    if (session.error) throw session.error;
    const token = session.data.session?.access_token;
    if (!token) fail("Vuelve a iniciar sesión con la cuenta autora.");
    const identity = await client.auth.getUser(token);
    if (identity.error) throw identity.error;
    if (identity.data.user?.id !== actorId) fail("La cuenta ha cambiado. No se enviará con otra identidad.");
    const {data: data, error: error, status: status} = await client.rpc(name, args).setHeader("Authorization", "Bearer " + token);
    if (error) {
        const e = new Error(error.message || "No se pudo contactar con Supabase.");
        e.code = error.code;
        e.status = status;
        throw e;
    }
    return data;
}

async function prepare() {
    if (!confirmLeave()) return;
    busy = true;
    controls();
    try {
        let a = await connect();
        if ($("business").value && a.business?.id !== $("business").value) a = await auth.selectBusiness($("business").value);
        if (a.status !== "authenticated" || !REQUIRED.every(p => auth.can(p))) fail("Necesitas permisos de negocio, lectura/escritura de comandas y lectura de catálogo.");
        const device = await devices.getLocalDeviceId();
        if (!device) fail("Registra antes este navegador en Equipos desde el TPV.");
        const orders = await (import("./orders.js"));
        if (await orders.getPendingOrderOperation()) fail("Resuelve primero la operación pendiente del módulo Comandas.");
        if (auth.can("cash.read")) {
            const cash = await (import("./cash.js"));
            if (await cash.getPendingCashOperation()) fail("Resuelve primero la operación pendiente de Caja.");
        }
        const s = checkedSnapshot(await rpc("tpv_get_offline_snapshot", {
            p_business_id: a.business.id,
            p_device_id: device
        }, a.user.id));
        if (s.actor_id !== a.user.id || s.business_id !== a.business.id || s.device_id !== device || !same(s)) fail("La sesión cambió durante la preparación.");
        s.key = ctxKey(s);
        await install();
        await store.putSnapshot(s);
        store.rememberScope(s.key);
        snapshot = s;
        selected = null;
        dirty = false;
        $("editor").replaceChildren(node("h2", "Comanda local"), node("p", "Copia preparada. Puedes desconectar internet y crear un borrador."));
        const persisted = await (navigator.storage?.persist?.().catch(() => false));
        $("storage").textContent = persisted ? "El navegador ha concedido almacenamiento persistente." : "Mantén los datos del sitio y exporta el registro local si hay operaciones pendientes. El navegador puede liberar espacio.";
        await redraw();
        tell("Equipo preparado. Guarda un borrador y ponlo en cola cuando esté completo. No borres los datos del navegador.");
    } catch (e) {
        if ([ "PGRST202", "42883" ].includes(e.code)) throw new Error("Ejecuta primero la migración 006_offline_sync.sql completa en Supabase.");
        throw e;
    } finally {
        busy = false;
        controls();
    }
}

async function install() {
    if (!("serviceWorker" in navigator) || !isSecureContext) fail("Se necesita HTTPS (GitHub Pages) o localhost con Service Worker.");
    registration = await navigator.serviceWorker.register(new URL("../sw.js", import.meta.url), {
        scope: new URL("../", import.meta.url).pathname,
        updateViaCache: "none"
    });
    const worker = registration.installing;
    if (worker) await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("No terminó la instalación sin conexión. Comprueba los archivos y vuelve a preparar.")), 3e4);
        const check = () => {
            if ([ "installed", "activated" ].includes(worker.state)) {
                clearTimeout(timeout);
                resolve();
            } else if (worker.state === "redundant") {
                clearTimeout(timeout);
                reject(new Error("Falló la copia de archivos sin conexión. Comprueba las rutas."));
            }
        };
        worker.addEventListener("statechange", check);
        check();
    });
    if (!registration.active && !registration.waiting) fail("El Service Worker aún no está listo. Vuelve a preparar.");
    if (registration.waiting) tell("Hay una actualización esperando. Guarda los borradores y cierra todas las pestañas de este TPV para activarla.");
}

function newDraft(s, old = null) {
    const d = {
        id: id(),
        key: s.key,
        createdAt: (new Date).toISOString(),
        state: "draft",
        revision: null,
        include: s.prices_include_tax,
        orderId: id(),
        target: null,
        base: null,
        tableId: "",
        label: "",
        guests: 1,
        notes: "",
        lines: [],
        send: true,
        pay: false,
        method: "cash",
        cashSession: "",
        amount: "",
        reference: ""
    };
    if (old) {
        for (const k of [ "tableId", "label", "guests", "notes", "send", "pay", "method", "cashSession", "amount", "reference" ]) d[k] = old[k];
        if (old.target) {
            const o = s.orders.find(o => o.id === old.target.id && o.eligible);
            if (!o) fail("La comanda original ya no admite este borrador. Revísala en el TPV antes de continuar.");
            d.target = {
                id: o.id,
                version: o.version
            };
            d.orderId = o.id;
            d.base = structuredClone(o.quote);
        }
        d.lines = old.lines.map(l => {
            const p = s.products.find(p => p.id === l.product_id);
            if (!p) fail("El producto " + l.name + " ya no está disponible. Conserva el registro y revisa la comanda en el TPV.");
            return {
                id: id(),
                product_id: p.id,
                quantity: l.quantity,
                notes: l.notes,
                name: p.name,
                unit_price_cents: p.unit_price_cents,
                tax_rate: p.tax_rate,
                station: p.station
            };
        });
        d.replaces = old.id;
    }
    return d;
}

async function saveNew(d) {
    const saved = await store.changeDraft(d.id, d.key, null, () => d);
    selected = saved.id;
    dirty = false;
    announce();
    await redraw();
    return saved;
}

async function redraw() {
    if (!snapshot) return;
    const s = scope(), all = await store.listDrafts(s.key);
    if (snapshot?.key !== s.key) return;
    $("drafts").replaceChildren();
    const pending = all.filter(d => [ "queued", "sending", "blocked" ].includes(d.state));
    $("drafts").append(node("p", pending.length + " pendientes o en revisión · " + all.filter(d => d.state === "draft").length + " borradores."));
    for (const d of all.slice().reverse()) {
        const row = node("article", "", "draft");
        row.append(button((d.label || d.target?.id?.slice(0, 8) || "Comanda local") + " · " + LABEL[d.state], async () => {
            if (!confirmLeave()) return;
            selected = d.id;
            dirty = false;
            await redraw();
        }), node("p", new Date(d.createdAt).toLocaleString("es-ES") + " · " + d.id, "small"));
        if (d.error) row.append(node("p", d.error, "small"));
        $("drafts").append(row);
    }
    const d = all.find(d => d.id === selected);
    if (d) renderEditor(d);
    controls();
    return all;
}

function renderEditor(d) {
    const e = $("editor");
    e.replaceChildren(node("h2", LABEL[d.state]));
    e.append(node("p", "Referencia local: " + d.id, "small"));
    if (d.state !== "draft") {
        const t = draftTotals(d);
        e.append(node("p", money(t.total), "total"), node("p", d.target ? "Cambios sobre la comanda " + d.orderId : "Nueva comanda " + d.orderId, "small"));
        for (const l of d.lines) e.append(node("p", l.quantity + " × " + l.name + (l.notes ? " · " + l.notes : "")));
        if (d.pay) e.append(node("p", "Pago declarado: " + d.amount + " € · " + METHODS[d.method] + " · Se confirma al sincronizar."));
        if (d.error) e.append(node("p", d.error));
        if (d.state === "blocked") e.append(button("Crear copia para revisar con datos actuales", async () => {
            if (!same(scope())) fail("Verifica sesión y actualiza la copia antes de revisar.");
            const current = new Date(snapshot.captured_at).getTime();
            if (Date.now() - current > 6e4) fail("Pulsa Preparar / actualizar copia antes de revisar este conflicto.");
            if (!confirm("El envío anterior fue rechazado completo. Se creará una copia con los precios y versiones actuales. Revisa los importes y cualquier dinero ya recibido antes de ponerla en cola.")) return;
            if ((await store.listDrafts(d.key)).some(x => x.replaces === d.id && ![ "cancelled" ].includes(x.state))) fail("Ya existe una copia de revisión de este borrador.");
            const revised = await store.reviseDraft(d, newDraft(scope(), d));
            selected = revised.id;
            dirty = false;
            announce();
            await redraw();
        }));
        if (d.state === "synced") {
            e.append(node("p", "Confirmación del servidor: " + d.result.server_time));
            const a = node("a", "Consultar tickets en el TPV");
            a.href = "./index.html#tickets";
            e.append(a);
        }
        if ([ "queued", "sending" ].includes(d.state)) e.append(button("Sincronizar / recuperar confirmación", synchronize));
        e.append(button("Imprimir registro provisional / PDF", () => printDraft(d)));
        return;
    }
    let model = structuredClone(d);
    const form = document.createElement("form");
    const target = document.createElement("select");
    option(target, "", "Nueva comanda");
    const occupied = new Set(snapshot.orders.map(o => o.table_id));
    for (const o of snapshot.orders.filter(o => o.eligible)) option(target, o.id, "Existente: " + (o.label || o.id.slice(0, 8)) + " · " + money(o.quote.total_cents));
    if (d.target && !snapshot.orders.some(o => o.id === d.target.id && o.eligible)) option(target, d.target.id, "Comanda guardada: " + d.target.id.slice(0, 8) + " (puede haber cambiado)");
    target.value = d.target?.id || "";
    target.disabled = !!d.replaces || model.lines.length > 0;
    form.append(label("Destino (elige antes de añadir productos)", target));
    const table = document.createElement("select");
    option(table, "", "Sin mesa / para llevar");
    for (const t of snapshot.tables) option(table, t.id, t.name + (occupied.has(t.id) ? " · Ocupada en la copia" : ""));
    table.value = d.tableId;
    const name = input(d.label, "text", 120), guests = input(d.guests, "number"), notes = document.createElement("textarea");
    guests.min = "1";
    guests.max = "999";
    notes.value = d.notes;
    notes.maxLength = 2e3;
    for (const el of [ table, name, guests, notes ]) el.disabled = !!d.target;
    if (d.target) form.append(node("p", "Versión de partida: " + d.target.version + ". Las líneas previas no se editan aquí. Los descuentos y cobros parciales se gestionan en el TPV conectado."));
    form.append(label("Mesa de la nueva comanda", table), label("Referencia", name), label("Comensales", guests), label("Notas generales de la nueva comanda", notes));
    if (model.base) {
        for (const l of model.base.items || []) form.append(node("p", "Ya en servidor: " + l.quantity + " × " + l.product_name));
    }
    function collect() {
        model.tableId = table.value;
        model.label = name.value.trim();
        model.guests = Number(guests.value);
        model.notes = notes.value;
        if (!Number.isInteger(model.guests) || model.guests < 1 || model.guests > 999) fail("Introduce entre 1 y 999 comensales.");
        model.send = send.checked;
        model.pay = pay.checked;
        model.method = method.value;
        model.cashSession = cash.value;
        model.amount = amount.value;
        model.reference = reference.value;
        return model;
    }
    async function commit() {
        collect();
        const saved = await store.changeDraft(d.id, d.key, d.revision, old => {
            if (old.state !== "draft") fail("Este borrador ya está en cola.");
            return model;
        });
        dirty = false;
        announce();
        return saved;
    }
    target.addEventListener("change", () => guard(async () => {
        collect();
        const o = snapshot.orders.find(o => o.id === target.value && o.eligible);
        model.target = o ? {
            id: o.id,
            version: o.version
        } : null;
        model.orderId = o ? o.id : id();
        model.base = o ? structuredClone(o.quote) : null;
        model = await commit();
        await redraw();
    }));
    const lines = node("div");
    for (const l of model.lines) {
        const row = node("article", "", "line");
        row.append(node("strong", l.quantity + " × " + l.name + " · " + money(lineAmounts(l, l.quantity, model.include).total)));
        if (l.notes) row.append(node("p", l.notes));
        row.append(button("Quitar línea", async () => {
            model.lines = model.lines.filter(x => x.id !== l.id);
            await commit();
            await redraw();
        }));
        lines.append(row);
    }
    form.append(lines);
    const search = input("", "search");
    search.placeholder = "Buscar producto o categoría";
    const products = document.createElement("select");
    products.id = "offline-product";
    function filterProducts() {
        products.replaceChildren();
        let filtered = snapshot.products.filter(p => (p.name + " " + p.category).toLocaleLowerCase("es").includes(search.value.toLocaleLowerCase("es")));
        for (const p of filtered.slice(0, 100)) option(products, p.id, p.category + " · " + p.name + " · " + money(p.unit_price_cents));
        if (filtered.length > 100) option(products, "", "Busca para ver más productos");
    }
    search.addEventListener("input", filterProducts);
    filterProducts();
    const quantity = input("1", "text", 15);
    quantity.inputMode = "decimal";
    quantity.id = "offline-quantity";
    const lineNotes = input("", "text", 2e3);
    lineNotes.id = "offline-line-notes";
    form.append(label("Buscar en la copia del catálogo", search), label("Producto", products), label("Cantidad", quantity), label("Nota de esta línea", lineNotes), button("Añadir línea y guardar", async () => {
        if (model.lines.length >= 100) fail("Máximo 100 líneas nuevas por borrador.");
        const p = snapshot.products.find(p => p.id === products.value);
        if (!p) fail("Selecciona un producto.");
        lineAmounts(p, quantity.value, model.include);
        model.lines.push({
            id: id(),
            product_id: p.id,
            quantity: quantity.value.trim().replace(",", "."),
            notes: lineNotes.value,
            name: p.name,
            unit_price_cents: p.unit_price_cents,
            tax_rate: p.tax_rate,
            station: p.station
        });
        await commit();
        await redraw();
    }));
    const totals = draftTotals(model);
    form.append(node("p", "Base " + money(totals.net) + " · IVA " + money(totals.tax)), node("p", "Total provisional: " + money(totals.total), "total"));
    const send = input("", "checkbox");
    send.checked = model.send;
    form.append(label("Enviar las líneas nuevas a cocina/barra al sincronizar", send));
    const pay = input("", "checkbox");
    pay.checked = model.pay;
    pay.disabled = !snapshot.can_collect;
    form.append(label("Registrar un pago ya recibido, pendiente de confirmar en el TPV", pay));
    const paymentGroup = document.createElement("fieldset");
    paymentGroup.hidden = !pay.checked;
    const method = document.createElement("select");
    for (const m of snapshot.payment_methods) option(method, m, METHODS[m]);
    method.value = model.method;
    const cash = document.createElement("select");
    option(cash, "", "Selecciona una caja abierta en la copia");
    for (const s of snapshot.cash_sessions) option(cash, s.id, s.name);
    cash.value = model.cashSession;
    const amount = input(model.amount, "text", 15);
    amount.inputMode = "decimal";
    const reference = input(model.reference, "text", 120);
    paymentGroup.append(label("Medio confirmado externamente", method), label("Caja de destino", cash), label("Importe realmente recibido en euros (exacto, sin propina)", amount), label("Referencia del pago externo, si existe", reference), node("p", "Registra solo pagos realmente recibidos. Este módulo no ejecuta pagos bancarios. Si la caja se cierra, el envío completo quedará pendiente de revisión."));
    form.append(paymentGroup);
    pay.addEventListener("change", () => {
        paymentGroup.hidden = !pay.checked;
    });
    form.addEventListener("input", () => {
        dirty = true;
    });
    form.addEventListener("change", () => {
        dirty = true;
    });
    const save = node("button", "Guardar borrador");
    save.type = "submit";
    form.addEventListener("submit", ev => {
        ev.preventDefault();
        guard(async () => {
            await commit();
            await redraw();
            tell("Borrador guardado en este dispositivo.");
        });
    });
    const actions = node("div", "", "actions");
    actions.append(save, button("Guardar y poner en cola", async () => {
        const saved = await commit();
        const total = draftTotals(saved);
        if (!saved.lines.length && !saved.pay) fail("Añade productos o un pago.");
        if (saved.pay) {
            if (!snapshot.can_collect) fail("Este perfil no puede registrar cobros.");
            if (!UUID.test(saved.cashSession)) fail("Selecciona una caja.");
            const cents = integerDecimal(saved.amount, 2);
            if (cents !== BigInt(total.total) || cents <= 0n) fail("El importe recibido debe coincidir con el total. Los pagos parciales o combinados se realizan en línea.");
            if (!snapshot.payment_methods.includes(saved.method)) fail("Selecciona un medio de pago habilitado.");
        }
        if (!confirm("¿Poner en cola " + money(total.total) + "?" + (saved.pay ? " Has declarado haber recibido este pago." : "") + " El contenido quedará bloqueado hasta la confirmación o rechazo del servidor.")) {
            await redraw();
            return;
        }
        const payload = {
            order_id: saved.orderId,
            table_id: saved.tableId || null,
            label: saved.label,
            guests: saved.guests,
            notes: saved.notes,
            lines: structuredClone(saved.lines),
            send: saved.send,
            prices_include_tax: saved.include,
            expected_total_cents: total.total,
            payment: saved.pay ? {
                cash_session_id: saved.cashSession,
                method: saved.method,
                amount_cents: Number(integerDecimal(saved.amount, 2)),
                external_reference: saved.reference
            } : null
        };
        if (saved.target) payload.expected_version = saved.target.version;
        if ((new TextEncoder).encode(JSON.stringify(payload)).length > 25e4) fail("Borrador demasiado grande. Reduce sus notas o líneas.");
        await store.changeDraft(saved.id, saved.key, saved.revision, old => ({
            ...old,
            state: "queued",
            payload: payload,
            operationId: id(),
            clientCreatedAt: old.createdAt,
            deviceId: snapshot.device_id,
            actorId: snapshot.actor_id,
            businessId: snapshot.business_id
        }));
        dirty = false;
        announce();
        await redraw();
        tell("Guardado en cola. Pendiente de confirmación por Supabase.");
        if ($("auto").checked && navigator.onLine !== false) await synchronize();
    }), button("Descartar borrador local", async () => {
        if (!confirm("¿Descartar este borrador local? No se ha enviado al servidor.")) return;
        await store.changeDraft(d.id, d.key, d.revision, old => ({
            ...old,
            state: "cancelled"
        }));
        dirty = false;
        announce();
        await redraw();
    }));
    form.append(actions);
    e.append(form);
}

export async function synchronize() {
    if (running) return;
    if (!confirmLeave()) return;
    const s = scope();
    running = true;
    controls();
    const run = async () => {
        const a = await connect();
        if (a.status !== "authenticated" || a.user.id !== s.actor_id || a.business.id !== s.business_id) fail("Verifica la sesión con el mismo usuario y negocio que creó la cola.");
        for (const d of await store.listDrafts(s.key)) {
            if (![ "queued", "sending" ].includes(d.state)) continue;
            if (!same(s) || navigator.onLine === false || snapshot?.key !== s.key || store.unlockedScope() !== s.key) break;
            let current;
            try {
                current = await store.changeDraft(d.id, d.key, d.revision, old => ({
                    ...old,
                    state: "sending"
                }));
            } catch {
                continue;
            }
            let result;
            try {
                result = await rpc("tpv_sync_offline_draft", {
                    p_operation_id: d.operationId,
                    p_business_id: d.businessId,
                    p_device_id: d.deviceId,
                    p_payload: d.payload,
                    p_client_created_at: d.clientCreatedAt
                }, s.actor_id);
                if (!result || result.operation_id !== d.operationId || result.command !== "offline.bundle" || result.order_id !== d.orderId) fail("Respuesta sin confirmar. Se conservará la misma operación para reintentar.");
            } catch (error) {
                const rejected = [ "40001", "23505", "23503", "23514", "P0001", "22003", "22P02" ].includes(error.code);
                await store.changeDraft(d.id, d.key, current.revision, old => ({
                    ...old,
                    state: rejected ? "blocked" : "queued",
                    error: (error.code ? error.code + ": " : "") + (error.message || "Sin respuesta del servidor.")
                }));
                announce();
                if (snapshot?.key === s.key) await redraw();
                if (!rejected) break;
                continue;
            }
            await store.changeDraft(d.id, d.key, current.revision, old => ({
                ...old,
                state: "synced",
                result: result,
                error: null
            }));
            announce();
        }
    };
    try {
        if (navigator.locks) await navigator.locks.request("swp-offline-sync:" + s.key, {
            ifAvailable: true
        }, async lock => {
            if (lock) await run(); else tell("Otra pestaña está sincronizando esta cola.");
        }); else await run();
        if (snapshot?.key === s.key) {
            await redraw();
            const all = await store.listDrafts(s.key);
            tell("Sincronización revisada. " + all.filter(d => d.state === "synced").length + " confirmadas; " + all.filter(d => [ "queued", "sending", "blocked" ].includes(d.state)).length + " pendientes o en revisión.");
        }
    } finally {
        running = false;
        controls();
    }
}

function printDraft(d) {
    const win = window.open("", "_blank");
    if (!win) fail("Permite ventanas emergentes para exportar el registro.");
    const doc = win.document;
    doc.documentElement.lang = "es";
    doc.title = "Registro provisional " + d.id;
    doc.body.append(doc.createElement("h1"));
    doc.body.firstChild.textContent = "REGISTRO LOCAL · SIN VALOR FISCAL";
    for (const text of [ "No confirma recepción por cocina ni cobro por Supabase.", snapshot.business_name, "ID local: " + d.id, "Estado: " + LABEL[d.state], ...d.lines.map(l => l.quantity + " × " + l.name + (l.notes ? " · " + l.notes : "")), "Total provisional: " + money(draftTotals(d).total) ]) {
        const p = doc.createElement("p");
        p.textContent = text;
        doc.body.append(p);
    }
    const b = doc.createElement("button");
    b.textContent = "Imprimir / Guardar como PDF";
    b.onclick = () => win.print();
    doc.body.prepend(b);
}

async function exportLocal() {
    const s = scope(), all = await store.listDrafts(s.key);
    const blob = new Blob([ JSON.stringify({
        format: "swp-offline-record-v1",
        exportedAt: (new Date).toISOString(),
        snapshot: s,
        drafts: all
    }, null, 2) ], {
        type: "application/json"
    });
    const url = URL.createObjectURL(blob), a = document.createElement("a");
    a.href = url;
    a.download = "SWP_registro_local_" + (new Date).toISOString().replaceAll(":", "-") + ".json";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1e3);
    tell("Registro exportado para consulta y recuperación manual. No incluye contraseñas ni tokens y no se importa automáticamente.");
}

async function boot() {
    $("verify").onclick = () => guard(verify);
    $("prepare").onclick = () => guard(prepare);
    $("sync").onclick = () => guard(synchronize);
    $("export").onclick = () => guard(exportLocal);
    $("refresh").onclick = () => guard(async () => {
        if (confirmLeave()) {
            dirty = false;
            await redraw();
        }
    });
    $("new").onclick = () => guard(async () => {
        if (confirmLeave()) await saveNew(newDraft(scope()));
    });
    $("lock").onclick = () => {
        if (!confirmLeave()) return;
        store.clearOfflineUnlocks();
        snapshot = null;
        selected = null;
        dirty = false;
        $("drafts").replaceChildren();
        $("editor").replaceChildren();
        tell("Datos locales bloqueados. Los pendientes se conservan; vuelve a verificar con internet para abrirlos.");
        controls();
    };
    $("theme").onchange = () => {
        const v = $("theme").value;
        if (v === "system") delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = v;
    };
    $("business").onchange = () => guard(async () => {
        if (confirmLeave()) {
            await auth.selectBusiness($("business").value);
            controls();
        }
    });
    window.addEventListener("beforeunload", e => {
        if (dirty) {
            e.preventDefault();
            e.returnValue = "";
        }
    });
    window.addEventListener("offline", () => {
        tell("Sin conexión. Puedes seguir guardando borradores locales. Cocina y barra aún no los reciben.");
        controls();
    });
    window.addEventListener("online", () => {
        tell("Red disponible. Verifica la sesión o sincroniza los pendientes.");
        controls();
        if ($("auto").checked && snapshot && !dirty) guard(synchronize);
    });
    channel?.addEventListener("message", () => {
        if (snapshot && !dirty && !running) guard(redraw);
    });
    window.addEventListener("storage", e => {
        let changed = false;
        if (e.key?.includes(":auth:")) {
            try {
                changed = e.newValue === null || snapshot && JSON.parse(e.newValue)?.user?.id !== snapshot.actor_id;
            } catch {
                changed = true;
            }
        }
        if (changed) {
            store.clearOfflineUnlocks();
            snapshot = null;
            selected = null;
            dirty = false;
            $("drafts").replaceChildren();
            $("editor").replaceChildren();
            controls();
        }
    });
    const key = store.unlockedScope();
    if (key) {
        const cached = await store.getSnapshot(key);
        if (cached && (!requestedBusiness() || cached.business_id === requestedBusiness())) {
            checkedSnapshot(cached);
            snapshot = cached;
            await redraw();
        }
    }
    controls();
    tell(snapshot ? "Copia local abierta. Los permisos remotos se comprobarán antes de sincronizar." : "Verifica tu sesión y prepara este equipo mientras tengas internet.");
}

void boot().catch(e => tell(e.message));
