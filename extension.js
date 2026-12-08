const vscode = require("vscode");
const fs = require("fs");
const path = require("path");
const { parseText, expectedAt, fileKind } = require("./lib/parse");
const { NameIndex, KIND_LABEL } = require("./lib/index");

const SECTION = "bg3StatsRefs";
const config = () => vscode.workspace.getConfiguration(SECTION);
const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const WORD = /[A-Za-z_][A-Za-z0-9_]*/;
const DECLARABLE = ["status", "passive", "spell", "interrupt"];
const STATS_TYPE = { status: "StatusData", passive: "PassiveData", spell: "SpellData", interrupt: "InterruptData" };
const SPELL_TYPES = ["Target", "Projectile", "Shout", "Zone", "Rush", "Teleportation", "Throw", "Wall", "Cone",
  "ProjectileStrike", "MultiStrike"];

let index, diagnostics, extensionPath;
const timers = new Map();
let refreshTimer = null;

// ---------------------------------------------------------------------------------------------
// Indexing
// ---------------------------------------------------------------------------------------------

function extraSignatures() {
  const raw = config().get("extraSignatures", {});
  return Object.keys(raw).length ? raw : undefined;
}

function selector() {
  return config().get("include", []).map(pattern => ({ scheme: "file", pattern }));
}

function isIndexed(document) {
  return document.uri.scheme === "file" && vscode.languages.match(selector(), document) > 0
    && !isExcluded(document.uri);
}

function isExcluded(uri) {
  const ex = config().get("exclude", []);
  return ex.length > 0 && vscode.languages.match(ex.map(pattern => ({ scheme: "file", pattern })), { uri, languageId: "" }) > 0;
}

function indexText(uri, text) {
  index.setFile(uri.toString(), parseText(uri.fsPath, text, extraSignatures()), "workspace");
}

function readFileText(uri) {
  const open = vscode.workspace.textDocuments.find(d => d.uri.toString() === uri.toString());
  if (open) return open.getText();
  try { return fs.readFileSync(uri.fsPath, "utf8"); } catch (_) { return null; }
}

function walk(dir, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== ".git" && e.name !== "node_modules") walk(p, out); }
    else if (fileKind(p) === "stats" || fileKind(p) === "khn") out.push(p);
  }
  return out;
}

async function rebuildIndex() {
  const vanilla = JSON.parse(fs.readFileSync(path.join(extensionPath, "data", "vanilla.json"), "utf8"));
  index = new NameIndex(vanilla);
  index.setWhitelist(config().get("whitelist", []));

  // Other mods' unpacked folders: definitions only, never checked.
  for (const dir of config().get("extraFolders", [])) {
    for (const p of walk(dir)) {
      try { index.setFile(vscode.Uri.file(p).toString(), parseText(p, fs.readFileSync(p, "utf8"), extraSignatures()), "extra"); } catch (_) { /* unreadable */ }
    }
  }

  const exclude = config().get("exclude", []);
  const excludeGlob = exclude.length ? `{${exclude.join(",")}}` : undefined;
  for (const pattern of config().get("include", [])) {
    for (const uri of await vscode.workspace.findFiles(pattern, excludeGlob)) {
      const text = readFileText(uri);
      if (text != null) indexText(uri, text);
    }
  }
  refreshDiagnostics();
}

function onDocumentChanged(document) {
  if (!isIndexed(document)) return;
  const key = document.uri.toString();
  clearTimeout(timers.get(key));
  timers.set(key, setTimeout(() => {
    timers.delete(key);
    indexText(document.uri, document.getText());
    scheduleRefresh(0);
  }, 200));
}

function onDiskChanged(uri) {
  if (isExcluded(uri)) return;
  // An open document's text is what counts; it's reindexed as it changes.
  if (vscode.workspace.textDocuments.some(d => d.uri.toString() === uri.toString() && d.isDirty)) return;
  const text = readFileText(uri);
  if (text != null) { indexText(uri, text); scheduleRefresh(); }
}

function onDiskDeleted(uri) {
  index.removeFile(uri.toString());
  diagnostics.delete(uri);
  scheduleRefresh();
}

// ---------------------------------------------------------------------------------------------
// Diagnostics
// ---------------------------------------------------------------------------------------------

const SEVERITY = {
  error: vscode.DiagnosticSeverity.Error, warning: vscode.DiagnosticSeverity.Warning,
  information: vscode.DiagnosticSeverity.Information, hint: vscode.DiagnosticSeverity.Hint
};

function scheduleRefresh(delay = 300) {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(refreshDiagnostics, delay);
}

// Every workspace file is checked again, because a definition added or removed in one file changes
// what resolves in the others. A few thousand references take a few milliseconds.
function refreshDiagnostics() {
  if (!index) return;
  const severity = SEVERITY[config().get("severity", "warning")] ?? vscode.DiagnosticSeverity.Warning;
  const wrongKindSeverity = SEVERITY[config().get("wrongKindSeverity", "error")] ?? vscode.DiagnosticSeverity.Error;
  diagnostics.clear();
  for (const [key, file] of index.files) {
    if (file.source !== "workspace") continue;
    const list = [];
    for (const ref of file.refs) {
      const problem = index.check(ref);
      if (!problem) continue;
      const d = new vscode.Diagnostic(new vscode.Range(ref.line, ref.start, ref.line, ref.end), problem.message,
        problem.code === "wrongKind" ? wrongKindSeverity : severity);
      d.source = "BG3 stats";
      d.code = problem.code;
      list.push(d);
    }
    if (list.length) diagnostics.set(vscode.Uri.parse(key), list);
  }
}

function refAt(document, range) {
  const file = index.files.get(document.uri.toString());
  if (!file) return null;
  return file.refs.find(r => r.line === range.start.line && r.start <= range.start.character && r.end >= range.end.character) || null;
}

// ---------------------------------------------------------------------------------------------
// Quick fixes and declaring stubs
// ---------------------------------------------------------------------------------------------

const codeActions = {
  provideCodeActions(document, range, context) {
    const out = [];
    for (const diag of context.diagnostics) {
      if (diag.source !== "BG3 stats") continue;
      const ref = refAt(document, diag.range);
      if (!ref) continue;
      const problem = index.check(ref);
      if (!problem) continue;

      const replacements = [];
      if (problem.caseMatch) replacements.push(problem.caseMatch);
      for (const s of index.similar(ref.name, ref.kinds)) if (!replacements.includes(s)) replacements.push(s);
      replacements.forEach((name, i) => {
        const fix = new vscode.CodeAction(`Change to '${name}'`, vscode.CodeActionKind.QuickFix);
        fix.edit = new vscode.WorkspaceEdit();
        fix.edit.replace(document.uri, diag.range, name);
        fix.diagnostics = [diag];
        fix.isPreferred = i === 0 && !!problem.caseMatch;
        out.push(fix);
      });

      if (problem.code === "unknown") {
        const kind = ref.kinds.find(k => DECLARABLE.includes(k));
        if (kind) {
          const declare = new vscode.CodeAction(`Declare ${kind} '${ref.name}'…`, vscode.CodeActionKind.QuickFix);
          declare.command = { command: `${SECTION}.declare`, title: "Declare", arguments: [ref.name, kind, document.uri.toString()] };
          declare.diagnostics = [diag];
          out.push(declare);
        }
      }

      const allow = new vscode.CodeAction(`Add '${ref.name}' to the whitelist`, vscode.CodeActionKind.QuickFix);
      allow.command = { command: `${SECTION}.addToWhitelist`, title: "Whitelist", arguments: [ref.name] };
      allow.diagnostics = [diag];
      out.push(allow);
    }
    return out;
  }
};

async function addToWhitelist(name) {
  const list = config().get("whitelist", []);
  if (list.includes(name)) return;
  const target = vscode.workspace.workspaceFolders ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
  await config().update("whitelist", [...list, name].sort(), target);
}

function settingsTarget() {
  return vscode.workspace.workspaceFolders ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
}

async function addExtraFolder() {
  const picked = await vscode.window.showOpenDialog({
    canSelectFolders: true, canSelectFiles: false, canSelectMany: true,
    openLabel: "Add", title: "Other mods' unpacked folders"
  });
  if (!picked?.length) return;
  const list = config().get("extraFolders", []);
  const added = picked.map(u => u.fsPath).filter(p => !list.includes(p));
  if (added.length) await config().update("extraFolders", [...list, ...added], settingsTarget());
}

async function removeExtraFolder() {
  const list = config().get("extraFolders", []);
  if (!list.length) { vscode.window.showInformationMessage("BG3 stats: no other mod folders are set."); return; }
  const picked = await vscode.window.showQuickPick(list, { canPickMany: true, placeHolder: "Folders to remove" });
  if (!picked?.length) return;
  await config().update("extraFolders", list.filter(p => !picked.includes(p)), settingsTarget());
}

function spellTypeFor(name) {
  for (const part of name.split("_")) {
    const hit = SPELL_TYPES.find(t => t.toLowerCase() === part.toLowerCase());
    if (hit) return hit;
  }
  return config().get("declare.defaultSpellType", "Target");
}

function stubLines(name, kind) {
  const vars = { name, spellType: kind === "spell" ? spellTypeFor(name) : "" };
  const fill = s => s.replace(/\$\{(\w+)\}/g, (_, v) => vars[v] ?? "");
  const lines = [`new entry "${name}"`, `type "${STATS_TYPE[kind]}"`];
  for (const item of config().get(`declare.fields.${kind}`, [])) {
    const eq = item.indexOf("=");
    const field = eq < 0 ? item : item.slice(0, eq);
    const value = eq < 0 ? "" : fill(item.slice(eq + 1));
    if (field.startsWith("using")) lines.push(`using "${fill(field.slice(5).trim())}"`);
    else lines.push(`data "${field.trim()}" "${value}"`);
  }
  return lines;
}

async function pickFile(kind, fromUri) {
  const configured = config().get("declare.files", {})[kind];
  if (configured) {
    const folder = vscode.workspace.workspaceFolders?.[0];
    const uri = path.isAbsolute(configured) || !folder ? vscode.Uri.file(configured) : vscode.Uri.joinPath(folder.uri, configured);
    if (fs.existsSync(uri.fsPath)) return uri;
    vscode.window.showWarningMessage(`BG3 stats: the configured ${kind} file "${configured}" doesn't exist; pick one instead.`);
  }
  const files = [...index.files.entries()]
    .filter(([key, f]) => f.source === "workspace" && fileKind(vscode.Uri.parse(key).fsPath) === "stats")
    .map(([key]) => vscode.Uri.parse(key))
    .sort((a, b) => (b.toString() === fromUri) - (a.toString() === fromUri) || a.fsPath.localeCompare(b.fsPath));
  const items = files.map(uri => ({
    label: path.basename(uri.fsPath),
    description: vscode.workspace.asRelativePath(path.dirname(uri.fsPath)) + (uri.toString() === fromUri ? "  (this file)" : ""),
    uri
  }));
  const picked = await vscode.window.showQuickPick(items, { placeHolder: `Which file should the new ${kind} go in?` });
  return picked?.uri;
}

async function declare(name, kind, fromUri) {
  const uri = await pickFile(kind, fromUri);
  if (!uri) return;
  const document = await vscode.workspace.openTextDocument(uri);
  const eol = document.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n";
  const text = document.getText();
  // House style: two blank lines between entries.
  const trailing = (text.match(/(\r?\n)*$/)[0].match(/\n/g) || []).length;
  const lead = text.length === 0 ? "" : eol.repeat(Math.max(0, 3 - trailing));
  const stub = stubLines(name, kind);
  const end = document.lineAt(document.lineCount - 1).range.end;
  const edit = new vscode.WorkspaceEdit();
  edit.insert(uri, end, lead + stub.join(eol) + eol);
  if (!(await vscode.workspace.applyEdit(edit))) return;

  const firstLine = document.lineCount - stub.length - 1;
  const editor = await vscode.window.showTextDocument(document, { preview: false });
  const pos = new vscode.Position(Math.max(0, firstLine), 0);
  editor.selection = new vscode.Selection(pos, pos);
  editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
}

// ---------------------------------------------------------------------------------------------
// Navigation: definition, references, rename, hover
// ---------------------------------------------------------------------------------------------

function wordAt(document, position) {
  const range = document.getWordRangeAtPosition(position, WORD);
  return range ? { range, name: document.getText(range) } : null;
}

function vanillaFolder() {
  return config().get("vanillaFolder") || path.join(extensionPath, "vanilla-stats");
}

function locationOf(def) {
  if (def.source === "vanilla") {
    if (!def.vanillaFile) return null;
    const p = path.join(vanillaFolder(), def.vanillaFile);
    return fs.existsSync(p) ? new vscode.Location(vscode.Uri.file(p), new vscode.Position(def.line, 0)) : null;
  }
  if (def.key) return new vscode.Location(vscode.Uri.parse(def.key), new vscode.Range(def.line, def.start, def.line, def.end));
  return null;
}

const definitionProvider = {
  provideDefinition(document, position) {
    const w = wordAt(document, position);
    if (!w) return null;
    return index.lookup(w.name).map(locationOf).filter(Boolean);
  }
};

// Whole-word occurrences of `name` in every indexed workspace file, comments included.
function occurrences(name) {
  const re = new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`, "g");
  const out = [];
  for (const [key, file] of index.files) {
    if (file.source !== "workspace") continue;
    const uri = vscode.Uri.parse(key);
    const text = readFileText(uri);
    if (text == null || !text.includes(name)) continue;
    text.split(/\r?\n/).forEach((line, n) => {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(line))) out.push(new vscode.Location(uri, new vscode.Range(n, m.index, n, m.index + name.length)));
    });
  }
  return out;
}

const referenceProvider = {
  provideReferences(document, position) {
    const w = wordAt(document, position);
    return w && index.lookup(w.name).length ? occurrences(w.name) : null;
  }
};

const renameProvider = {
  prepareRename(document, position) {
    const w = wordAt(document, position);
    if (!w) throw new Error("Put the cursor on a stats name to rename it.");
    const defs = index.lookup(w.name);
    if (!defs.some(d => d.source === "workspace")) {
      throw new Error(defs.length
        ? `'${w.name}' isn't defined in this workspace (${defs[0].source}), so it can't be renamed here.`
        : `'${w.name}' isn't a known stats name.`);
    }
    return w.range;
  },
  provideRenameEdits(document, position, newName) {
    const w = wordAt(document, position);
    if (!IDENT.test(newName)) throw new Error(`'${newName}' isn't a valid stats name.`);
    if (newName !== w.name && index.lookup(newName).length) throw new Error(`'${newName}' already exists.`);
    const edit = new vscode.WorkspaceEdit();
    for (const loc of occurrences(w.name)) edit.replace(loc.uri, loc.range, newName);
    return edit;
  }
};

function describe(def) {
  const kind = KIND_LABEL[def.kind] || def.kind;
  const sub = def.subtype ? ` (${def.subtype})` : "";
  if (def.source === "vanilla") return `${kind}${sub} · vanilla${def.vanillaFile ? ` · ${def.vanillaFile.split("/").slice(-1)[0]}` : ""}`;
  if (def.source === "engine") return `${kind} · built into the engine`;
  const where = vscode.workspace.asRelativePath(vscode.Uri.parse(def.key));
  return `${kind}${sub} · ${def.source === "extra" ? "other mod" : "this workspace"} · ${where}:${def.line + 1}`;
}

const hoverProvider = {
  provideHover(document, position) {
    if (!config().get("hover", true)) return null;
    const w = wordAt(document, position);
    if (!w) return null;
    const defs = index.lookup(w.name);
    if (!defs.length) return null;
    const md = new vscode.MarkdownString(defs.map(d => `\`${w.name}\` — ${describe(d)}`).join("  \n"));
    return new vscode.Hover(md, w.range);
  }
};

// ---------------------------------------------------------------------------------------------
// Completion
// ---------------------------------------------------------------------------------------------

const ITEM_KIND = {
  status: vscode.CompletionItemKind.Event, passive: vscode.CompletionItemKind.Interface,
  spell: vscode.CompletionItemKind.Function, interrupt: vscode.CompletionItemKind.Method,
  group: vscode.CompletionItemKind.EnumMember
};
const SOURCE_ORDER = { workspace: "0", extra: "1", whitelist: "2", engine: "3", vanilla: "4" };

const completionProvider = {
  provideCompletionItems(document, position) {
    const line = document.lineAt(position.line).text;
    const where = expectedAt(document.uri.fsPath, line, position.character, extraSignatures());
    if (!where) return null;
    const range = new vscode.Range(position.line, where.start, position.line, where.end);
    return index.namesOfKinds(where.kinds).map(n => {
      const item = new vscode.CompletionItem(n.name, ITEM_KIND[n.kind] ?? vscode.CompletionItemKind.Value);
      item.range = range;
      item.detail = `${KIND_LABEL[n.kind] || n.kind}${n.subtype ? ` (${n.subtype})` : ""} · ${n.source}`;
      item.sortText = SOURCE_ORDER[n.source] + n.name;
      return item;
    });
  }
};

// ---------------------------------------------------------------------------------------------

async function activate(context) {
  extensionPath = context.extensionPath;
  diagnostics = vscode.languages.createDiagnosticCollection("bg3-stats-refs");
  const files = { scheme: "file", pattern: "**/*.{txt,khn,lua,lsx}" };

  const watchers = [];
  function watch() {
    watchers.splice(0).forEach(w => w.dispose());
    for (const pattern of config().get("include", [])) {
      const w = vscode.workspace.createFileSystemWatcher(pattern);
      w.onDidCreate(onDiskChanged); w.onDidChange(onDiskChanged); w.onDidDelete(onDiskDeleted);
      watchers.push(w);
    }
  }

  context.subscriptions.push(
    diagnostics,
    { dispose: () => watchers.forEach(w => w.dispose()) },
    vscode.languages.registerCodeActionsProvider(files, codeActions, { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }),
    vscode.languages.registerDefinitionProvider(files, definitionProvider),
    vscode.languages.registerReferenceProvider(files, referenceProvider),
    vscode.languages.registerRenameProvider(files, renameProvider),
    vscode.languages.registerHoverProvider(files, hoverProvider),
    vscode.languages.registerCompletionItemProvider(files, completionProvider, "(", ",", "'", '"', ";", "{"),
    vscode.commands.registerCommand(`${SECTION}.declare`, declare),
    vscode.commands.registerCommand(`${SECTION}.addToWhitelist`, addToWhitelist),
    vscode.commands.registerCommand(`${SECTION}.reindex`, rebuildIndex),
    vscode.commands.registerCommand(`${SECTION}.addExtraFolder`, addExtraFolder),
    vscode.commands.registerCommand(`${SECTION}.removeExtraFolder`, removeExtraFolder),
    vscode.workspace.onDidChangeTextDocument(e => onDocumentChanged(e.document)),
    vscode.workspace.onDidCloseTextDocument(d => { if (isIndexed(d)) onDiskChanged(d.uri); }),
    vscode.workspace.onDidChangeConfiguration(e => {
      if (!e.affectsConfiguration(SECTION)) return;
      if (["include", "exclude", "extraFolders", "extraSignatures"].some(k => e.affectsConfiguration(`${SECTION}.${k}`))) {
        watch(); rebuildIndex();
      } else {
        index.setWhitelist(config().get("whitelist", []));
        refreshDiagnostics();
      }
    })
  );
  watch();
  await rebuildIndex();
}

exports.activate = activate;
