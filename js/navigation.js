const ROOT = new URL("../", import.meta.url);

const MODULES = Object.freeze({
    equipos: "Equipos",
    configuracion: "Configuración",
    catalogo: "Catálogo",
    mesas: "Mesas y barra",
    comandas: "Comandas",
    caja: "Caja",
    tickets: "Tickets",
    ventas: "Ventas y devoluciones",
    preparacion: "Cocina y barra",
    usuarios: "Usuarios y roles",
    "mi-acceso": "Mi acceso",
    offline: "Sin conexión y sincronización"
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let installed;

export function requestedBusiness() {
    const value = new URL(location.href).searchParams.get("negocio");
    return value && UUID.test(value) ? value : null;
}

export function moduleURL(module, businessId = null) {
    if (!Object.hasOwn(MODULES, module)) throw new Error("Módulo no disponible.");
    const url = new URL(module === "offline" ? "offline.html" : "index.html", ROOT);
    url.searchParams.set("ventana", "1");
    if (businessId && UUID.test(businessId)) url.searchParams.set("negocio", businessId);
    if (module !== "offline") url.hash = module;
    return url.href;
}

export function moduleLink(link, module, businessId = null) {
    link.href = moduleURL(module, businessId);
    link.target = "_blank";
    link.rel = "noopener";
    return link;
}

export function returnHome() {
    const home = new URL("index.html#inicio", ROOT);
    try {
        const parent = window.opener;
        if (parent && !parent.closed && parent.location.origin === ROOT.origin && [ ROOT.pathname, ROOT.pathname + "index.html" ].includes(parent.location.pathname) && parent.document.body.dataset.view === "home") {
            parent.focus();
            window.close();
            setTimeout(() => location.assign(home.href), 150);
            return;
        }
    } catch {}
    location.assign(home.href);
}

export function installNavigation({business: business = () => requestedBusiness()} = {}) {
    if (installed) return installed;
    function layout() {
        const offline = location.pathname === ROOT.pathname + "offline.html";
        const route = offline ? "offline" : location.hash.slice(1);
        const isModule = Object.hasOwn(MODULES, route);
        document.body.dataset.view = isModule ? "module" : "home";
        const back = document.getElementById("app-return");
        if (back) back.hidden = !isModule;
        const title = document.getElementById("module-label");
        if (title) {
            title.textContent = isModule ? MODULES[route] : "";
            title.hidden = !isModule;
        }
        window.scrollTo({
            top: 0
        });
    }
    function click(event) {
        const link = event.target.closest?.("a[href]");
        if (!link || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || link.hasAttribute("download")) return;
        if (link.hasAttribute("data-return-home")) {
            event.preventDefault();
            returnHome();
            return;
        }
        const url = new URL(link.href, location.href);
        if (url.origin !== ROOT.origin) return;
        const offline = url.pathname === ROOT.pathname + "offline.html";
        const index = [ ROOT.pathname, ROOT.pathname + "index.html" ].includes(url.pathname);
        const module = offline ? "offline" : index ? url.hash.slice(1) : "";
        if (!Object.hasOwn(MODULES, module)) return;
        event.preventDefault();
        const destination = moduleURL(module, business());
        const width = Math.max(320, Math.min(1440, screen.availWidth || 1200));
        const height = Math.max(480, screen.availHeight || 900);
        const popup = window.open(destination, "_blank", `popup=yes,width=${width},height=${height},resizable=yes,scrollbars=yes`);
        if (popup) {
            try {
                popup.focus();
            } catch {}
        } else location.assign(destination);
    }
    document.addEventListener("click", click);
    window.addEventListener("hashchange", layout);
    layout();
    if ("serviceWorker" in navigator) {
        void navigator.serviceWorker.getRegistration(ROOT.href).then(reg => reg?.update()).catch(() => {});
    }
    installed = {
        dispose() {
            document.removeEventListener("click", click);
            window.removeEventListener("hashchange", layout);
            installed = null;
        }
    };
    return installed;
}
