// Finds stats-name definitions and references in one file's text. No VS Code dependency, so it can be
// tested with plain node.
//
// def: { name, kind, type, line, start, end }
//   kind: status | passive | spell | interrupt | group | <other stats type, e.g. Weapon>
// ref: { name, kinds, line, start, end, quoted }
//   kinds: the kinds the reference may resolve to (["status", "group"] for HasStatus); ["any"] for `using`.

const KIND_OF_TYPE = { StatusData: "status", PassiveData: "passive", SpellData: "spell", InterruptData: "interrupt" };

// Arguments that are never a stats name: functor target selectors and equipment slots.
const KEYWORDS = new Set([
  "SELF", "SWAP", "TARGET", "SOURCE", "GROUND", "OBSERVER_OBSERVER", "OBSERVER_TARGET", "OBSERVER_SOURCE",
  "MainHand", "OffHand", "MeleeMainHand", "MeleeOffHand", "RangedMainHand", "RangedOffHand", "Helmet", "Breast",
  "Cloak", "Gloves", "Boots", "Amulet", "Ring", "Ring2", "Underwear", "VanityBody", "VanityBoots",
  "MusicalInstrument", "Horns", "Overhead", "Wings", "Tail", "true", "false", "nil"
]);

const S = ["status"], SG = ["status", "group"], P = ["passive"], X = ["spell"], I = ["interrupt"], G = ["group"];

// Stats functors / conditions (also KHN, where only quoted arguments count).
//   number keys: that argument index; first: the first argument that isn't a keyword (optional target/slot args).
const SIGNATURES = {
  ApplyStatus: { first: S },
  RemoveStatus: { first: SG },
  ApplyEquipmentStatus: { first: S },
  SetStatusDuration: { first: S },
  HasStatus: { 0: SG },
  HasAnyStatus: { 0: SG, 2: S },
  StatusId: { 0: S },
  IsImmuneToStatus: { 0: SG },
  StatusImmunity: { 0: SG },
  StatusDurationLessThan: { 1: S },
  StatusDurationEqualOrMoreThan: { 1: S },
  GetStatusDuration: { 0: S },
  DownedStatus: { 0: S },
  HasAllyWithinRange: { 0: SG },
  HasEnemyWithinRange: { 0: SG },
  StatusHasStatusGroup: { 1: G },
  HasPassive: { 0: P },
  UnlockSpell: { 0: X },
  SpellId: { 0: X },
  IsSpellChildOrVariantFromContext: { 0: X },
  UseSpell: { first: X },
  CreateExplosion: { first: X },
  SpawnExtraProjectiles: { 0: X },
  AttackSpellOverride: { 0: X, 1: X },
  UnlockInterrupt: { 0: I }
};

// Osiris calls from Lua (Osi.Name(...)); only quoted arguments count.
const OSI_SIGNATURES = {
  ApplyStatus: { 1: S }, RemoveStatus: { 1: SG }, HasActiveStatus: { 1: S }, HasAppliedStatus: { 1: S },
  GetStatusTurns: { 1: S }, RemoveStatusesWithGroup: { 1: G },
  HasPassive: { 1: P }, AddPassive: { 1: P }, RemovePassive: { 1: P }, IsPassiveToggledOn: { 1: P },
  UseSpell: { 1: X }, AddSpell: { 1: X }, RemoveSpell: { 1: X }, HasSpell: { 1: X }
};

// Stats fields whose value is a ; or , separated list of names.
const FIELDS = {
  Passives: P, PassivesOnEquip: P, PassivesMainHand: P, PassivesOffHand: P,
  RootSpellID: X, SpellContainerID: X, ContainerSpells: X, CombatAIOverrideSpell: X, FollowUpOriginalSpell: X,
  ConcentrationSpellID: X,
  InterruptPrototype: I,
  StatusOnEquip: S, StatusInInventory: S, ItemWallStatus: S, PersonalStatusImmunities: SG,
  StatusGroups: G   // an engine enum (StatusGroupFlags): mods can't add groups
};

// LSX attributes (Progressions, PassiveLists/SpellLists, DefaultValues/Passives.lsx).
const LSX_FIELDS = { PassivesAdded: P, PassivesRemoved: P, Passives: P, Spells: X };

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

function fileKind(path) {
  const p = path.replace(/\\/g, "/").toLowerCase();
  if (p.endsWith(".txt")) return "stats";
  if (p.endsWith(".khn")) return "khn";
  if (p.endsWith(".lua")) return "lua";
  if (p.endsWith(".lsx")) return "lsx";
  return null;
}

// Split s[from..to) on top-level commas. Returns [{ text, start, end }] with absolute offsets.
function splitArgs(s, from, to) {
  const out = [];
  let depth = 0, quote = null, start = from;
  for (let i = from; i < to; i++) {
    const ch = s[i];
    if (quote) { if (ch === quote) quote = null; continue; }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "(" || ch === "{" || ch === "[") depth++;
    else if (ch === ")" || ch === "}" || ch === "]") depth--;
    else if (ch === "," && depth === 0) { out.push(trimmed(s, start, i)); start = i + 1; }
  }
  out.push(trimmed(s, start, to));
  return out;
}

function trimmed(s, start, end) {
  while (start < end && /\s/.test(s[start])) start++;
  while (end > start && /\s/.test(s[end - 1])) end--;
  return { text: s.slice(start, end), start, end };
}

// Index just past the ")" matching the "(" at s[open], or -1.
function matchParen(s, open) {
  let depth = 0, quote = null;
  for (let i = open; i < s.length; i++) {
    const ch = s[i];
    if (quote) { if (ch === quote) quote = null; continue; }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")" && --depth === 0) return i + 1;
  }
  return -1;
}

// A single name argument: X, 'X' or "X". Returns { name, start, end, quoted } (name's own span) or null.
function nameArg(arg, quotedOnly) {
  let t = arg.text, start = arg.start, quoted = false;
  if (t.length >= 2 && (t[0] === "'" || t[0] === '"') && t[t.length - 1] === t[0]) {
    t = t.slice(1, -1); start++; quoted = true;
  } else if (quotedOnly) return null;
  if (!IDENT.test(t) || (!quoted && KEYWORDS.has(t)) || /^\d/.test(t)) return null;
  return { name: t, start, end: start + t.length, quoted };
}

// Names in one argument: a single name, or a {'a','b'} list.
function namesInArg(s, arg, quotedOnly) {
  if (arg.text.startsWith("{") && arg.text.endsWith("}")) {
    return splitArgs(s, arg.start + 1, arg.end - 1).map(a => nameArg(a, quotedOnly)).filter(Boolean);
  }
  const n = nameArg(arg, quotedOnly);
  return n ? [n] : [];
}

const CALL = /([A-Za-z_][A-Za-z0-9_.]*)\s*\(/g;

// References made by function calls in s[from..to).
//   prefix: only calls whose name starts with this ("Osi." for Lua); signatures: the table to use.
function scanCalls(s, from, to, line, refs, { signatures, quotedOnly, prefix = "" }) {
  CALL.lastIndex = from;
  let m;
  while ((m = CALL.exec(s)) && m.index < to) {
    let fn = m[1];
    if (prefix) {
      if (!fn.startsWith(prefix)) continue;
      fn = fn.slice(prefix.length);
    } else if (fn.includes(".")) {
      fn = fn.slice(fn.lastIndexOf(".") + 1);
    }
    const sig = signatures[fn];
    if (!sig) continue;
    const open = m.index + m[0].length - 1;
    const close = matchParen(s, open);
    if (close < 0) continue;
    const args = splitArgs(s, open + 1, close - 1);
    const picked = new Map();   // arg index -> kinds
    for (const k of Object.keys(sig)) if (k !== "first") picked.set(Number(k), sig[k]);
    if (sig.first) {
      const i = args.findIndex(a => namesInArg(s, a, quotedOnly).length > 0);
      if (i >= 0) picked.set(i, sig.first);
    }
    for (const [i, kinds] of picked) {
      if (i >= args.length) continue;
      for (const n of namesInArg(s, args[i], quotedOnly)) {
        refs.push({ name: n.name, kinds, line, start: n.start, end: n.end, quoted: n.quoted, fn });
      }
    }
  }
}

// Names in a ; or , separated list at s[from..to).
function scanList(s, from, to, line, kinds, refs) {
  const re = /[^;,]+/g;
  re.lastIndex = from;
  let m;
  while ((m = re.exec(s)) && m.index < to) {
    const part = trimmed(s, m.index, Math.min(m.index + m[0].length, to));
    if (IDENT.test(part.text)) refs.push({ name: part.text, kinds, line, start: part.start, end: part.end });
  }
}

const ENTRY = /^\s*new entry\s+"([^"]*)"/;
const TYPE = /^\s*type\s+"([^"]*)"/;
const USING = /^\s*using\s+"([^"]*)"/;
const DATA = /^(\s*data\s+"([^"]+)"\s+")(.*)"\s*$/;

function parseStats(lines, sigs) {
  const defs = [], refs = [];
  let cur = null;
  lines.forEach((text, line) => {
    if (/^\s*\/\//.test(text)) return;
    let m;
    if ((m = ENTRY.exec(text))) {
      const start = text.indexOf('"') + 1;
      cur = { name: m[1], kind: null, type: null, line, start, end: start + m[1].length };
      defs.push(cur);
      return;
    }
    if ((m = TYPE.exec(text))) {
      if (cur) { cur.type = m[1]; cur.kind = KIND_OF_TYPE[m[1]] || m[1]; }
      return;
    }
    if ((m = USING.exec(text))) {
      const start = text.indexOf('"') + 1;
      if (m[1]) refs.push({ name: m[1], kinds: ["any"], line, start, end: start + m[1].length, using: true });
      return;
    }
    if ((m = DATA.exec(text))) {
      const field = m[2], from = m[1].length, to = from + m[3].length;
      if (FIELDS[field]) {
        scanList(text, from, to, line, FIELDS[field], refs);
      } else {
        scanCalls(text, from, to, line, refs, { signatures: sigs, quotedOnly: false });
      }
      if (cur && field === "StatusType") cur.subtype = m[3];
      if (cur && field === "SpellType") cur.subtype = m[3];
    }
  });
  return { defs, refs };
}

// Blank out Lua comments (keeping columns) so they aren't scanned.
function stripLuaComments(lines) {
  let inBlock = false;
  return lines.map(text => {
    let out = "", i = 0, quote = null;
    while (i < text.length) {
      if (inBlock) {
        const end = text.indexOf("]]", i);
        if (end < 0) { out += " ".repeat(text.length - i); i = text.length; break; }
        out += " ".repeat(end + 2 - i); i = end + 2; inBlock = false; continue;
      }
      const ch = text[i];
      if (quote) { out += ch; if (ch === "\\") { out += text[i + 1] || ""; i += 2; continue; } if (ch === quote) quote = null; i++; continue; }
      if (ch === "'" || ch === '"') { quote = ch; out += ch; i++; continue; }
      if (text.startsWith("--[[", i)) { inBlock = true; out += "    "; i += 4; continue; }
      if (text.startsWith("--", i)) { out += " ".repeat(text.length - i); break; }
      out += ch; i++;
    }
    return out;
  });
}

function parseKhn(lines, sigs) {
  const refs = [];
  stripLuaComments(lines).forEach((text, line) => scanCalls(text, 0, text.length, line, refs, { signatures: sigs, quotedOnly: true }));
  return { defs: [], refs };
}

const STATS_CREATE = /Ext\.Stats\.Create\(\s*(["'])([A-Za-z_][A-Za-z0-9_]*)\1\s*,\s*(["'])([A-Za-z]+)\3/g;

function parseLua(lines) {
  const defs = [], refs = [];
  stripLuaComments(lines).forEach((text, line) => {
    scanCalls(text, 0, text.length, line, refs, { signatures: OSI_SIGNATURES, quotedOnly: true, prefix: "Osi." });
    scanCalls(text, 0, text.length, line, refs, { signatures: { Get: { 0: ["any"] } }, quotedOnly: true, prefix: "Ext.Stats." });
    let m;
    STATS_CREATE.lastIndex = 0;
    while ((m = STATS_CREATE.exec(text))) {
      const start = m.index + m[0].indexOf(m[2]);
      defs.push({ name: m[2], kind: KIND_OF_TYPE[m[4]] || m[4], type: m[4], line, start, end: start + m[2].length });
    }
  });
  return { defs, refs };
}

const LSX_ATTR = /<attribute\s+id="([A-Za-z]+)"[^>]*?\svalue="([^"]*)"/g;

function parseLsx(lines, sigs, path) {
  const refs = [];
  const defaultPassives = /DefaultValues[\\/]Passives\.lsx$/i.test(path);
  lines.forEach((text, line) => {
    LSX_ATTR.lastIndex = 0;
    let m;
    while ((m = LSX_ATTR.exec(text))) {
      const id = m[1];
      const from = m.index + m[0].length - m[2].length - 1, to = from + m[2].length;
      const kinds = LSX_FIELDS[id] || (defaultPassives && id === "Add" ? P : null);
      if (kinds) scanList(text, from, to, line, kinds, refs);
      else if (id === "Boosts") scanCalls(text, from, to, line, refs, { signatures: sigs, quotedOnly: false });
    }
  });
  return { defs: [], refs };
}

// extraSignatures: user additions, same shape as SIGNATURES.
function parseText(path, text, extraSignatures) {
  const kind = fileKind(path);
  const lines = text.split(/\r?\n/);
  const sigs = extraSignatures ? { ...SIGNATURES, ...extraSignatures } : SIGNATURES;
  if (kind === "stats") return parseStats(lines, sigs);
  if (kind === "khn") return parseKhn(lines, sigs);
  if (kind === "lua") return parseLua(lines);
  if (kind === "lsx") return parseLsx(lines, sigs, path);
  return { defs: [], refs: [] };
}

// For completion: the kinds expected at `col` of a stats/khn line, and the span of the partial name there.
// Returns { kinds, start, end, quoted } or null.
function expectedAt(path, lineText, col, extraSignatures) {
  const kind = fileKind(path);
  if (kind !== "stats" && kind !== "khn") return null;
  const sigs = extraSignatures ? { ...SIGNATURES, ...extraSignatures } : SIGNATURES;

  // The partial word under the cursor.
  let start = col;
  while (start > 0 && /[A-Za-z0-9_]/.test(lineText[start - 1])) start--;
  let end = col;
  while (end < lineText.length && /[A-Za-z0-9_]/.test(lineText[end])) end++;
  const quoted = lineText[start - 1] === "'" || lineText[start - 1] === '"';

  if (kind === "stats") {
    if (/^\s*\/\//.test(lineText)) return null;
    const u = /^(\s*using\s+")/.exec(lineText);
    if (u && col >= u[1].length) return { kinds: ["any"], start, end, quoted: true };
    const d = DATA.exec(lineText) || /^(\s*data\s+"([^"]+)"\s+")(.*)$/.exec(lineText);
    if (!d || col < d[1].length) return null;
    if (FIELDS[d[2]]) return { kinds: FIELDS[d[2]], start, end, quoted: false };
  }
  if (kind === "khn" && !quoted) return null;

  // Walk back from the word to find the innermost unclosed call and which argument we're in.
  let depth = 0, argIndex = 0, i = (quoted ? start - 1 : start) - 1, braces = 0;
  for (; i >= 0; i--) {
    const ch = lineText[i];
    if (ch === ")") depth++;
    else if (ch === "}") braces++;
    else if (ch === "{") { if (braces) braces--; else argIndex = 0; }   // unclosed: we're in a {'a','b'} list
    else if (ch === "(") { if (depth === 0) break; depth--; }
    else if (ch === "," && depth === 0 && braces === 0) argIndex++;
  }
  if (i < 0) return null;
  const fnMatch = /([A-Za-z_][A-Za-z0-9_]*)\s*$/.exec(lineText.slice(0, i));
  if (!fnMatch) return null;
  const sig = sigs[fnMatch[1]];
  if (!sig) return null;
  if (sig[argIndex]) return { kinds: sig[argIndex], start, end, quoted };
  if (sig.first) {
    // Only if every earlier argument is a keyword (target selector / slot).
    const before = splitArgs(lineText, i + 1, quoted ? start - 1 : start).slice(0, argIndex);
    if (before.every(a => KEYWORDS.has(a.text))) return { kinds: sig.first, start, end, quoted };
  }
  return null;
}

module.exports = { parseText, expectedAt, fileKind, KIND_OF_TYPE, SIGNATURES };
