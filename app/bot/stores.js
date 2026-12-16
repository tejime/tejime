// Key-value stores with one interface: get / set / del / list(prefix), plus
// create(k, v): write only if the key doesn't exist yet, atomically; returns
// true if this call created it. Used so concurrent requests can't both "win".
import { getStore } from "@netlify/blobs";

export function blobStore(name = "tejime") {
  const s = getStore({ name, consistency: "strong" });
  return {
    get: (k) => s.get(k, { type: "json" }),
    set: (k, v) => s.setJSON(k, v),
    create: async (k, v) => {
      const r = await s.setJSON(k, v, { onlyIfNew: true });
      if (typeof r?.modified === "boolean") return r.modified;
      // A service that doesn't report the outcome: fall back to check-then-set
      // (can rarely double-post, but never silently drops an announcement).
      if ((await s.get(k, { type: "json" })) != null && JSON.stringify(await s.get(k, { type: "json" })) !== JSON.stringify(v)) return false;
      await s.setJSON(k, v);
      return true;
    },
    del: (k) => s.delete(k),
    list: async (prefix) => (await s.list({ prefix })).blobs.map((b) => b.key),
  };
}

export function memoryStore(init = {}) {
  const m = new Map(Object.entries(init));
  const clone = (v) => (v === undefined ? null : JSON.parse(JSON.stringify(v)));
  return {
    get: async (k) => clone(m.get(k)),
    set: async (k, v) => { m.set(k, clone(v)); },
    create: async (k, v) => { if (m.has(k)) return false; m.set(k, clone(v)); return true; },
    del: async (k) => { m.delete(k); },
    list: async (prefix) => [...m.keys()].filter((k) => k.startsWith(prefix)),
    dump: () => Object.fromEntries(m),
  };
}

/** JSON-file store for running the bot locally. */
export async function fileStore(path) {
  const fs = await import("node:fs");
  const data = fs.existsSync(path) ? JSON.parse(fs.readFileSync(path, "utf8")) : {};
  const save = () => { fs.writeFileSync(path + ".tmp", JSON.stringify(data, null, 2)); fs.renameSync(path + ".tmp", path); };
  return {
    get: async (k) => (k in data ? data[k] : null),
    set: async (k, v) => { data[k] = v; save(); },
    create: async (k, v) => { if (k in data) return false; data[k] = v; save(); return true; },
    del: async (k) => { delete data[k]; save(); },
    list: async (prefix) => Object.keys(data).filter((k) => k.startsWith(prefix)),
  };
}
