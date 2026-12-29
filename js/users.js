import * as auth from "./auth.js";

import * as db from "./db.js";

import { getLocalDeviceId } from "./devices.js";

import { confirmAction } from "./ui.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ADMIN = [ "business.read", "users.read", "settings.manage", "users.manage", "roles.manage" ];

const DEPS = {
    "catalog.manage": [ "catalog.read" ],
    "layout.manage": [ "layout.read" ],
    "devices.manage": [ "devices.read" ],
    "orders.write": [ "orders.read" ],
    "orders.discount": [ "orders.read" ],
    "orders.cancel": [ "orders.read" ],
    "preparation.read": [ "orders.read" ],
    "preparation.update": [ "orders.read", "preparation.read" ],
    "payments.collect": [ "orders.read", "cash.read", "documents.issue" ],
    "payments.refund": [ "sales.read", "cash.read", "documents.issue" ],
    "cash.operate": [ "cash.read" ],
    "cash.manage": [ "cash.read" ],
    "users.manage": ADMIN,
    "roles.manage": ADMIN
};

let databasePromise;

export class UsersError extends Error {
    constructor(message, code = "USERS_ERROR") {
        super(message);
        this.name = "UsersError";
        this.code = code;
    }
}

function fail(message, code = "INVALID_DATA") {
    throw new UsersError(message, code);
}

function context() {
    for (const p of ADMIN) auth.requirePermission(p);
    const s = auth.getAuthState(), prefix = db.getConnectionInfo().host + ":" + s.business.id;
    return {
        businessId: s.business.id,
        actorId: s.user.id,
        prefix: prefix,
        key: prefix + ":" + s.user.id
    };
}

function check(c) {
    if (context().key !== c.key) fail("La sesión o el negocio han cambiado.", "CONTEXT_CHANGED");
}

function version(v) {
    if (typeof v === "number" && !Number.isSafeInteger(v) || !/^[1-9][0-9]{0,17}$/.test(String(v))) fail("Versión no válida. Actualiza los accesos.");
    return String(v);
}

function text(v, max) {
    if (typeof v !== "string" || !v.trim() || v.length > max || /[\u0000-\u001f]/.test(v)) fail("Escribe un nombre válido de 1 a " + max + " caracteres.");
}

function keys(p, allowed) {
    if (!p || typeof p !== "object" || Array.isArray(p) || Object.keys(p).some(k => !allowed.includes(k))) fail("Campos de acceso no válidos.");
}

function freeze(o) {
    if (o && typeof o === "object" && !Object.isFrozen(o)) {
        Object.values(o).forEach(freeze);
        Object.freeze(o);
    }
    return o;
}

export async function getAccessAdminState() {
    const c = context(), client = await db.getClient();
    check(c);
    const {data: data, error: error} = await client.rpc("tpv_get_access_admin_state", {
        p_business_id: c.businessId
    });
    check(c);
    if (error) {
        if ([ "PGRST202", "42883" ].includes(error.code)) fail("Primero ejecuta completo 005_users_roles.sql en Supabase.", "MIGRATION_REQUIRED");
        fail("Supabase no ha verificado el acceso de administrador.", "ADMIN_REQUIRED");
    }
    if (data?.api_version !== 1 || data.business_id !== c.businessId || data.actor_id !== c.actorId || !UUID.test(data.actor_role_id)) fail("Respuesta de administración no válida.", "INVALID_RESPONSE");
    return data;
}

async function pages(table, columns, key, c, {signal: signal, filter: filter = q => q} = {}) {
    const client = await db.getClient(), out = [];
    let last;
    check(c);
    for (;;) {
        let q = client.from(table).select(columns).order(key).limit(500);
        if (table !== "tpv_permissions") q = q.eq("business_id", c.businessId);
        if (last) q = q.gt(key, last);
        q = filter(q);
        if (signal) q = q.abortSignal(signal);
        const {data: data, error: error} = await q;
        check(c);
        if (error || !Array.isArray(data)) fail("No se pudieron consultar los accesos. Pulsa Actualizar.", "READ_FAILED");
        if (!data.length) break;
        const next = data.at(-1)[key];
        if (typeof next !== "string" || last && next <= last) fail("La consulta paginada no avanza.", "INVALID_RESPONSE");
        if (table !== "tpv_permissions" && data.some(r => r.business_id !== c.businessId)) fail("Los datos pertenecen a otro negocio.", "INVALID_RESPONSE");
        out.push(...data);
        last = next;
    }
    return out;
}

export async function loadUsers({signal: signal} = {}) {
    const c = context(), admin = await getAccessAdminState();
    const [members, roles, permissions] = await Promise.all([ pages("tpv_members", "business_id,user_id,role_id,display_name,active,version,updated_at", "user_id", c, {
        signal: signal
    }), pages("tpv_roles", "id,business_id,code,name,is_system,active,version,updated_at", "id", c, {
        signal: signal
    }), pages("tpv_permissions", "code,description", "code", c, {
        signal: signal
    }) ]);
    const grants = [];
    for (const role of roles) {
        if (!UUID.test(role.id) || typeof role.active !== "boolean" || typeof role.is_system !== "boolean") fail("Rol no válido.", "INVALID_RESPONSE");
        version(role.version);
        grants.push(...await pages("tpv_role_permissions", "business_id,role_id,permission_code", "permission_code", c, {
            signal: signal,
            filter: q => q.eq("role_id", role.id)
        }));
    }
    for (const m of members) {
        if (!UUID.test(m.user_id) || !roles.some(r => r.id === m.role_id) || typeof m.active !== "boolean") fail("Miembro no válido.", "INVALID_RESPONSE");
        version(m.version);
    }
    if (grants.some(g => !roles.some(r => r.id === g.role_id) || !permissions.some(p => p.code === g.permission_code))) fail("Permisos de rol incoherentes.", "INVALID_RESPONSE");
    await getAccessAdminState();
    check(c);
    return freeze({
        members: members,
        roles: roles,
        permissions: permissions,
        grants: grants,
        admin: admin
    });
}

export function permissionIssues(values) {
    if (!Array.isArray(values) || values.some(v => typeof v !== "string") || new Set(values).size !== values.length) fail("Selecciona una lista de permisos sin repetidos.");
    const chosen = new Set(values), needed = new Set;
    if (chosen.size && !chosen.has("business.read")) needed.add("business.read");
    for (const code of chosen) for (const d of DEPS[code] || []) if (!chosen.has(d)) needed.add(d);
    return [ ...needed ].sort();
}

function validate(command, p) {
    if (command === "member.assign") {
        keys(p, [ "user_id", "role_id", "display_name", "active", "expected_version", "role_version" ]);
        if (!UUID.test(p.user_id) || !UUID.test(p.role_id) || typeof p.active !== "boolean") fail("UID, rol o estado de miembro no válidos.");
        text(p.display_name, 100);
        version(p.role_version);
        if ("expected_version" in p) version(p.expected_version);
    } else if (command === "role.save") {
        keys(p, [ "id", "expected_version", "data" ]);
        if (!UUID.test(p.id)) fail("Rol no válido.");
        keys(p.data, [ "code", "name", "active" ]);
        text(p.data.name, 80);
        if (!/^[a-z][a-z0-9_]{0,39}$/.test(p.data.code) || typeof p.data.active !== "boolean") fail("Código no válido: usa minúsculas, números o guion bajo (máximo 40).");
        if ("expected_version" in p) version(p.expected_version);
    } else if (command === "role.permissions") {
        keys(p, [ "role_id", "expected_version", "permissions" ]);
        if (!UUID.test(p.role_id)) fail("Rol no válido.");
        version(p.expected_version);
        if (!Array.isArray(p.permissions) || p.permissions.length > 200 || p.permissions.some(p => typeof p !== "string") || new Set(p.permissions).size !== p.permissions.length) fail("Lista de permisos no válida.");
    } else fail("Operación de acceso no válida.");
}

function openDatabase() {
    if (!databasePromise) databasePromise = new Promise((resolve, reject) => {
        let r, failed = false;
        const error = () => {
            failed = true;
            reject(new UsersError("Permite el almacenamiento del sitio antes de guardar accesos.", "STORAGE"));
        };
        try {
            r = indexedDB.open("swp-tpv-users-v1", 1);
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
        tx.onabort = () => reject(failure || new UsersError("No se pudo conservar el cambio.", "STORAGE"));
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
        const bc = new BroadcastChannel("swp-users:" + c.prefix);
        bc.postMessage("changed");
        bc.close();
    } catch {}
}

function pendingOf(p, c) {
    if (!p) return null;
    if (p.key !== c.key || p.actorId !== c.actorId || p.businessId !== c.businessId || !UUID.test(p.operationId) || !UUID.test(p.deviceId) || typeof p.uncertain !== "boolean" || !Number.isFinite(Date.parse(p.clientCreatedAt))) fail("El cambio pendiente no es válido.", "INVALID_PENDING");
    validate(p.command, p.payload);
    return p;
}

async function editPending(c, id, edit) {
    await journal(c, old => old?.operationId === id ? edit(old) : old);
    ping(c);
}

export async function getPendingUsersOperation() {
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
        const id = p.payload.id || p.payload.user_id || p.payload.role_id, data = response.data;
        if (response.command !== p.command || data?.id !== id || data.after?.business_id !== c.businessId || (p.command === "member.assign" ? data.after?.user_id : data.after?.id) !== id) fail("El resultado no se pudo confirmar. Reintenta el mismo cambio.", "UNCONFIRMED");
        await editPending(c, p.operationId, () => null);
        check(c);
        return data;
    } catch (e) {
        if ([ "CONFLICTO_VERSION", "23505", "23503", "23514", "P0001", "22P02" ].includes(e.code) || e.code === "22023" && !String(e.message).includes("OPERATION_ID_REUTILIZADA")) await editPending(c, p.operationId, () => null); else if (e.outcomeUnknown || received || [ "STORAGE", "UNCONFIRMED" ].includes(e.code)) await editPending(c, p.operationId, old => ({
            ...old,
            uncertain: true
        })); else await editPending(c, p.operationId, old => old.uncertain ? old : null);
        if (e.code === "23503") fail("El UID debe existir en Supabase Auth y el rol debe pertenecer a este negocio.", "UNKNOWN_USER");
        if (e.code === "23505") fail("Ya existe un rol con ese código.", "DUPLICATE");
        throw e;
    }
}

export async function executeUsersCommand(command, payload) {
    const c = context(), p = structuredClone(payload);
    for (const key of [ "id", "user_id", "role_id" ]) if (typeof p?.[key] === "string") p[key] = p[key].trim().toLowerCase();
    validate(command, p);
    const snapshot = await loadUsers();
    check(c);
    const target = snapshot.roles.find(r => r.id === (p.role_id || p.id));
    if (command === "member.assign") {
        const old = snapshot.members.find(m => m.user_id === p.user_id);
        if (!!old !== "expected_version" in p) fail("El miembro cambió. Actualiza los accesos.", "CONFLICTO_VERSION");
        if (old && String(old.version) !== String(p.expected_version)) fail("Otro equipo modificó el miembro. Actualiza.", "CONFLICTO_VERSION");
        if (!target?.active) fail("Selecciona un rol activo.");
        if (String(target.version) !== String(p.role_version)) fail("El rol cambió mientras editabas. Revisa sus permisos y vuelve a vincular.", "CONFLICTO_VERSION");
        if (!snapshot.grants.some(g => g.role_id === target.id && g.permission_code === "business.read")) fail("Configura primero los permisos del rol, incluida business.read.");
        if (p.user_id === c.actorId && (!p.active || p.role_id !== snapshot.admin.actor_role_id)) fail("Otro administrador debe cambiar tu rol o desactivar tu acceso.");
    } else {
        if (target) {
            if (target.is_system && target.code === "admin") fail("El Administrador del sistema está protegido.");
            if (String(target.version) !== String(p.expected_version)) fail("Otro equipo modificó el rol. Actualiza.", "CONFLICTO_VERSION");
            if (command === "role.save" && target.is_system && p.data.code !== target.code) fail("No se cambia el código de un rol del sistema.");
            if (command === "role.save" && target.id === snapshot.admin.actor_role_id && !p.data.active) fail("No puedes desactivar tu propio rol.");
            if (command === "role.permissions" && target.id === snapshot.admin.actor_role_id) fail("Otro administrador debe cambiar los permisos de tu propio rol.");
        } else if (command !== "role.save" || "expected_version" in p) fail("El rol no existe. Actualiza.");
        if (command === "role.permissions") {
            if (p.permissions.some(code => !snapshot.permissions.some(q => q.code === code))) fail("Hay permisos desconocidos.");
            const missing = permissionIssues(p.permissions);
            if (missing.length) fail("Para que el rol funcione faltan: " + missing.join(", "));
        }
    }
    const deviceId = await getLocalDeviceId();
    check(c);
    if (!deviceId) fail("Registra este navegador en Equipos antes de guardar accesos.", "DEVICE_REQUIRED");
    const op = {
        key: c.key,
        actorId: c.actorId,
        businessId: c.businessId,
        deviceId: deviceId,
        operationId: crypto.randomUUID(),
        command: command,
        payload: p,
        clientCreatedAt: (new Date).toISOString(),
        uncertain: false
    };
    await journal(c, old => {
        if (old) fail("Resuelve primero el cambio de acceso pendiente.", "PENDING_OPERATION");
        return op;
    });
    ping(c);
    return send(c, op);
}

export async function retryPendingUsersOperation() {
    const c = context(), p = pendingOf(await journal(c), c);
    if (!p) fail("No hay cambios pendientes.");
    await getAccessAdminState();
    check(c);
    return send(c, p);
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

export function mountUsers(container) {
    const c = context(), events = new AbortController;
    let disposed = false, snapshot = null, pending = null, busy = false, stale = true, loading = null, again = false, generation = 0, tab = "members", page = 0, dialog = null, broadcast, stopAuth;
    const root = el("div", "users-page"), header = el("header", "app-page-heading");
    header.append(el("p", "swp-eyebrow", "EL ACCESO DE TU EQUIPO"));
    const h = el("h1", "", "Usuarios y roles");
    h.id = "view-title";
    h.tabIndex = -1;
    header.append(h, el("p", "app-lead", ""));
    const notice = el("section", "swp-card");
    notice.append(el("strong", "", ""), el("p", "", ""));
    const tools = el("div", "swp-actions"), reload = button("Actualizar accesos"), createMember = button("Vincular usuario", true), createRole = button("Crear rol"), sync = el("span", "app-small", "Consulta automática cada 30 s");
    reload.id = "users-reload";
    createMember.id = "users-add-member";
    createRole.id = "users-add-role";
    tools.append(createMember, createRole, reload, sync);
    const message = el("p", "users-message", "Verificando administración…");
    message.id = "users-feedback";
    message.setAttribute("role", "status");
    const pendingPanel = el("section", "swp-card users-pending"), retry = button("Reintentar el mismo cambio", true);
    pendingPanel.id = "users-pending";
    retry.id = "users-retry";
    pendingPanel.hidden = true;
    pendingPanel.append(el("h2", "", "Cambio de acceso pendiente"), el("p", "", "Confirma su resultado antes de crear otro cambio. Se conserva el identificador original."), retry);
    const tabs = el("nav", "swp-actions");
    tabs.setAttribute("aria-label", "Secciones de acceso");
    for (const [v, t] of [ [ "members", "Usuarios" ], [ "roles", "Roles y permisos" ] ]) {
        const b = button(t);
        b.dataset.usersTab = v;
        b.addEventListener("click", () => {
            tab = v;
            page = 0;
            render();
        }, {
            signal: events.signal
        });
        tabs.append(b);
    }
    const search = el("input");
    search.type = "search";
    search.placeholder = "Buscar nombre, UID, código o rol";
    search.setAttribute("aria-label", "Buscar accesos");
    search.id = "users-search";
    const list = el("section", "users-list");
    list.id = "users-list";
    root.append(header, tools, message, pendingPanel, tabs, search, list);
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
    function controls() {
        for (const b of root.querySelectorAll("[data-write]")) b.disabled = busy || stale || !!pending;
        createMember.disabled = createRole.disabled = busy || stale || !!pending;
        reload.disabled = busy;
        pendingPanel.hidden = !pending;
        retry.disabled = busy || !pending;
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
                    const epoch = generation, [next, p] = await Promise.all([ loadUsers({
                        signal: events.signal
                    }), getPendingUsersOperation() ]);
                    if (!alive()) return;
                    if (busy || epoch !== generation) {
                        again = !busy;
                        continue;
                    }
                    snapshot = next;
                    pending = p;
                    stale = false;
                    render();
                    tell(next.members.length + " miembros · " + next.roles.length + " roles.");
                    if (dialog) dialog.note.textContent = "Puede haber cambios de otro administrador. Se comprobará la versión original al guardar.";
                } catch (e) {
                    if (alive()) {
                        stale = true;
                        snapshot = null;
                        list.replaceChildren();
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
    async function run(command, payload) {
        if (busy || !alive() || stale) fail("Actualiza los accesos antes de guardar.");
        busy = true;
        generation++;
        controls();
        try {
            return await executeUsersCommand(command, payload);
        } finally {
            if (alive()) {
                busy = false;
                generation++;
                stale = true;
                try {
                    pending = await getPendingUsersOperation();
                } catch {}
                await refresh();
            }
        }
    }
    function editor(title) {
        if (dialog || busy || stale || pending || !alive()) return null;
        const d = el("dialog", "swp-dialog users-dialog"), form = el("form"), h = el("h2", "", title), note = el("p", "app-small"), error = el("p", "users-message"), fields = el("fieldset", "users-fields"), actions = el("div", "swp-actions"), cancel = button("Cancelar"), save = button("Guardar", true);
        let saving = false;
        d.id = "users-dialog";
        h.id = "users-dialog-title";
        d.setAttribute("aria-labelledby", h.id);
        error.id = "users-editor-message";
        error.setAttribute("role", "alert");
        save.type = "submit";
        save.id = "users-editor-save";
        cancel.id = "users-editor-cancel";
        actions.append(cancel, save);
        form.append(h, note, error, fields, actions);
        d.append(form);
        document.body.append(d);
        dialog = {
            element: d,
            note: note
        };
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
        return {
            fields: fields,
            error: error,
            show() {
                d.showModal();
            },
            submit(fn) {
                form.addEventListener("submit", async e => {
                    e.preventDefault();
                    if (saving || !form.reportValidity() || !alive()) return;
                    saving = true;
                    fields.disabled = true;
                    cancel.disabled = save.disabled = true;
                    error.textContent = "Comprobando…";
                    try {
                        await fn();
                        if (alive()) {
                            saving = false;
                            close();
                        }
                    } catch (e) {
                        if (alive()) {
                            try {
                                pending = await getPendingUsersOperation();
                            } catch {
                                stale = true;
                            }
                            error.textContent = e.message + (pending ? " Cambio pendiente: cancela y reintenta la misma operación." : "");
                            controls();
                        }
                    } finally {
                        saving = false;
                        fields.disabled = false;
                        save.disabled = !!pending || stale;
                        cancel.disabled = false;
                    }
                });
            }
        };
    }
    function field(parent, key, label, value = "", options = null) {
        const wrap = el("label", "users-field"), input = el(options ? "select" : "input");
        wrap.append(el("span", "", label), input);
        input.id = "users-field-" + key;
        if (options) for (const [v, t] of options) {
            const o = el("option", "", t);
            o.value = v;
            input.append(o);
        } else input.type = "text";
        input.value = options && value === "" ? options[0]?.[0] ?? "" : value;
        parent.append(wrap);
        return input;
    }
    async function confirm(title, description) {
        if (!await confirmAction({
            title: title,
            message: description,
            confirmLabel: "Guardar cambios",
            signal: events.signal
        })) fail("Cambio cancelado.");
    }
    function memberEditor(member = null) {
        const e = editor(member ? "Editar miembro" : "Vincular usuario");
        if (!e) return;
        const uid = field(e.fields, "uid", "UID de Supabase Auth", member?.user_id || "");
        uid.required = true;
        uid.readOnly = !!member;
        const name = field(e.fields, "name", "Nombre visible", member?.display_name || "");
        name.required = true;
        name.maxLength = 100;
        const roles = snapshot.roles.filter(r => r.active), capturedGrants = snapshot.grants;
        const role = field(e.fields, "role", "Rol activo", member?.role_id || "", roles.map(r => [ r.id, r.name + " (" + r.code + ")" ]));
        const active = field(e.fields, "active", "Acceso al bar", String(member?.active ?? true), [ [ "true", "Activo" ], [ "false", "Desactivado" ] ]);
        e.fields.append(el("p", "app-small", "Desactivar conserva las ventas y la cuenta Auth. No elimina ni cambia su contraseña."));
        e.submit(async () => {
            const chosen = roles.find(r => r.id === role.value);
            await confirm("Confirmar acceso", name.value + "\nUID: " + uid.value.trim() + "\nRol: " + (chosen?.name || role.value) + "\nEstado: " + (active.value === "true" ? "Activo" : "Desactivado") + (ADMIN.every(p => capturedGrants.some(g => g.role_id === chosen?.id && g.permission_code === p)) ? "\nATENCIÓN: este rol concede administración de accesos." : ""));
            await run("member.assign", {
                user_id: uid.value.trim(),
                role_id: role.value,
                role_version: version(chosen?.version),
                display_name: name.value.trim(),
                active: active.value === "true",
                ...member ? {
                    expected_version: version(member.version)
                } : {}
            });
        });
        e.show();
    }
    function roleEditor(role = null) {
        if (role?.is_system && role.code === "admin") {
            tell("El Administrador del sistema está protegido.");
            return;
        }
        const e = editor(role ? "Editar rol" : "Crear rol");
        if (!e) return;
        const name = field(e.fields, "role-name", "Nombre del rol", role?.name || "");
        name.required = true;
        name.maxLength = 80;
        const code = field(e.fields, "role-code", "Código estable (ejemplo: cocina)", role?.code || "");
        code.required = true;
        code.maxLength = 40;
        code.readOnly = !!role?.is_system;
        const active = field(e.fields, "role-active", "Estado del rol", String(role?.active ?? true), [ [ "true", "Activo" ], [ "false", "Desactivado" ] ]);
        e.fields.append(el("p", "app-small", "Desactivar el rol retira el acceso de todos sus miembros."));
        e.submit(async () => {
            await confirm("Guardar rol", name.value + " (" + code.value + ")\nEstado: " + active.value + "\nAfecta a todos los miembros que utilicen este rol.");
            await run("role.save", {
                id: role?.id || crypto.randomUUID(),
                ...role ? {
                    expected_version: version(role.version)
                } : {},
                data: {
                    name: name.value.trim(),
                    code: code.value.trim(),
                    active: active.value === "true"
                }
            });
        });
        e.show();
    }
    function permissionsEditor(role) {
        if (role.id === snapshot.admin.actor_role_id || role.is_system && role.code === "admin") {
            tell("Este rol está protegido. Otro administrador con un rol distinto debe gestionar los permisos de tu rol personalizado.");
            return;
        }
        const e = editor("Permisos de " + role.name);
        if (!e) return;
        const template = field(e.fields, "template", "Copiar selección desde otro rol", "", [ [ "", "Elegir plantilla…" ], ...snapshot.roles.filter(r => r.id !== role.id).map(r => [ r.id, r.name ]) ]), copy = button("Cargar permisos de la plantilla"), all = button("Marcar todos"), none = button("Quitar todos"), tools = el("div", "swp-actions"), boxes = new Map, initial = new Set(snapshot.grants.filter(g => g.role_id === role.id).map(g => g.permission_code));
        tools.append(copy, all, none);
        e.fields.append(tools, el("p", "app-small", ""));
        const group = el("div", "users-permissions");
        for (const p of snapshot.permissions) {
            const label = el("label"), input = el("input");
            input.type = "checkbox";
            input.value = p.code;
            input.checked = initial.has(p.code);
            input.dataset.permission = p.code;
            label.append(input, el("span", "", p.description + " · " + p.code));
            group.append(label);
            boxes.set(p.code, input);
        }
        e.fields.append(group);
        copy.addEventListener("click", () => {
            if (!template.value) return;
            const chosen = new Set(snapshot.grants.filter(g => g.role_id === template.value).map(g => g.permission_code));
            for (const [code, input] of boxes) input.checked = chosen.has(code);
        });
        all.addEventListener("click", () => {
            for (const input of boxes.values()) input.checked = true;
        });
        none.addEventListener("click", () => {
            for (const input of boxes.values()) input.checked = false;
        });
        e.submit(async () => {
            const permissions = [ ...boxes ].filter(([, i]) => i.checked).map(([code]) => code), missing = permissionIssues(permissions);
            if (missing.length) fail("Faltan dependencias: " + missing.join(", "));
            await confirm("Confirmar permisos", role.name + "\n" + permissions.length + " permisos.\n" + (!permissions.length ? "ESTE ROL QUEDARÁ SIN PERMISOS Y SUS MIEMBROS SIN ACCESO OPERATIVO." : ADMIN.every(p => permissions.includes(p)) ? "ESTE ROL CONCEDE ADMINISTRACIÓN COMPLETA DE ACCESOS." : "Revisa qué operaciones podrá realizar el personal.") + "\nLos cambios afectan a todos sus miembros.");
            await run("role.permissions", {
                role_id: role.id,
                expected_version: version(role.version),
                permissions: permissions
            });
        });
        e.show();
    }
    function action(label, fn) {
        const b = button(label);
        b.dataset.write = "";
        b.addEventListener("click", fn);
        return b;
    }
    function render() {
        list.replaceChildren();
        if (!snapshot) {
            controls();
            return;
        }
        const q = search.value.trim().toLocaleLowerCase("es-ES"), rows = (tab === "members" ? snapshot.members : snapshot.roles).filter(r => [ r.display_name, r.user_id, r.name, r.code, snapshot.roles.find(role => role.id === r.role_id)?.name ].some(v => String(v || "").toLocaleLowerCase("es-ES").includes(q)));
        page = Math.min(page, Math.max(0, Math.ceil(rows.length / 24) - 1));
        for (const r of rows.slice(page * 24, page * 24 + 24)) {
            const card = el("article", "swp-card users-card");
            if (tab === "members") {
                card.dataset.userId = r.user_id;
                card.append(el("h2", "", r.display_name + (r.user_id === c.actorId ? " · Tú" : "")), el("p", "users-code", r.user_id), el("p", "", (snapshot.roles.find(role => role.id === r.role_id)?.name || "Rol no disponible") + " · " + (r.active ? "Activo" : "Desactivado")), action("Editar acceso", () => memberEditor(r)));
            } else {
                card.dataset.roleId = r.id;
                const grants = snapshot.grants.filter(g => g.role_id === r.id);
                card.append(el("h2", "", r.name), el("p", "", r.code + " · " + (r.active ? "Activo" : "Desactivado") + (r.is_system ? " · Del sistema" : "")), el("p", "", grants.length + " permisos · " + snapshot.members.filter(m => m.role_id === r.id).length + " miembros"));
                if (ADMIN.every(p => grants.some(g => g.permission_code === p))) card.append(el("strong", "", "Administración de accesos"));
                if (r.is_system && r.code === "admin") card.append(el("strong", "", "Administrador protegido")); else card.append(action("Editar rol", () => roleEditor(r)), action("Permisos", () => permissionsEditor(r)));
            }
            list.append(card);
        }
        if (!rows.length) list.append(el("p", "", "No hay resultados para esta búsqueda."));
        const pager = el("div", "swp-actions"), prev = button("Anterior"), next = button("Siguiente");
        prev.disabled = page === 0;
        next.disabled = (page + 1) * 24 >= rows.length;
        prev.addEventListener("click", () => {
            page--;
            render();
        });
        next.addEventListener("click", () => {
            page++;
            render();
        });
        pager.append(prev, el("span", "app-small", rows.length + " registros · Página " + (page + 1)), next);
        list.append(pager);
        controls();
    }
    on(search, "input", () => {
        page = 0;
        render();
    });
    on(createMember, "click", () => memberEditor());
    on(createRole, "click", () => roleEditor());
    on(reload, "click", () => void refresh());
    on(retry, "click", async () => {
        if (busy || !pending) return;
        busy = true;
        generation++;
        controls();
        let error;
        try {
            await retryPendingUsersOperation();
        } catch (e) {
            error = e;
        } finally {
            if (alive()) {
                busy = false;
                generation++;
                stale = true;
                await refresh();
                if (error) tell(error.message);
            }
        }
    });
    const poll = setInterval(() => {
        if (document.visibilityState !== "hidden") void refresh();
    }, 3e4);
    on(document, "visibilitychange", () => {
        if (document.visibilityState === "visible") void refresh();
    });
    on(window, "online", () => void refresh());
    try {
        broadcast = new BroadcastChannel("swp-users:" + c.prefix);
        broadcast.onmessage = () => void refresh();
    } catch {}
    stopAuth = auth.subscribeAuth(() => {
        if (!alive()) dispose();
    });
    function dispose() {
        if (disposed) return;
        disposed = true;
        events.abort();
        clearInterval(poll);
        broadcast?.close();
        stopAuth?.();
        dialog?.element.remove();
        dialog = null;
        root.remove();
        snapshot = null;
    }
    controls();
    void refresh();
    return {
        dispose: dispose
    };
}
