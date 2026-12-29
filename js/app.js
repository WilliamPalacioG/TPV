import { installNavigation, moduleLink, requestedBusiness } from "./navigation.js";

import { clearOfflineUnlocks } from "./offline-store.js";

import { initializeUI, configureUI, subscribeTheme, setTheme, bindConnectionIndicator, confirmAction, notify, formatDateTime, disposeUI } from "./ui.js";

const $ = id => document.getElementById(id);

const navigation = installNavigation({
    business: () => auth?.getAuthState().business?.id || requestedBusiness()
});

let businessContextReady = !requestedBusiness();

const plannedModules = Object.freeze([ {
    id: "equipos",
    name: "Equipos",
    permission: "devices.read",
    ready: true,
    description: "Registra, renombra y desactiva los navegadores del TPV."
}, {
    id: "mesas",
    name: "Mesas y barra",
    permission: "layout.read",
    ready: true,
    description: "Distribución del local y estado de cada mesa."
}, {
    id: "comandas",
    name: "Comandas",
    permission: "orders.read",
    ready: true,
    description: "Pedidos, cantidades, notas, preparación y descuentos autorizados."
}, {
    id: "preparacion",
    name: "Cocina y barra",
    permission: "preparation.read",
    ready: true,
    description: "Preparación y seguimiento de los pedidos."
}, {
    id: "catalogo",
    name: "Catálogo",
    permission: "catalog.read",
    ready: true,
    description: "Productos, categorías, precios y existencias."
}, {
    id: "caja",
    name: "Caja",
    permission: "cash.read",
    ready: true,
    description: "Apertura, cobros y cierre por método de pago."
}, {
    id: "ventas",
    name: "Historial de ventas",
    permission: "sales.read",
    ready: true,
    description: "Consulta de ventas y sus formas de pago."
}, {
    id: "tickets",
    name: "Tickets",
    permission: "documents.read",
    ready: true,
    description: "Documentos y exportación de tickets en PDF."
}, {
    id: "configuracion",
    name: "Configuración",
    permission: "settings.manage",
    ready: true,
    description: "Nombre del bar, logo y preferencias del negocio."
}, {
    id: "usuarios",
    name: "Usuarios y roles",
    permission: "users.manage",
    ready: true,
    description: "Accesos del personal y capacidades de cada perfil."
} ]);

const copy = {
    idle: [ "Preparando la conexión", "Comprobando la configuración del TPV…" ],
    checking: [ "Verificando tu acceso", "Consultando tu sesión y tus permisos actuales…" ],
    signing_in: [ "Iniciando sesión", "Espera mientras verificamos tu cuenta." ],
    signing_out: [ "Cerrando sesión", "Retirando el acceso de este navegador…" ],
    anonymous: [ "Entra a tu negocio", "Utiliza el correo y la contraseña de tu cuenta del TPV." ],
    business_required: [ "Selecciona tu negocio", "Tu cuenta tiene acceso a los negocios de esta lista. Elige uno para continuar." ],
    no_access: [ "Cuenta sin negocio activo", "La cuenta está identificada, pero no tiene acceso activo a un negocio. Un administrador debe revisar su vinculación." ],
    offline: [ "Sin conexión", "Conecta este equipo a internet para verificar la sesión y volver a entrar." ],
    stale: [ "Hay que verificar tu acceso", "La última comprobación ha caducado. Vuelve a verificar para continuar." ],
    error: [ "No se pudo verificar el acceso", "Comprueba la conexión y vuelve a intentarlo." ]
};

let auth = null;

let active = true;

let ready = false;

let stopAuth = null;

let stopTheme = null;

let stopNetwork = null;

let lastScope = "";

let viewKey = "";

let navKey = "";

let mountedView = null;

let mountNumber = 0;

let branding = null;

let brandingKey = "";

let brandingCheck = null;

let brandingWatch = null;

let brandingNumber = 0;

let exitQuestion = null;

let loginPending = false;

let refreshPending = false;

let selectionPending = false;

let logoutPending = false;

const errorNotices = new Set;

const events = new AbortController;

function node(tag, className = "", text = null) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== null) element.textContent = String(text);
    return element;
}

function listen(element, event, callback) {
    element.addEventListener(event, callback, {
        signal: events.signal
    });
}

function scopeOf(state) {
    return state.status === "authenticated" ? JSON.stringify([ state.user.id, state.business.id, state.permissions ]) : state.status;
}

function route() {
    const id = location.hash.slice(1);
    if ([ "inicio", "mi-acceso", "equipos", "configuracion", "catalogo", "mesas", "comandas", "caja", "tickets", "ventas", "preparacion", "usuarios" ].includes(id)) return id;
    history.replaceState(null, "", `${location.pathname}${location.search}#inicio`);
    return "inicio";
}

function showError(error) {
    if (active && error?.code !== "AUTH_CANCELLED") {
        errorNotices.add(notify(error?.message || "No se pudo completar la acción.", {
            kind: "error"
        }));
    }
}

function verifiedTime(state) {
    try {
        return state.checkedAt ? formatDateTime(state.checkedAt) : "Pendiente";
    } catch {
        return "Fecha no disponible";
    }
}

function disposeView() {
    mountNumber += 1;
    mountedView?.dispose();
    mountedView = null;
}

function stopBranding() {
    brandingNumber += 1;
    brandingWatch?.dispose();
    brandingWatch = null;
    branding = null;
    brandingKey = "";
    brandingCheck = null;
}

function ensureBranding(state) {
    if (!auth.can("business.read")) {
        if (brandingKey) stopBranding();
        return;
    }
    const key = state.user.id + ":" + state.business.id;
    if (key !== brandingKey) {
        stopBranding();
        brandingKey = key;
        brandingCheck = state.checkedAt;
        const ticket = brandingNumber;
        void import("./settings.js").then(module => {
            if (!active || ticket !== brandingNumber || auth.getAuthState().status !== "authenticated") return;
            brandingWatch = module.watchBranding(record => {
                if (!active || ticket !== brandingNumber || JSON.stringify(record) === JSON.stringify(branding)) return;
                branding = record;
                render(auth.getAuthState());
            });
        }).catch(() => {});
    } else if (state.checkedAt !== brandingCheck) {
        brandingCheck = state.checkedAt;
        void brandingWatch?.refresh();
    }
}

function paintLogo(name) {
    const mark = $("brand-mark"), logo = branding?.logo_path;
    const initial = [ ...name.trim() || "S" ][0].toLocaleUpperCase("es-ES");
    if (!logo) {
        mark.textContent = initial;
        return;
    }
    if (mark.firstElementChild?.getAttribute("src") === logo) return;
    const image = node("img", "app-brand-image");
    image.alt = "";
    image.src = logo;
    image.addEventListener("error", () => {
        if (image.isConnected && mark.firstChild === image) mark.textContent = initial;
    }, {
        once: true
    });
    mark.replaceChildren(image);
}

function clearWorkspace() {
    disposeView();
    stopBranding();
    $("workspace").hidden = true;
    $("app-view").replaceChildren();
    $("app-nav").replaceChildren();
    $("side-business").textContent = "—";
    $("side-role").textContent = "—";
    $("session-email").textContent = "—";
    $("last-verification").textContent = "—";
    $("brand-name").textContent = "SWP";
    $("brand-mark").textContent = "S";
    $("access-badge").textContent = "Pendiente de verificar";
    $("active-business-select").replaceChildren();
    $("active-business-selection").hidden = true;
    document.title = "SWP TPV · Acceso";
    viewKey = "";
    navKey = "";
}

function renderGate(state) {
    const [title, description] = copy[state.status] || copy.error;
    $("access-title").textContent = title;
    $("access-message").textContent = state.error?.message || description;
    $("access-message").dataset.error = String(Boolean(state.error));
    $("access-gate").hidden = false;
    const busy = [ "idle", "checking", "signing_in", "signing_out" ].includes(state.status);
    const signInVisible = [ "anonymous", "error" ].includes(state.status) && state.error?.code !== "CONFIG";
    $("login-form").hidden = !signInVisible && state.status !== "signing_in";
    $("login-fields").disabled = !ready || busy || loginPending || logoutPending || navigator.onLine === false;
    $("login-submit").textContent = loginPending ? "Entrando…" : "Entrar al TPV";
    $("business-selection").hidden = state.status !== "business_required";
    const picker = $("business-select");
    picker.replaceChildren(node("option", "", "Selecciona un negocio"));
    picker.firstChild.value = "";
    if (state.status === "business_required") {
        for (const business of state.businesses) {
            const option = node("option", "", `${business.display_name} · ${business.role.name}`);
            option.value = business.id;
            picker.append(option);
        }
    }
    picker.disabled = selectionPending || logoutPending;
    $("gate-retry").hidden = busy || state.status === "anonymous";
    $("gate-retry").disabled = !ready || refreshPending || busy || navigator.onLine === false;
    $("gate-retry").textContent = refreshPending ? "Verificando…" : "Volver a verificar";
    $("access-identity").hidden = !state.user;
    $("access-identity").textContent = state.user ? `Cuenta: ${state.user.email}` : "";
}

function renderNavigation(state, current) {
    const key = JSON.stringify([ scopeOf(state), current ]);
    if (key === navKey) return;
    navKey = key;
    const list = node("div", "app-nav-list");
    const links = [ [ "inicio", "Inicio", "IN" ], [ "mi-acceso", "Mi acceso", "MI" ] ];
    if (auth.can("devices.read")) links.push([ "equipos", "Equipos", "EQ" ]);
    if (auth.can("settings.manage")) links.push([ "configuracion", "Configuración", "CF" ]);
    if (auth.can("catalog.read")) links.push([ "catalogo", "Catálogo", "CA" ]);
    if (auth.can("layout.read")) links.push([ "mesas", "Mesas y barra", "ME" ]);
    if (auth.can("orders.read")) links.push([ "comandas", "Comandas", "CO" ]);
    if (auth.can("preparation.read")) links.push([ "preparacion", "Cocina y barra", "CB" ]);
    if (auth.can("cash.read")) links.push([ "caja", "Caja", "CJ" ]);
    if (auth.can("documents.read")) links.push([ "tickets", "Tickets", "TI" ]);
    if (auth.can("sales.read")) links.push([ "ventas", "Ventas y devoluciones", "VE" ]);
    if ([ "business.read", "users.read", "settings.manage", "users.manage", "roles.manage" ].every(p => auth.can(p))) links.push([ "usuarios", "Usuarios y roles", "US" ]);
    for (const [id, label, mark] of links) {
        const link = node("a", "app-nav-link");
        if (id === "inicio") link.href = "./index.html#inicio"; else moduleLink(link, id, state.business.id);
        link.append(node("span", "app-nav-mark", mark), node("span", "", label));
        if (id === current) link.setAttribute("aria-current", "page");
        list.append(link);
    }
    list.append(node("p", "app-nav-caption", "MÓDULOS EN PREPARACIÓN"));
    for (const item of plannedModules.filter(item => !item.ready && auth.can(item.permission))) {
        const button = node("button", "app-nav-link app-nav-pending");
        button.type = "button";
        button.disabled = true;
        button.dataset.module = item.id;
        button.title = "Este módulo se añadirá en una próxima entrega.";
        button.append(node("span", "", item.name), node("small", "", "Pendiente"));
        list.append(button);
    }
    $("app-nav").replaceChildren(list);
}

function sectionHeader(eyebrow, title, description) {
    const header = node("header", "app-page-heading");
    header.append(node("p", "swp-eyebrow", eyebrow));
    const heading = node("h1", "", title);
    heading.id = "view-title";
    heading.tabIndex = -1;
    header.append(heading, node("p", "app-lead", description));
    return header;
}

function homeView(state) {
    const fragment = document.createDocumentFragment();
    fragment.append(sectionHeader("", "Selecciona un módulo", ""));
    const grid = node("div", "app-module-grid");
    const visible = plannedModules.filter(item => auth.can(item.permission) && (item.id !== "usuarios" || [ "business.read", "users.read", "settings.manage", "users.manage", "roles.manage" ].every(p => auth.can(p))));
    const marks = {
        equipos: "EQ",
        mesas: "ME",
        comandas: "CO",
        preparacion: "CB",
        catalogo: "CA",
        caja: "CJ",
        ventas: "VE",
        tickets: "TI",
        configuracion: "CF",
        usuarios: "US",
        offline: "SC"
    };
    const entries = [ ...visible ];
    if ([ "business.read", "orders.read", "orders.write", "catalog.read" ].every(p => auth.can(p))) entries.push({
        id: "offline",
        name: "Sin conexión y sincronización"
    });
    for (const item of entries) {
        const card = moduleLink(node("a", "swp-card app-module app-module-ready"), item.id, state.business.id);
        card.dataset.module = item.id;
        card.append(node("span", "app-module-icon", marks[item.id]), node("h2", "", item.name));
        grid.append(card);
    }
    if (!entries.length) grid.append(node("p", "", "Sin módulos disponibles para este perfil."));
    fragment.append(grid);
    return fragment;
}

function mountFeatureView(id, state) {
    const container = $("app-view");
    const ticket = ++mountNumber;
    const definition = {
        equipos: {
            permission: "devices.read",
            title: "Equipos",
            load: () => import("./devices.js"),
            mount: "mountDevices",
            files: "js/devices.js y css/devices.css",
            denied: "Este perfil no puede consultar equipos."
        },
        configuracion: {
            permission: "settings.manage",
            title: "Configuración",
            load: () => import("./settings.js"),
            mount: "mountSettings",
            files: "js/settings.js y css/settings.css",
            denied: "Este perfil no puede gestionar la configuración."
        },
        catalogo: {
            permission: "catalog.read",
            title: "Catálogo",
            load: () => import("./catalog.js"),
            mount: "mountCatalog",
            files: "js/catalog.js y css/catalog.css",
            denied: "Este perfil no puede consultar el catálogo."
        },
        usuarios: {
            permission: "users.manage",
            title: "Usuarios y roles",
            load: () => import("./users.js"),
            mount: "mountUsers",
            files: "js/users.js, css/users.css y migración 005",
            denied: "Este perfil no puede gestionar usuarios y roles."
        },
        preparacion: {
            permission: "preparation.read",
            title: "Cocina y barra",
            load: () => import("./preparation.js"),
            mount: "mountPreparation",
            files: "js/preparation.js y css/preparation.css",
            denied: "Este perfil no puede consultar cocina y barra."
        },
        ventas: {
            permission: "sales.read",
            title: "Ventas y devoluciones",
            load: () => import("./sales.js"),
            mount: "mountSales",
            files: "js/sales.js y css/sales.css",
            denied: "Este perfil no puede consultar ventas."
        },
        tickets: {
            permission: "documents.read",
            title: "Tickets",
            load: () => import("./tickets.js"),
            mount: "mountTickets",
            files: "js/tickets.js y css/tickets.css",
            denied: "Este perfil no puede consultar tickets."
        },
        caja: {
            permission: "cash.read",
            title: "Caja",
            load: () => import("./cash.js"),
            mount: "mountCash",
            files: "js/cash.js y css/cash.css",
            denied: "Este perfil no puede consultar caja."
        },
        comandas: {
            permission: "orders.read",
            title: "Comandas",
            load: () => import("./orders.js"),
            mount: "mountOrders",
            files: "js/orders.js y css/orders.css",
            denied: "Este perfil no puede consultar comandas."
        },
        mesas: {
            permission: "layout.read",
            title: "Mesas y barra",
            load: () => import("./tables.js"),
            mount: "mountTables",
            files: "js/tables.js y css/tables.css",
            denied: "Este perfil no puede consultar mesas y barra."
        }
    }[id];
    if (!auth.can(definition.permission)) {
        container.replaceChildren(sectionHeader("ACCESO RESTRINGIDO", definition.denied, "Regresa a Inicio o consulta las capacidades de tu cuenta en Mi acceso."));
        return;
    }
    container.replaceChildren(sectionHeader(definition.title.toUpperCase(), "Cargando " + definition.title.toLowerCase() + "…", "Consultando el módulo del TPV."));
    const identity = state.user.id + ":" + state.business.id;
    const sameAccount = () => {
        const now = auth.getAuthState();
        return active && now.status === "authenticated" && now.user.id + ":" + now.business.id === identity;
    };
    void definition.load().then(module => {
        const now = auth.getAuthState();
        if (!active || ticket !== mountNumber || now.status !== "authenticated" || now.user.id + ":" + now.business.id !== identity || !auth.can(definition.permission)) return;
        const focusHeading = document.activeElement?.id === "view-title";
        mountedView = module[definition.mount](container, {
            onSaved: async () => {
                if (!sameAccount()) return;
                await (brandingWatch?.refresh());
                if (sameAccount()) await auth.refreshAuth();
            }
        });
        $("view-title")?.focus({
            preventScroll: true
        });
        window.scrollTo({
            top: 0
        });
    }).catch(() => {
        if (active && ticket === mountNumber) container.replaceChildren(sectionHeader(definition.title.toUpperCase(), "No se pudo cargar el módulo.", "Comprueba " + definition.files + " y recarga la página."));
    });
}

function accessView(state) {
    const fragment = document.createDocumentFragment();
    fragment.append(sectionHeader("SESIÓN Y PERMISOS", "Tu acceso, de un vistazo.", "Esta información procede de tu cuenta y del negocio seleccionado. Los permisos se comprueban de nuevo al regresar a la pestaña y periódicamente."));
    const summary = node("section", "swp-card");
    summary.append(node("h2", "app-section-title", "Cuenta verificada"));
    const details = node("dl", "swp-details");
    for (const [label, value] of [ [ "Correo", state.user.email ], [ "Negocio", state.business.display_name ], [ "Perfil", state.business.role.name ], [ "Código de perfil", state.business.role.code ], [ "Moneda", state.business.currency ], [ "Zona horaria", state.business.timezone ] ]) {
        const row = node("div");
        row.append(node("dt", "", label), node("dd", "", value));
        details.append(row);
    }
    const checked = node("div");
    const time = node("dd", "", verifiedTime(state));
    time.dataset.checkedTime = "";
    checked.append(node("dt", "", "Última verificación"), time);
    details.append(checked);
    summary.append(details);
    fragment.append(summary);
    const permissions = node("section", "swp-card app-permissions-card");
    permissions.append(node("h2", "app-section-title", `Permisos actuales (${state.permissions.length})`), node("p", "app-small", "Son las capacidades concedidas a tu perfil. No se pueden editar desde esta pantalla."));
    const list = node("ul", "app-permission-list");
    for (const permission of state.permissions) list.append(node("li", "", permission));
    if (!state.permissions.length) list.append(node("li", "", "Sin permisos asignados."));
    permissions.append(list);
    fragment.append(permissions);
    return fragment;
}

function render(state) {
    if (!active) return;
    if (!businessContextReady && [ "authenticated", "business_required" ].includes(state.status)) {
        clearWorkspace();
        renderGate({
            status: "checking",
            error: null,
            user: state.user
        });
        return;
    }
    if ([ "anonymous", "signing_in", "signing_out", "no_access" ].includes(state.status)) clearOfflineUnlocks();
    const requested = requestedBusiness();
    if (requested && [ "authenticated", "business_required" ].includes(state.status) && state.business?.id !== requested) {
        clearWorkspace();
        renderGate({
            status: "no_access",
            user: state.user,
            error: null
        });
        return;
    }
    const scope = scopeOf(state);
    if (scope !== lastScope) {
        stopBranding();
        exitQuestion?.abort();
        for (const dismiss of errorNotices) dismiss();
        errorNotices.clear();
        lastScope = scope;
        $("login-password").value = "";
        if (state.status === "authenticated" || state.status === "signing_out") $("login-form").reset();
    }
    const mayLogout = ![ "idle", "anonymous", "signing_out" ].includes(state.status);
    $("app-logout").hidden = !mayLogout && !logoutPending;
    $("app-logout").disabled = !ready || logoutPending || state.status === "signing_out";
    $("app-logout").textContent = logoutPending ? "Saliendo…" : "Salir";
    if (state.status !== "authenticated") {
        clearWorkspace();
        renderGate(state);
        return;
    }
    ensureBranding(state);
    if (branding?.id === state.business.id) state = {
        ...state,
        business: {
            ...state.business,
            display_name: branding.display_name,
            timezone: branding.timezone,
            locale: branding.locale
        }
    };
    try {
        configureUI({
            locale: "es-ES",
            timeZone: state.business.timezone
        });
    } catch {
        configureUI({
            locale: "es-ES",
            timeZone: "Europe/Madrid"
        });
    }
    $("access-gate").hidden = true;
    $("login-password").value = "";
    $("access-identity").textContent = "";
    $("business-select").replaceChildren();
    $("workspace").hidden = false;
    $("brand-name").textContent = state.business.display_name;
    paintLogo(state.business.display_name);
    $("side-business").textContent = state.business.display_name;
    $("side-role").textContent = state.business.role.name;
    $("active-business-selection").hidden = state.businesses.length < 2;
    const activePicker = $("active-business-select");
    activePicker.replaceChildren();
    for (const business of state.businesses) {
        const option = node("option", "", business.display_name);
        option.value = business.id;
        option.selected = business.id === state.business.id;
        activePicker.append(option);
    }
    activePicker.disabled = selectionPending || logoutPending || refreshPending || state.refreshing;
    $("session-email").textContent = state.user.email;
    $("last-verification").textContent = `Verificado: ${verifiedTime(state)}`;
    $("access-badge").textContent = state.refreshing || refreshPending ? "Verificando de nuevo…" : "Acceso verificado";
    $("app-refresh").disabled = refreshPending || selectionPending || logoutPending || state.refreshing;
    $("app-refresh").textContent = state.refreshing || refreshPending ? "Verificando…" : "Verificar sesión";
    const current = route();
    renderNavigation(state, current);
    const feature = [ "equipos", "configuracion", "catalogo", "mesas", "comandas", "caja", "tickets", "ventas", "preparacion", "usuarios" ].includes(current);
    const nextView = JSON.stringify([ current, state.user, feature ? state.business.id : state.business, state.permissions ]);
    if (nextView !== viewKey) {
        viewKey = nextView;
        disposeView();
        if (feature) mountFeatureView(current, state); else $("app-view").replaceChildren(current === "mi-acceso" ? accessView(state) : homeView(state));
    }
    document.querySelectorAll("[data-checked-time]").forEach(el => {
        el.textContent = verifiedTime(state);
    });
    document.title = `${state.business.display_name} · ${{
        inicio: "Inicio",
        "mi-acceso": "Mi acceso",
        equipos: "Equipos",
        configuracion: "Configuración",
        catalogo: "Catálogo",
        mesas: "Mesas y barra",
        comandas: "Comandas",
        caja: "Caja",
        tickets: "Tickets",
        ventas: "Ventas y devoluciones",
        preparacion: "Cocina y barra",
        usuarios: "Usuarios y roles"
    }[current]} · TPV`;
}

async function retry() {
    if (!active || !auth || refreshPending || loginPending || logoutPending || selectionPending) return;
    refreshPending = true;
    render(auth.getAuthState());
    try {
        await auth.refreshAuth();
    } catch (error) {
        showError(error);
    } finally {
        refreshPending = false;
        if (active) render(auth.getAuthState());
    }
}

async function signOut() {
    if (!active || !auth || logoutPending || exitQuestion) return;
    const scope = scopeOf(auth.getAuthState());
    const controller = new AbortController;
    exitQuestion = controller;
    try {
        const accepted = await confirmAction({
            title: "¿Salir de este equipo?",
            message: "Cerrarás la sesión de este navegador. Los demás equipos podrán seguir trabajando.",
            confirmLabel: "Cerrar sesión",
            signal: controller.signal
        });
        if (!active || !accepted || controller.signal.aborted || scope !== scopeOf(auth.getAuthState())) return;
        logoutPending = true;
        await auth.logout();
    } catch (error) {
        showError(error);
    } finally {
        if (exitQuestion === controller) exitQuestion = null;
        logoutPending = false;
        if (active) {
            render(auth.getAuthState());
            if (auth.getAuthState().status === "anonymous") $("login-email").focus();
        }
    }
}

async function bootstrap() {
    listen($("login-form"), "submit", async event => {
        event.preventDefault();
        if (!ready || !auth || loginPending || logoutPending || refreshPending || selectionPending || !$("login-form").reportValidity()) return;
        const email = $("login-email").value.trim();
        let password = $("login-password").value;
        $("login-password").value = "";
        loginPending = true;
        try {
            businessContextReady = !requestedBusiness();
            const state = await auth.login(email, password);
            const wanted = requestedBusiness();
            if (wanted && state.businesses.some(b => b.id === wanted) && state.business?.id !== wanted) await auth.selectBusiness(wanted);
            businessContextReady = true;
        } catch (error) {
            if (error?.code !== "AUTH_CANCELLED" && !auth.getAuthState().error) showError(error);
        } finally {
            password = "";
            loginPending = false;
            businessContextReady = true;
            if (active) {
                render(auth.getAuthState());
                if (auth.getAuthState().status === "authenticated") $("view-title")?.focus({
                    preventScroll: true
                });
            }
        }
    });
    initializeUI();
    listen(document.querySelector(".app-skip"), "click", event => {
        event.preventDefault();
        $("main-content").focus();
    });
    stopTheme = subscribeTheme(theme => {
        $("app-theme").value = theme.mode;
    });
    stopNetwork = bindConnectionIndicator($("app-network"));
    $("app-theme").disabled = false;
    listen($("app-theme"), "change", event => setTheme(event.target.value));
    listen($("app-logout"), "click", signOut);
    listen($("app-refresh"), "click", retry);
    listen($("gate-retry"), "click", retry);
    async function changeBusiness(event) {
        const id = event.target.value;
        if (!id || !auth || selectionPending || logoutPending) return;
        selectionPending = true;
        try {
            await auth.selectBusiness(id);
        } catch (error) {
            showError(error);
        } finally {
            selectionPending = false;
            if (active) render(auth.getAuthState());
        }
    }
    listen($("business-select"), "change", changeBusiness);
    listen($("active-business-select"), "change", changeBusiness);
    listen(window, "hashchange", () => {
        if (!auth) return;
        render(auth.getAuthState());
        if (!ready || auth.getAuthState().status !== "authenticated") return;
        $("view-title")?.focus({
            preventScroll: true
        });
        window.scrollTo({
            top: 0
        });
    });
    auth = await (import("./auth.js"));
    if (!active) return;
    stopAuth = auth.subscribeAuth(render);
    await auth.initializeAuth();
    const targetBusiness = requestedBusiness();
    if (targetBusiness) {
        const current = auth.getAuthState();
        if (current.businesses.some(b => b.id === targetBusiness) && current.business?.id !== targetBusiness) await auth.selectBusiness(targetBusiness); else if ([ "authenticated", "business_required" ].includes(current.status) && !current.businesses.some(b => b.id === targetBusiness)) {
            businessContextReady = true;
            clearWorkspace();
            renderGate({
                status: "no_access",
                user: current.user,
                error: null
            });
            return;
        }
    }
    businessContextReady = true;
    ready = true;
    if (active) render(auth.getAuthState());
}

function destroy() {
    if (!active) return;
    active = false;
    ready = false;
    events.abort();
    exitQuestion?.abort();
    stopAuth?.();
    stopTheme?.();
    stopNetwork?.();
    navigation.dispose();
    auth?.disposeAuth();
    disposeUI();
    clearWorkspace();
    $("login-form").reset();
}

window.addEventListener("pagehide", destroy, {
    once: true
});

window.addEventListener("pageshow", event => {
    if (event.persisted) window.location.reload();
});

void bootstrap().catch(() => {
    if (!active) return;
    clearWorkspace();
    $("access-gate").hidden = false;
    $("access-title").textContent = "Faltan archivos o no se pudieron cargar";
    $("access-message").textContent = "Comprueba js/auth.js, js/db.js, js/config.js y js/ui.js. Abre index.html con Live Server o GitHub Pages y recarga.";
    $("access-message").dataset.error = "true";
});
