// Name index across the workspace, extra (other mods') folders and vanilla. No VS Code dependency.

const KIND_CODES = { s: "status", p: "passive", x: "spell", i: "interrupt" };
// Statuses the engine knows that no stats file defines (found by checking vanilla against itself).
const BUILTINS = { DYING: "status" };
const KIND_LABEL ={ status: "status", passive: "passive", spell: "spell", interrupt: "interrupt", group: "status group", any: "stats entry" };

class NameIndex {
  constructor(vanilla) {
    this.files = new Map();        // file key -> { defs, refs, source: "workspace" | "extra" }
    this.defs = new Map();         // name -> [def + { key, source }]
    this.vanilla = vanilla || { files: [], groups: [], entries: {} };
    this.vanillaGroups = new Set(this.vanilla.groups);
    this.whitelist = new Set();
    this._lower = null;            // lowercased name -> [names], built lazily
  }

  setWhitelist(names) { this.whitelist = new Set(names); }

  setFile(key, parsed, source = "workspace") {
    this.removeFile(key);
    this.files.set(key, { ...parsed, source });
    for (const d of parsed.defs) {
      if (!this.defs.has(d.name)) this.defs.set(d.name, []);
      this.defs.get(d.name).push({ ...d, key, source });
    }
    this._lower = null;
  }

  removeFile(key) {
    const old = this.files.get(key);
    if (!old) return;
    this.files.delete(key);
    for (const d of old.defs) {
      const list = (this.defs.get(d.name) || []).filter(x => x.key !== key);
      if (list.length) this.defs.set(d.name, list); else this.defs.delete(d.name);
    }
    this._lower = null;
  }

  // Every definition of a name: [{ kind, source, key?, line, start?, subtype?, vanillaFile? }]
  lookup(name) {
    const out = [...(this.defs.get(name) || [])];
    const v = this.vanilla.entries[name];
    if (v) out.push({ name, kind: KIND_CODES[v[0]] || v[0], source: "vanilla", vanillaFile: this.vanilla.files[v[1]], line: v[2], subtype: v[3] });
    if (this.vanillaGroups.has(name)) out.push({ name, kind: "group", source: "vanilla" });
    if (BUILTINS[name]) out.push({ name, kind: BUILTINS[name], source: "engine" });
    return out;
  }

  // null if the reference resolves; else { code: "unknown" | "wrongKind", message, kinds, caseMatch? }
  check(ref) {
    if (this.whitelist.has(ref.name)) return null;
    const defs = this.lookup(ref.name);
    const wanted = ref.kinds;
    if (wanted.includes("any") ? defs.length : defs.some(d => wanted.includes(d.kind))) return null;
    const want = wanted.map(k => KIND_LABEL[k] || k).join(" or ");
    if (defs.length) {
      const has = [...new Set(defs.map(d => KIND_LABEL[d.kind] || d.kind))].join("/");
      return { code: "wrongKind", kinds: wanted, message: `'${ref.name}' is a ${has}, not a ${want}.` };
    }
    const caseMatch = this.caseInsensitive(ref.name, wanted);
    const hint = caseMatch ? ` Did you mean '${caseMatch}'? (names are case-sensitive)` : "";
    return { code: "unknown", kinds: wanted, caseMatch, message: `Unknown ${want} '${ref.name}'.${hint}` };
  }

  // Every name of the given kinds: [{ name, kind, source, subtype }]. Workspace first.
  namesOfKinds(kinds) {
    const any = kinds.includes("any"), seen = new Set(), out = [];
    const add = (name, kind, source, subtype) => {
      if (seen.has(name) || !(any || kinds.includes(kind))) return;
      seen.add(name);
      out.push({ name, kind, source, subtype });
    };
    for (const [name, list] of this.defs) for (const d of list) add(name, d.kind, d.source, d.subtype);
    for (const [name, v] of Object.entries(this.vanilla.entries)) add(name, KIND_CODES[v[0]] || v[0], "vanilla", v[3]);
    for (const g of this.vanillaGroups) add(g, "group", "vanilla");
    for (const [n, k] of Object.entries(BUILTINS)) add(n, k, "engine");
    for (const w of this.whitelist) if (!seen.has(w)) { seen.add(w); out.push({ name: w, kind: "whitelist", source: "whitelist" }); }
    return out;
  }

  caseInsensitive(name, kinds) {
    if (!this._lower) {
      this._lower = new Map();
      const add = n => { const k = n.toLowerCase(); if (!this._lower.has(k)) this._lower.set(k, []); this._lower.get(k).push(n); };
      for (const n of this.defs.keys()) add(n);
      for (const n of Object.keys(this.vanilla.entries)) add(n);
      for (const n of this.vanillaGroups) add(n);
    }
    const hits = (this._lower.get(name.toLowerCase()) || []).filter(n => n !== name);
    return hits.find(n => this.lookup(n).some(d => kinds.includes("any") || kinds.includes(d.kind))) || null;
  }

  // Up to `max` names of the right kinds within edit distance 2 (typo suggestions).
  similar(name, kinds, max = 3) {
    const scored = [];
    for (const c of this.namesOfKinds(kinds)) {
      if (Math.abs(c.name.length - name.length) > 2) continue;
      const d = distance(name.toLowerCase(), c.name.toLowerCase(), 2);
      if (d <= 2 && c.name !== name) scored.push([d, c.name]);
    }
    return scored.sort((a, b) => a[0] - b[0]).slice(0, max).map(s => s[1]);
  }
}

// Levenshtein distance, giving up (returns limit + 1) once it must exceed `limit`.
function distance(a, b, limit) {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      best = Math.min(best, cur[j]);
    }
    if (best > limit) return limit + 1;
    prev = cur;
  }
  return prev[b.length];
}

module.exports = { NameIndex, KIND_LABEL };
