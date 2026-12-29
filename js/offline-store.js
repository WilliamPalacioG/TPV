const BASE = new URL("../", import.meta.url).pathname;

export const UNLOCK_KEY = "swp-offline-unlock:" + BASE;

let opening;

export function clearOfflineUnlocks() {
    try {
        sessionStorage.removeItem(UNLOCK_KEY);
    } catch {}
}

export function rememberScope(key) {
    sessionStorage.setItem(UNLOCK_KEY, key);
}

export function unlockedScope() {
    try {
        return sessionStorage.getItem(UNLOCK_KEY);
    } catch {
        return null;
    }
}

function open() {
    if (!opening) opening = new Promise((resolve, reject) => {
        const r = indexedDB.open("swp-offline:" + BASE, 1);
        r.onupgradeneeded = () => {
            r.result.createObjectStore("snapshots", {
                keyPath: "key"
            });
            r.result.createObjectStore("drafts", {
                keyPath: "id"
            });
        };
        r.onerror = r.onblocked = () => reject(new Error("No se puede abrir IndexedDB. Permite el almacenamiento del sitio."));
        r.onsuccess = () => {
            r.result.onversionchange = () => {
                r.result.close();
                opening = null;
            };
            resolve(r.result);
        };
    }).catch(e => {
        opening = null;
        throw e;
    });
    return opening;
}

async function tx(name, mode, fn) {
    const d = await open();
    return new Promise((resolve, reject) => {
        const t = d.transaction(name, mode), s = t.objectStore(name);
        let result, failure;
        t.oncomplete = () => resolve(result);
        t.onabort = () => reject(failure || t.error || new Error("No se pudo conservar el cambio local."));
        try {
            fn(s, v => {
                result = v;
            }, e => {
                failure = e;
                t.abort();
            });
        } catch (e) {
            failure = e;
            t.abort();
        }
    });
}

export function getSnapshot(key) {
    return tx("snapshots", "readonly", (s, done) => {
        s.get(key).onsuccess = e => done(e.target.result || null);
    });
}

export function putSnapshot(value) {
    return tx("snapshots", "readwrite", (s, done) => {
        s.put(value);
        done(value);
    });
}

export async function listDrafts(key) {
    const all = await tx("drafts", "readonly", (s, done) => {
        s.getAll().onsuccess = e => done(e.target.result);
    });
    return all.filter(d => d.key === key).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

export function changeDraft(id, key, revision, edit) {
    return tx("drafts", "readwrite", (s, done, fail) => {
        s.get(id).onsuccess = e => {
            try {
                const old = e.target.result;
                if (old && (old.key !== key || old.revision !== revision)) throw new Error("Otra pestaña modificó este borrador. Actualiza antes de continuar.");
                if (!old && revision !== null) throw new Error("El borrador ya no existe.");
                const value = edit(old ? structuredClone(old) : null);
                if (!value || value.id !== id || value.key !== key) throw new Error("Identidad del borrador no válida.");
                value.revision = (old?.revision || 0) + 1;
                s.put(value);
                done(value);
            } catch (error) {
                fail(error);
            }
        };
    });
}

export function reviseDraft(old, replacement) {
    return tx("drafts", "readwrite", (s, done, fail) => {
        s.get(old.id).onsuccess = e => {
            try {
                const current = e.target.result;
                if (!current || current.key !== old.key || current.revision !== old.revision || current.state !== "blocked" || current.replacedBy) throw new Error("Otra pestaña ya revisó este rechazo. Actualiza la lista.");
                if (replacement.key !== old.key || replacement.replaces !== old.id) throw new Error("Copia de revisión no válida.");
                replacement.revision = 1;
                s.add(replacement);
                s.put({
                    ...current,
                    state: "replaced",
                    replacedBy: replacement.id,
                    revision: current.revision + 1
                });
                done(replacement);
            } catch (error) {
                fail(error);
            }
        };
    });
}
