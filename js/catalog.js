import * as auth from "./auth.js";

import * as db from "./db.js";

import { getLocalDeviceId } from "./devices.js";

import { confirmAction } from "./ui.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ENTITIES = {
    categories: {
        table: "tpv_categories",
        command: "category.save",
        permission: "catalog.manage",
        fields: [ "name", "sort_order", "color", "active" ],
        columns: "id,business_id,name,sort_order,color,active,version,updated_at"
    },
    taxes: {
        table: "tpv_tax_rates",
        command: "tax.save",
        permission: "settings.manage",
        fields: [ "name", "rate", "active" ],
        columns: "id,business_id,name,rate,active,version,updated_at"
    },
    products: {
        table: "tpv_products",
        command: "product.save",
        permission: "catalog.manage",
        fields: [ "name", "category_id", "tax_rate_id", "sku", "barcode", "description", "unit_price_cents", "unit", "preparation_station", "track_stock", "minimum_stock", "sort_order", "active" ],
        columns: "id,business_id,name,category_id,tax_rate_id,sku,barcode,description,unit_price_cents,unit,preparation_station,track_stock,stock_quantity,minimum_stock,sort_order,active,version,updated_at"
    }
};

const BUSINESS_COLUMNS = "id,currency,prices_include_tax,allow_negative_stock,version,updated_at";

let databasePromise = null;

export class CatalogError extends Error {
    constructor(message, code = "CATALOG_ERROR") {
        super(message);
        this.name = "CatalogError";
        this.code = code;
    }
}

function context(permission = "catalog.read") {
    auth.requirePermission(permission);
    auth.requirePermission("catalog.read");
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
    if (now.businessId !== ctx.businessId || now.actorId !== ctx.actorId) throw new CatalogError("La sesión o el negocio han cambiado.", "CONTEXT_CHANGED");
}

function uuid() {
    if (!globalThis.crypto?.randomUUID) throw new CatalogError("Utiliza HTTPS o localhost para guardar cambios.", "SECURE_CONTEXT");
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
    if (typeof value === "number" && !Number.isSafeInteger(value) || !/^[1-9][0-9]{0,17}$/.test(String(value))) throw new CatalogError("Versión no válida. Actualiza los datos antes de editar.", "INVALID_VERSION");
    return String(value);
}

function text(value, label, max, required = false) {
    if (typeof value !== "string" || value.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value) || required && !value.trim()) throw new CatalogError("Revisa " + label + ".", "INVALID_DATA");
    return value;
}

function fixed(value, places, max, signed = false) {
    const match = new RegExp("^(" + (signed ? "-?" : "") + ")([0-9]{1,10})(?:[.,]([0-9]{1," + places + "}))?$").exec(String(value).trim());
    if (!match) throw new CatalogError("Usa un número decimal sin millares, con hasta " + places + " decimales.", "INVALID_DECIMAL");
    const amount = Number(match[2]) * 10 ** places + Number((match[3] || "").padEnd(places, "0"));
    if (!Number.isSafeInteger(amount) || amount > max) throw new CatalogError("Cantidad fuera del rango admitido.", "INVALID_DECIMAL");
    return amount === 0 ? 0 : match[1] ? -amount : amount;
}

function decimal(value, places) {
    const abs = Math.abs(value);
    return (value < 0 ? "-" : "") + Math.floor(abs / 10 ** places) + "." + String(abs % 10 ** places).padStart(places, "0");
}

export function parsePrice(value) {
    return fixed(value, 2, 999999999999);
}

export function parseQuantity(value) {
    return decimal(fixed(value, 3, 1e9, true), 3);
}

function quantityNumber(value) {
    return fixed(value, 3, 999999999999, true);
}

function formatQuantity(value) {
    return new Intl.NumberFormat("es-ES", {
        maximumFractionDigits: 3
    }).format(quantityNumber(value) / 1e3);
}

function priceText(cents) {
    return new Intl.NumberFormat("es-ES", {
        style: "currency",
        currency: "EUR"
    }).format(Number(cents) / 100);
}

function orderOf(value) {
    if (!Number.isInteger(value) || value < -2147483648 || value > 2147483647) throw new CatalogError("El orden debe ser un entero válido.", "INVALID_DATA");
}

function rowOf(kind, row, ctx) {
    if (!row || !UUID.test(row.id) || row.business_id !== ctx.businessId || typeof row.name !== "string" || typeof row.active !== "boolean") throw new CatalogError("El catálogo recibido no es válido.", "INVALID_RESPONSE");
    const result = {
        ...row,
        version: versionOf(row.version)
    };
    if (kind === "products") {
        result.unit_price_cents = Number(row.unit_price_cents);
        if (!Number.isSafeInteger(result.unit_price_cents) || result.unit_price_cents < 0 || result.unit_price_cents > 999999999999 || !UUID.test(row.category_id) || !UUID.test(row.tax_rate_id)) throw new CatalogError("Precio o referencias no válidos.", "INVALID_RESPONSE");
        quantityNumber(row.stock_quantity);
        quantityNumber(row.minimum_stock);
    }
    if (kind === "taxes") fixed(row.rate, 4, 1e6);
    return freeze(result);
}

function validate(kind, data, create = false) {
    const definition = ENTITIES[kind];
    if (!definition || !data || Array.isArray(data) || typeof data !== "object" || !Object.keys(data).length || Object.keys(data).some(key => !definition.fields.includes(key))) throw new CatalogError("Datos de catálogo no válidos.", "INVALID_DATA");
    if (create && !("name" in data)) throw new CatalogError("Indica el nombre del registro.", "INVALID_DATA");
    if ("name" in data) text(data.name, "el nombre", 120, true);
    if ("active" in data && typeof data.active !== "boolean") throw new CatalogError("Estado no válido.", "INVALID_DATA");
    if ("sort_order" in data) orderOf(data.sort_order);
    if (kind === "categories" && "color" in data && !/^#[0-9a-f]{6}$/i.test(data.color)) throw new CatalogError("Color no válido.", "INVALID_DATA");
    if (kind === "taxes") {
        if (create && !("rate" in data)) throw new CatalogError("Indica el porcentaje de IVA.", "INVALID_DATA");
        if ("rate" in data) fixed(data.rate, 4, 1e6);
    }
    if (kind === "products") {
        for (const key of [ "category_id", "tax_rate_id" ]) if ((create || key in data) && !UUID.test(data[key])) throw new CatalogError("Selecciona una categoría y un tipo de IVA.", "INVALID_DATA");
        if ((create || "unit_price_cents" in data) && (!Number.isSafeInteger(data.unit_price_cents) || data.unit_price_cents < 0 || data.unit_price_cents > 999999999999)) throw new CatalogError("Precio no válido: se necesitan céntimos enteros.", "INVALID_DATA");
        for (const key of [ "sku", "barcode" ]) if (key in data && data[key] !== null) text(data[key], key, 80);
        if ("description" in data) text(data.description, "la descripción", 500);
        if ("unit" in data) text(data.unit, "la unidad", 20, true);
        if ("preparation_station" in data && ![ "bar", "kitchen", "none" ].includes(data.preparation_station)) throw new CatalogError("Destino de preparación no válido.", "INVALID_DATA");
        if ("track_stock" in data && typeof data.track_stock !== "boolean") throw new CatalogError("Control de stock no válido.", "INVALID_DATA");
        if ("minimum_stock" in data) fixed(data.minimum_stock, 3, 999999999999);
    }
}

function kindFor(command) {
    return Object.keys(ENTITIES).find(key => ENTITIES[key].command === command);
}

function permissionFor(command) {
    return command === "inventory.adjust" ? "inventory.manage" : ENTITIES[kindFor(command)]?.permission;
}

function stockPayload(payload) {
    if (!payload || Object.keys(payload).some(key => ![ "product_id", "expected_version", "kind", "quantity_delta", "reason" ].includes(key)) || !UUID.test(payload.product_id) || ![ "opening", "purchase", "waste", "adjustment" ].includes(payload.kind)) throw new CatalogError("Movimiento de stock no válido.", "INVALID_DATA");
    versionOf(payload.expected_version);
    text(payload.reason, "el motivo del movimiento", 300, true);
    const amount = fixed(payload.quantity_delta, 3, 1e9, true);
    if (!amount || [ "opening", "purchase" ].includes(payload.kind) && amount < 0 || payload.kind === "waste" && amount > 0) throw new CatalogError("La entrada debe ser positiva y la merma negativa. Un ajuste admite ambos signos.", "INVALID_DATA");
}

async function readRows(kind, ctx, {signal: signal, since: since = null, ids: ids = null} = {}) {
    const definition = ENTITIES[kind], client = await db.getClient();
    check(ctx);
    let last = null;
    const rows = [];
    do {
        let query = client.from(definition.table).select(definition.columns).eq("business_id", ctx.businessId).order("id").limit(500);
        if (last) query = query.gt("id", last);
        if (since) query = query.gte("updated_at", since);
        if (ids) query = query.in("id", ids);
        if (signal) query = query.abortSignal(signal);
        const {data: data, error: error} = await query;
        check(ctx);
        if (error || !Array.isArray(data)) throw new CatalogError("No se pudo consultar el catálogo. Revisa la conexión y los permisos.", "READ_FAILED");
        if (!data.length) break;
        const next = data[data.length - 1].id;
        if (!UUID.test(next) || last && next <= last) throw new CatalogError("La paginación del catálogo no avanzó correctamente.", "INVALID_RESPONSE");
        rows.push(...data.map(row => rowOf(kind, row, ctx)));
        last = next;
    } while (true);
    return rows;
}

async function readBusiness(ctx, signal) {
    const client = await db.getClient();
    check(ctx);
    let query = client.from("tpv_businesses").select(BUSINESS_COLUMNS).eq("id", ctx.businessId).single();
    if (signal) query = query.abortSignal(signal);
    const {data: data, error: error} = await query;
    check(ctx);
    if (error || !data || data.id !== ctx.businessId || typeof data.prices_include_tax !== "boolean") throw new CatalogError("No se pudieron consultar las preferencias de precios.", "READ_FAILED");
    if (data.currency !== "EUR") throw new CatalogError("Esta versión del catálogo utiliza euros. Revisa la moneda del negocio.", "UNSUPPORTED_CURRENCY");
    return freeze(data);
}

export async function loadCatalog({signal: signal} = {}) {
    const ctx = context();
    const [categories, taxes, products, business] = await Promise.all([ readRows("categories", ctx, {
        signal: signal
    }), readRows("taxes", ctx, {
        signal: signal
    }), readRows("products", ctx, {
        signal: signal
    }), readBusiness(ctx, signal) ]);
    check(ctx);
    return freeze({
        categories: categories,
        taxes: taxes,
        products: products,
        business: business
    });
}

export function isSellable(product, snapshot) {
    return product.active && snapshot.categories.some(c => c.id === product.category_id && c.active) && snapshot.taxes.some(t => t.id === product.tax_rate_id && t.active);
}

export function watchCatalog(listener, {onError: onError = () => {}, onStatus: onStatus = () => {}} = {}) {
    const ctx = context(), maps = {
        categories: new Map,
        taxes: new Map,
        products: new Map
    };
    let business = null, ready = false, disposed = false, queued = false, fullWanted = false, request, client, channel, timer, poll, lastFull = 0;
    const hints = new Map, events = new AbortController;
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
            categories: [ ...maps.categories.values() ],
            taxes: [ ...maps.taxes.values() ],
            products: [ ...maps.products.values() ],
            business: business
        }));
    }
    function since(kind) {
        const max = [ ...maps[kind].values() ].reduce((value, row) => Math.max(value, Date.parse(row.updated_at) || 0), 0);
        return max ? new Date(max - 3e5).toISOString() : null;
    }
    function merge(kind, row) {
        const old = maps[kind].get(row.id);
        if (!old || BigInt(row.version) >= BigInt(old.version)) maps[kind].set(row.id, row);
    }
    function mergeBusiness(row) {
        if (!business || BigInt(versionOf(row.version)) >= BigInt(versionOf(business.version))) business = row;
    }
    async function refresh(full = true) {
        if (!alive()) return;
        if (request) {
            queued = true;
            fullWanted ||= full;
            return request;
        }
        const force = full || !ready || Date.now() - lastFull > 6e5;
        request = (async () => {
            try {
                const [categories, taxes, products, nextBusiness] = await Promise.all([ ...Object.keys(ENTITIES).map(kind => readRows(kind, ctx, {
                    signal: events.signal,
                    since: force ? null : since(kind)
                })), readBusiness(ctx, events.signal) ]);
                if (!alive()) return;
                for (const [kind, rows] of Object.entries({
                    categories: categories,
                    taxes: taxes,
                    products: products
                })) {
                    rows.forEach(row => merge(kind, row));
                }
                mergeBusiness(nextBusiness);
                ready = true;
                if (force) lastFull = Date.now();
                emit();
            } catch (error) {
                if (alive()) onError(error);
            } finally {
                request = null;
                if (queued && alive()) {
                    const next = fullWanted;
                    queued = fullWanted = false;
                    void refresh(next);
                } else if (ready && hints.size && alive()) {
                    clearTimeout(timer);
                    timer = setTimeout(() => void flush(), 180);
                }
            }
        })();
        return request;
    }
    async function flush() {
        if (!alive()) return;
        if (!ready || request) {
            if (!request) void refresh();
            return;
        }
        const batch = [ ...hints ];
        hints.clear();
        try {
            for (const [kind, ids] of batch) {
                if (kind === "business") {
                    mergeBusiness(await readBusiness(ctx, events.signal));
                    continue;
                }
                if (!ids.size || ids.size > 100) {
                    await refresh();
                    return;
                }
                const rows = await readRows(kind, ctx, {
                    signal: events.signal,
                    ids: [ ...ids ]
                });
                if (!alive()) return;
                rows.forEach(row => merge(kind, row));
            }
            emit();
        } catch (error) {
            if (alive()) onError(error);
        }
    }
    function hint(kind, payload) {
        const id = payload.new?.id;
        if (!hints.has(kind)) hints.set(kind, new Set);
        if (UUID.test(id)) hints.get(kind).add(id);
        clearTimeout(timer);
        timer = setTimeout(() => void flush(), 180);
    }
    void (async () => {
        client = await db.getClient();
        if (!alive()) return;
        channel = client.channel("catalog:" + ctx.businessId + ":" + uuid());
        for (const [kind, definition] of Object.entries(ENTITIES)) for (const event of [ "INSERT", "UPDATE" ]) channel.on("postgres_changes", {
            event: event,
            schema: "public",
            table: definition.table,
            filter: "business_id=eq." + ctx.businessId
        }, payload => hint(kind, payload));
        channel.on("postgres_changes", {
            event: "UPDATE",
            schema: "public",
            table: "tpv_businesses",
            filter: "id=eq." + ctx.businessId
        }, payload => hint("business", payload));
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
        if (document.visibilityState !== "hidden") void refresh(false);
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
            if (channel && client) void client.removeChannel(channel).catch(() => {});
        }
    });
}

function openDatabase() {
    if (!databasePromise) databasePromise = new Promise((resolve, reject) => {
        let request, failed = false;
        const fail = () => {
            failed = true;
            reject(new CatalogError("Permite el almacenamiento del sitio para conservar el cambio antes de enviarlo.", "STORAGE"));
        };
        try {
            request = indexedDB.open("swp-tpv-catalog-v1", 1);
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
        tx.onabort = () => reject(failure || new CatalogError("No se pudo utilizar el registro local del cambio pendiente.", "STORAGE"));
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
        const channel = new BroadcastChannel("swp-catalog:" + ctx.prefix);
        channel.postMessage("changed");
        channel.close();
    } catch {}
}

function pendingOf(value, ctx) {
    if (!value) return null;
    if (value.key !== ctx.key || value.actorId !== ctx.actorId || value.businessId !== ctx.businessId || !UUID.test(value.operationId) || !UUID.test(value.deviceId) || !permissionFor(value.command) || typeof value.uncertain !== "boolean" || !Number.isFinite(Date.parse(value.clientCreatedAt))) throw new CatalogError("El cambio pendiente no es válido y no se enviará.", "INVALID_PENDING");
    if (value.command === "inventory.adjust") stockPayload(value.payload); else {
        const p = value.payload;
        if (!p || !UUID.test(p.id) || Object.keys(p).some(key => ![ "id", "expected_version", "data" ].includes(key))) throw new CatalogError("Petición pendiente no válida.", "INVALID_PENDING");
        if ("expected_version" in p) versionOf(p.expected_version);
        validate(kindFor(value.command), p.data, !("expected_version" in p));
    }
    return value;
}

export async function getPendingCatalogOperation() {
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
    check(ctx, permissionFor(command.command));
    pendingOf(command, ctx);
    let received = false;
    try {
        const response = await db.executeOperation({
            ...command,
            expectedActorId: ctx.actorId
        });
        received = true;
        const id = command.payload.id || command.payload.product_id;
        if (response.command !== command.command || response.data?.id !== id) throw new CatalogError("No se pudo confirmar el resultado. Reintenta el mismo cambio.", "UNCONFIRMED");
        rowOf(command.command === "inventory.adjust" ? "products" : kindFor(command.command), response.data.after || response.data.product, ctx);
        await editPending(ctx, command.operationId, () => null);
        check(ctx, permissionFor(command.command));
        return freeze(response.data);
    } catch (error) {
        if ([ "CONFLICTO_VERSION", "23505", "23503", "23514", "P0001" ].includes(error.code)) await editPending(ctx, command.operationId, () => null); else if (error.outcomeUnknown || received || error.code === "STORAGE") await editPending(ctx, command.operationId, old => ({
            ...old,
            uncertain: true
        })); else await editPending(ctx, command.operationId, old => old.uncertain ? old : null);
        if (error.code === "23505") throw new CatalogError(command.command === "category.save" ? "Ya existe una categoría con ese nombre, aunque esté desactivada." : "Ya existe ese código SKU en el negocio.", "DUPLICATE");
        throw error;
    }
}

async function prepare(command, payload) {
    const ctx = context(permissionFor(command)), deviceId = await getLocalDeviceId();
    check(ctx);
    if (!deviceId) throw new CatalogError("Registra este navegador en Equipos antes de guardar.", "DEVICE_REQUIRED");
    const value = {
        key: ctx.key,
        actorId: ctx.actorId,
        businessId: ctx.businessId,
        deviceId: deviceId,
        operationId: uuid(),
        command: command,
        payload: structuredClone(payload),
        clientCreatedAt: (new Date).toISOString(),
        uncertain: false
    };
    pendingOf(value, ctx);
    await journal(ctx, old => {
        if (old) throw new CatalogError("Resuelve primero el cambio de catálogo pendiente de confirmar.", "PENDING_OPERATION");
        return value;
    });
    ping(ctx);
    return send(ctx, value);
}

async function saveEntity(kind, {id: id = null, version: version = null, data: data}) {
    context(ENTITIES[kind].permission);
    const clean = structuredClone(data);
    validate(kind, clean, !id);
    if ("name" in clean) clean.name = clean.name.trim();
    if (kind === "taxes" && "rate" in clean) clean.rate = decimal(fixed(clean.rate, 4, 1e6), 4);
    if (kind === "products") {
        if ("minimum_stock" in clean) clean.minimum_stock = decimal(fixed(clean.minimum_stock, 3, 999999999999), 3);
        for (const key of [ "sku", "barcode" ]) if (typeof clean[key] === "string") clean[key] = clean[key].trim() || null;
    }
    const payload = {
        id: id || uuid(),
        data: clean
    };
    if (!UUID.test(payload.id)) throw new CatalogError("Identificador no válido.", "INVALID_DATA");
    if (id) payload.expected_version = versionOf(version);
    return prepare(ENTITIES[kind].command, payload);
}

export const saveCategory = data => saveEntity("categories", data);

export const saveTaxRate = data => saveEntity("taxes", data);

export const saveProduct = data => saveEntity("products", data);

export async function adjustInventory({productId: productId, version: version, kind: kind, quantityDelta: quantityDelta, reason: reason}) {
    context("inventory.manage");
    const payload = {
        product_id: productId,
        expected_version: versionOf(version),
        kind: kind,
        quantity_delta: parseQuantity(quantityDelta),
        reason: reason
    };
    stockPayload(payload);
    return prepare("inventory.adjust", payload);
}

export async function retryPendingCatalogOperation() {
    const ctx = context(), value = pendingOf(await journal(ctx), ctx);
    if (!value) throw new CatalogError("No hay cambios pendientes de catálogo.", "NO_PENDING");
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
    return [ ...rows ].sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0) || a.name.localeCompare(b.name, "es"));
}

export function mountCatalog(container) {
    const ctx = context(), events = new AbortController;
    let disposed = false, snapshot = null, pending = null, pendingNumber = 0, busy = false, tab = "products", pageIndex = 0, editor = null, broadcast, stopAuth;
    const root = el("div", "catalog-page"), header = el("header", "app-page-heading");
    header.append(el("p", "swp-eyebrow", "LA CARTA DE TU BAR"));
    const title = el("h1", "", "Catálogo");
    title.id = "view-title";
    title.tabIndex = -1;
    header.append(title, el("p", "app-lead", ""));
    const feedback = el("p", "catalog-message", "Consultando el catálogo…");
    feedback.id = "catalog-feedback";
    feedback.setAttribute("role", "status");
    const tools = el("div", "swp-actions catalog-tools"), reload = button("Actualizar catálogo"), sync = el("span", "app-small", "Preparando actualización automática…");
    reload.id = "catalog-reload";
    tools.append(reload, sync);
    const pendingPanel = el("section", "swp-card catalog-pending");
    pendingPanel.id = "catalog-pending";
    pendingPanel.hidden = true;
    const retry = button("Reintentar el mismo cambio", true);
    retry.id = "catalog-retry";
    pendingPanel.append(el("h2", "", "Cambio pendiente de confirmar"), el("p", "", "El último cambio aún no tiene confirmación. Reintenta con la misma cuenta antes de guardar otro."), retry);
    const metrics = el("div", "catalog-metrics"), tabs = el("nav", "catalog-tabs");
    tabs.setAttribute("aria-label", "Secciones del catálogo");
    for (const [key, label] of [ [ "products", "Productos" ], [ "categories", "Categorías" ], [ "taxes", "Tipos de IVA" ] ]) {
        const b = button(label);
        b.dataset.tab = key;
        on(b, "click", () => {
            tab = key;
            pageIndex = 0;
            render();
        });
        tabs.append(b);
    }
    const filters = el("div", "catalog-filters"), searchLabel = el("label", "swp-field", "Buscar producto"), search = el("input", "swp-input");
    search.id = "catalog-search";
    search.type = "search";
    search.maxLength = 100;
    search.placeholder = "Nombre, SKU o código de barras";
    searchLabel.htmlFor = search.id;
    const categoryLabel = el("label", "swp-field", "Categoría"), category = el("select", "swp-input");
    category.id = "catalog-category-filter";
    categoryLabel.htmlFor = category.id;
    const searchGroup = el("div"), categoryGroup = el("div");
    searchGroup.append(searchLabel, search);
    categoryGroup.append(categoryLabel, category);
    const inactiveLabel = el("label", "catalog-checkbox"), inactive = el("input");
    inactive.id = "catalog-show-inactive";
    inactive.type = "checkbox";
    inactiveLabel.append(inactive, document.createTextNode("Mostrar desactivados / no disponibles"));
    filters.append(searchGroup, categoryGroup, inactiveLabel);
    const sectionTools = el("div", "catalog-section-tools"), sectionTitle = el("h2"), create = button("Nuevo producto", true);
    create.id = "catalog-create";
    sectionTools.append(sectionTitle, create);
    const list = el("div", "catalog-list");
    list.id = "catalog-list";
    const pager = el("div", "swp-actions catalog-pager"), previous = button("Anterior"), next = button("Siguiente"), pageText = el("span", "app-small");
    pageText.id = "catalog-page-count";
    pageText.setAttribute("role", "status");
    pager.append(previous, pageText, next);
    on(previous, "click", () => {
        pageIndex -= 1;
        render();
    });
    on(next, "click", () => {
        pageIndex += 1;
        render();
    });
    root.append(header, tools, feedback, pendingPanel, metrics, tabs, filters, sectionTools, list, pager);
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
        reload.disabled = busy;
        pendingPanel.hidden = !pending;
        retry.disabled = busy || !pending || !auth.can(permissionFor(pending.command));
        if (editor) {
            editor.fields.disabled = busy || Boolean(pending);
            editor.cancel.disabled = busy;
            editor.submit.disabled = busy || Boolean(pending) || editor.kind === "products" && editor.priceMode !== snapshot.business.prices_include_tax;
            editor.submit.textContent = busy ? "Guardando…" : "Guardar";
        }
    }
    async function readPending() {
        const number = ++pendingNumber;
        try {
            const value = await getPendingCatalogOperation();
            if (alive() && number === pendingNumber) {
                pending = value;
                controls();
            }
        } catch (error) {
            message(error.message, true);
        }
    }
    function render() {
        if (!alive() || !snapshot) return;
        metrics.replaceChildren();
        const available = snapshot.products.filter(row => isSellable(row, snapshot));
        const low = available.filter(row => row.track_stock && quantityNumber(row.stock_quantity) <= quantityNumber(row.minimum_stock));
        for (const [label, value] of [ [ "Productos disponibles", available.length ], [ "Categorías activas", snapshot.categories.filter(c => c.active).length ], [ "Avisos de stock", low.length ] ]) {
            const box = el("div");
            box.append(el("strong", "", value), el("span", "", label));
            metrics.append(box);
        }
        metrics.append(el("p", "app-small", snapshot.business.prices_include_tax ? "Precios del catálogo con IVA incluido" : "Precios del catálogo sin IVA incluido"));
        tabs.querySelectorAll("button").forEach(b => {
            b.setAttribute("aria-pressed", String(b.dataset.tab === tab));
        });
        filters.hidden = tab !== "products";
        const selected = category.value;
        category.replaceChildren();
        const all = el("option", "", "Todas las categorías");
        all.value = "";
        category.append(all);
        for (const row of sorted(snapshot.categories)) {
            const option = el("option", "", row.name + (row.active ? "" : " · desactivada"));
            option.value = row.id;
            category.append(option);
        }
        category.value = snapshot.categories.some(c => c.id === selected) ? selected : "";
        const definition = ENTITIES[tab];
        create.hidden = !auth.can(definition.permission);
        create.textContent = {
            products: "Nuevo producto",
            categories: "Nueva categoría",
            taxes: "Nuevo tipo de IVA"
        }[tab];
        sectionTitle.textContent = {
            products: "Productos",
            categories: "Categorías",
            taxes: "Tipos de IVA"
        }[tab];
        list.replaceChildren();
        let rows = sorted(snapshot[tab]);
        if (tab === "products") rows = rows.filter(row => (inactive.checked || isSellable(row, snapshot)) && (!category.value || row.category_id === category.value) && normalized(row.name + " " + (row.sku || "") + " " + (row.barcode || "")).includes(normalized(search.value)));
        const total = rows.length;
        pageIndex = Math.max(0, Math.min(pageIndex, Math.ceil(total / 24) - 1));
        previous.disabled = pageIndex === 0;
        next.disabled = (pageIndex + 1) * 24 >= total;
        pager.hidden = total <= 24;
        pageText.textContent = total ? pageIndex * 24 + 1 + "–" + Math.min((pageIndex + 1) * 24, total) + " de " + total : "Sin resultados";
        for (const row of rows.slice(pageIndex * 24, (pageIndex + 1) * 24)) {
            const card = el("section", "swp-card catalog-item");
            card.dataset.entityId = row.id;
            const heading = el("div", "catalog-item-heading");
            heading.append(el("h3", "", row.name));
            const enabled = tab === "products" ? isSellable(row, snapshot) : row.active;
            const badge = el("span", "catalog-badge", enabled ? "Activo" : "No disponible");
            badge.dataset.enabled = String(enabled);
            heading.append(badge);
            card.append(heading);
            if (tab === "products") {
                const cat = snapshot.categories.find(c => c.id === row.category_id), tax = snapshot.taxes.find(t => t.id === row.tax_rate_id);
                card.append(el("p", "catalog-category-name", cat?.name || "Categoría no disponible"), el("strong", "catalog-price", priceText(row.unit_price_cents)), el("p", "app-small", (tax ? new Intl.NumberFormat("es-ES", {
                    maximumFractionDigits: 4
                }).format(Number(tax.rate)) + " % IVA" : "IVA no disponible") + " · " + {
                    bar: "Barra",
                    kitchen: "Cocina",
                    none: "Sin preparación"
                }[row.preparation_station]));
                if (row.active && !cat?.active) card.append(el("p", "app-small", "Categoría desactivada: no disponible para nuevas comandas."));
                if (row.active && !tax?.active) card.append(el("p", "app-small", "Tipo de IVA desactivado: no disponible para nuevas comandas."));
                if (row.sku) card.append(el("p", "app-small", "SKU: " + row.sku));
                if (row.track_stock) {
                    const stock = el("p", "catalog-stock", "Stock: " + formatQuantity(row.stock_quantity) + " " + row.unit + " · mínimo " + formatQuantity(row.minimum_stock));
                    stock.dataset.low = String(quantityNumber(row.stock_quantity) <= quantityNumber(row.minimum_stock));
                    card.append(stock);
                } else card.append(el("p", "app-small", "Sin control de existencias"));
            } else if (tab === "taxes") card.append(el("strong", "catalog-price", new Intl.NumberFormat("es-ES", {
                maximumFractionDigits: 4
            }).format(Number(row.rate)) + " %")); else card.append(el("p", "app-small", "Orden: " + row.sort_order));
            const actions = el("div", "swp-actions catalog-item-actions");
            if (auth.can(definition.permission)) {
                const edit = button("Editar");
                edit.dataset.mutation = "";
                edit.dataset.edit = row.id;
                on(edit, "click", () => openEditor(tab, row));
                const toggle = button(row.active ? "Desactivar" : "Reactivar");
                toggle.dataset.mutation = "";
                toggle.dataset.toggle = row.id;
                on(toggle, "click", () => void perform(async () => {
                    const yes = await confirmAction({
                        title: row.active ? "¿Desactivar este registro?" : "¿Reactivar este registro?",
                        message: row.name + ". No se borra su historial. Los productos con categoría o IVA desactivados no se podrán añadir a nuevas comandas.",
                        confirmLabel: row.active ? "Desactivar" : "Reactivar",
                        danger: row.active,
                        signal: events.signal
                    });
                    return yes ? saveEntity(tab, {
                        id: row.id,
                        version: row.version,
                        data: {
                            active: !row.active
                        }
                    }) : null;
                }));
                actions.append(edit, toggle);
            }
            if (tab === "products" && row.track_stock && auth.can("inventory.manage")) {
                const stock = button("Existencias");
                stock.dataset.mutation = "";
                stock.dataset.stock = row.id;
                on(stock, "click", () => openEditor("stock", row));
                actions.append(stock);
            }
            card.append(actions);
            list.append(card);
        }
        if (!rows.length) {
            const empty = el("div", "catalog-empty");
            empty.append(el("h3", "", tab === "products" ? "Todavía no hay productos en esta vista." : "Todavía no hay registros."));
            empty.append(el("p", "app-small", tab === "products" && auth.can("catalog.manage") ? "Revisa las categorías, crea un tipo de IVA y añade tu primer producto. También puedes cambiar los filtros." : "El catálogo se mostrará cuando haya registros disponibles."));
            list.append(empty);
        }
        if (editor) {
            const kind = editor.kind === "stock" ? "products" : editor.kind, current = editor.row ? snapshot[kind].find(r => r.id === editor.row.id) : null;
            editor.stale.hidden = (!current || current.version === editor.row?.version) && !(editor.kind === "products" && editor.priceMode !== snapshot.business.prices_include_tax);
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
        const permission = kind === "stock" ? "inventory.manage" : ENTITIES[kind].permission;
        if (!alive() || !auth.can(permission) || busy || pending || !snapshot) return;
        closeEditor();
        const dialog = el("dialog", "catalog-dialog");
        dialog.id = "catalog-dialog";
        if (!dialog.showModal) {
            message("Actualiza el navegador para editar el catálogo.", true);
            return;
        }
        const names = {
            products: "producto",
            categories: "categoría",
            taxes: "tipo de IVA",
            stock: "movimiento de existencias"
        };
        const heading = el("h2", "", kind === "stock" ? "Existencias de " + row.name : (row ? "Editar " : "Crear ") + names[kind]);
        heading.id = "catalog-editor-title";
        dialog.setAttribute("aria-labelledby", heading.id);
        const localMessage = el("p", "catalog-message", kind === "stock" ? "Stock actual: " + formatQuantity(row.stock_quantity) + " " + row.unit : "Los cambios se aplican al guardar.");
        localMessage.id = "catalog-editor-message";
        localMessage.setAttribute("role", "status");
        const stale = el("p", "catalog-message", "Este registro o el modo de precios ha cambiado. Cierra y vuelve a abrir el formulario para editar los datos actuales.");
        stale.id = "catalog-editor-stale";
        stale.hidden = true;
        const form = el("form");
        form.method = "post";
        const fields = el("fieldset"), grid = el("div", "catalog-editor-grid"), inputs = {};
        const localEvents = new AbortController;
        function field(key, label, value = "", type = "text", required = false, max = 120) {
            const wrap = el("div", "catalog-field"), l = el("label", "swp-field", label), input = el(type === "textarea" ? "textarea" : "input", "swp-input");
            input.id = "catalog-field-" + key;
            l.htmlFor = input.id;
            if (type !== "textarea") input.type = type;
            input.value = value ?? "";
            input.required = required;
            input.maxLength = max;
            if (type === "number") {
                input.min = "-2147483648";
                input.max = "2147483647";
                input.step = "1";
            }
            wrap.append(l, input);
            grid.append(wrap);
            inputs[key] = input;
            return input;
        }
        function select(key, label, values, value) {
            const wrap = el("div", "catalog-field"), l = el("label", "swp-field", label), input = el("select", "swp-input");
            input.id = "catalog-field-" + key;
            l.htmlFor = input.id;
            const blank = el("option", "", "Selecciona una opción");
            blank.value = "";
            input.append(blank);
            for (const [id, name] of values) {
                const option = el("option", "", name);
                option.value = id;
                input.append(option);
            }
            input.value = value || "";
            input.required = true;
            wrap.append(l, input);
            grid.append(wrap);
            inputs[key] = input;
        }
        function checkbox(key, label, value) {
            const l = el("label", "catalog-checkbox"), input = el("input");
            input.type = "checkbox";
            input.id = "catalog-field-" + key;
            input.checked = Boolean(value);
            l.append(input, document.createTextNode(label));
            grid.append(l);
            inputs[key] = input;
        }
        if (kind === "stock") {
            select("kind", "Tipo de movimiento", [ [ "opening", "Existencias iniciales (+)" ], [ "purchase", "Entrada / compra (+)" ], [ "waste", "Merma / salida (−)" ], [ "adjustment", "Ajuste (+ o −)" ] ], "opening");
            field("quantity", "Cantidad (hasta 3 decimales)", "", "text", true, 20).inputMode = "decimal";
            field("reason", "Motivo del movimiento", "", "text", true, 300);
            grid.append(el("p", "app-small", "Variación de stock: cantidad que se suma o resta."));
        } else {
            field("name", "Nombre", row?.name || "", "text", true);
            if (kind === "categories") {
                field("color", "Color", row?.color || "#0f766e", "color");
                field("sort_order", "Orden", row?.sort_order || 0, "number", true);
            }
            if (kind === "taxes") {
                field("rate", "Porcentaje de IVA", row ? String(row.rate).replace(".", ",") : "", "text", true, 12).inputMode = "decimal";
                grid.append(el("p", "app-small", ""));
            }
            if (kind === "products") {
                select("category_id", "Categoría", sorted(snapshot.categories).filter(c => c.active || c.id === row?.category_id).map(c => [ c.id, c.name + (c.active ? "" : " · desactivada") ]), row?.category_id);
                select("tax_rate_id", "Tipo de IVA", sorted(snapshot.taxes).filter(t => t.active || t.id === row?.tax_rate_id).map(t => [ t.id, t.name + " · " + String(t.rate).replace(".", ",") + " %" + (t.active ? "" : " · desactivado") ]), row?.tax_rate_id);
                field("price", snapshot.business.prices_include_tax ? "Precio en euros (IVA incluido)" : "Precio en euros (sin IVA)", row ? decimal(row.unit_price_cents, 2).replace(".", ",") : "", "text", true, 16).inputMode = "decimal";
                select("preparation_station", "Se prepara en", [ [ "bar", "Barra" ], [ "kitchen", "Cocina" ], [ "none", "Sin preparación" ] ], row?.preparation_station || "bar");
                field("sku", "SKU / código interno", row?.sku || "", "text", false, 80);
                field("barcode", "Código de barras", row?.barcode || "", "text", false, 80);
                field("unit", "Unidad", row?.unit || "ud", "text", true, 20);
                field("sort_order", "Orden", row?.sort_order || 0, "number", true);
                field("description", "Descripción", row?.description || "", "textarea", false, 500);
                checkbox("track_stock", "Controlar existencias de este producto", row?.track_stock || false);
                field("minimum_stock", "Stock mínimo", row ? String(row.minimum_stock).replace(".", ",") : "0", "text", true, 20).inputMode = "decimal";
                grid.append(el("p", "app-small", ""));
            }
            checkbox("active", "Registro activo", row ? row.active : true);
        }
        fields.append(grid);
        const actions = el("div", "swp-actions catalog-editor-actions"), cancel = button("Cancelar"), submit = button("Guardar", true);
        submit.type = "submit";
        submit.id = "catalog-editor-save";
        cancel.id = "catalog-editor-cancel";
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
            priceMode: snapshot.business.prices_include_tax,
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
                if (kind === "stock") {
                    let amount = fixed(inputs.quantity.value, 3, 1e9, inputs.kind.value === "adjustment");
                    if (inputs.kind.value === "waste") amount = -amount;
                    const data = {
                        productId: row.id,
                        version: row.version,
                        kind: inputs.kind.value,
                        quantityDelta: decimal(amount, 3),
                        reason: inputs.reason.value.trim()
                    };
                    stockPayload({
                        product_id: data.productId,
                        expected_version: data.version,
                        kind: data.kind,
                        quantity_delta: data.quantityDelta,
                        reason: data.reason
                    });
                    void perform(() => adjustInventory(data));
                } else {
                    const data = {
                        name: inputs.name.value.trim(),
                        active: inputs.active.checked
                    };
                    if (kind === "categories") Object.assign(data, {
                        color: inputs.color.value,
                        sort_order: Number(inputs.sort_order.value)
                    });
                    if (kind === "taxes") data.rate = decimal(fixed(inputs.rate.value, 4, 1e6), 4);
                    if (kind === "products") {
                        const cat = snapshot.categories.find(c => c.id === inputs.category_id.value), tax = snapshot.taxes.find(t => t.id === inputs.tax_rate_id.value);
                        if (data.active && (!cat?.active || !tax?.active)) throw new CatalogError("Elige una categoría y un tipo de IVA activos.", "INVALID_DATA");
                        Object.assign(data, {
                            category_id: inputs.category_id.value,
                            tax_rate_id: inputs.tax_rate_id.value,
                            unit_price_cents: parsePrice(inputs.price.value),
                            preparation_station: inputs.preparation_station.value,
                            sku: inputs.sku.value.trim() || null,
                            barcode: inputs.barcode.value.trim() || null,
                            unit: inputs.unit.value.trim(),
                            sort_order: Number(inputs.sort_order.value),
                            description: inputs.description.value.trim(),
                            track_stock: inputs.track_stock.checked,
                            minimum_stock: decimal(fixed(inputs.minimum_stock.value, 3, 999999999999), 3)
                        });
                    }
                    validate(kind, data, !row);
                    void perform(() => saveEntity(kind, {
                        id: row?.id || null,
                        version: row?.version || null,
                        data: data
                    }));
                }
            } catch (error) {
                localMessage.textContent = error.message;
                localMessage.dataset.error = "true";
            }
        }, {
            signal: localEvents.signal
        });
        try {
            dialog.showModal();
            (inputs.name || inputs.kind)?.focus();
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
                if (alive()) message("Cambio de catálogo confirmado por Supabase.");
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
    const filterChanged = () => {
        pageIndex = 0;
        render();
    };
    on(create, "click", () => openEditor(tab));
    on(search, "input", filterChanged);
    on(category, "change", filterChanged);
    on(inactive, "change", filterChanged);
    on(reload, "click", () => void watcher.refresh());
    on(retry, "click", () => void perform(retryPendingCatalogOperation));
    const watcher = watchCatalog(data => {
        if (!alive()) return;
        snapshot = data;
        render();
        if (feedback.textContent === "Consultando el catálogo…") message("Catálogo actualizado.");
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
        broadcast = new BroadcastChannel("swp-catalog:" + ctx.prefix);
        on(broadcast, "message", () => void readPending());
    } catch {}
    controls();
    void readPending();
    return Object.freeze({
        dispose: dispose
    });
}
