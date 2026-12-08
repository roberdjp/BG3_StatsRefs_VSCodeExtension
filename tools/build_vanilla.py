"""Build data/vanilla.json (every vanilla stats entry name, its kind and where it is defined).

    python tools/build_vanilla.py --divine <path to Divine.exe> --game-data <game's Data folder>
        extract the stats from the game's .pak files, then build
    python tools/build_vanilla.py --no-extract
        rebuild from the already-extracted vanilla-stats/ folder

Extraction uses Divine (LSLib) and only pulls */Stats/Generated/Data/*.txt, so it is quick even on
Gustav.pak. The extracted files stay in vanilla-stats/ (git-ignored), which is also what the extension
opens for Go to Definition on a vanilla name. Re-run after a game patch.
"""
import argparse, json, re, subprocess, sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT_DIR = ROOT / "vanilla-stats"
OUT_JSON = ROOT / "data" / "vanilla.json"
PAKS = ["Shared", "Gustav", "GustavX", "Game"]   # plus every Patch*.pak found

ENTRY = re.compile(r'^\s*new entry\s+"([^"]+)"')
TYPE = re.compile(r'^\s*type\s+"([^"]+)"')
DATA = re.compile(r'^\s*data\s+"([^"]+)"\s+"(.*)"\s*$')
KIND = {"StatusData": "s", "PassiveData": "p", "SpellData": "x", "InterruptData": "i"}
SUBTYPE_FIELD = {"StatusData": "StatusType", "SpellData": "SpellType"}


def extract(divine, game_data):
    paks = [game_data / f"{p}.pak" for p in PAKS] + sorted(game_data.glob("Patch*.pak"))
    for pak in paks:
        if not pak.exists():
            print("  missing, skipped:", pak)
            continue
        print("  extracting", pak.name)
        subprocess.run([str(divine), "-g", "bg3", "-a", "extract-package", "-s", str(pak),
                        "-d", str(OUT_DIR / pak.stem), "-x", "*Stats/Generated/Data/*.txt"],
                       check=True, stdout=subprocess.DEVNULL)
    # Status groups are an engine enum (StatusGroupFlags), listed in ValueLists.txt.
    subprocess.run([str(divine), "-g", "bg3", "-a", "extract-package", "-s", str(game_data / "Shared.pak"),
                    "-d", str(OUT_DIR / "Shared"), "-x", "*ValueLists.txt"],
                   check=True, stdout=subprocess.DEVNULL)


def build():
    files, entries, groups = [], {}, set()
    # Load order: later packages override earlier ones, so walk them in the order the game does.
    order = {name: i for i, name in enumerate(PAKS)}
    for vl in OUT_DIR.rglob("ValueLists.txt"):
        m = re.search(r'valuelist "StatusGroupFlags"\s*\n(.*?)(?:\nvaluelist|\Z)', vl.read_text(encoding="utf-8"), re.S)
        if m:
            groups.update(g for g in re.findall(r'value "(SG_[A-Za-z_]+)"', m.group(1)) if g != "SG_None")
    paths = sorted((p for p in OUT_DIR.rglob("*.txt") if "/Data/" in p.as_posix()),
                   key=lambda p: (order.get(p.relative_to(OUT_DIR).parts[0], 99), str(p).lower()))
    for path in paths:
        rel = path.relative_to(OUT_DIR).as_posix()
        fidx = len(files)
        files.append(rel)
        cur = None
        for n, line in enumerate(path.read_text(encoding="utf-8", errors="replace").splitlines()):
            if line.lstrip().startswith("//"):
                continue
            m = ENTRY.match(line)
            if m:
                cur = [None, fidx, n, ""]
                entries[m.group(1)] = cur
                continue
            if cur is None:
                continue
            m = TYPE.match(line)
            if m:
                cur[0] = KIND.get(m.group(1), m.group(1))
                cur.append(m.group(1))   # temporary: full type name, for the subtype lookup
                continue
            m = DATA.match(line)
            if m:
                field, value = m.groups()
                if len(cur) > 4 and SUBTYPE_FIELD.get(cur[4]) == field:
                    cur[3] = value
    for e in entries.values():
        del e[4:]
    OUT_JSON.parent.mkdir(exist_ok=True)
    OUT_JSON.write_text(json.dumps({"files": files, "groups": sorted(groups), "entries": entries},
                                   separators=(",", ":")), encoding="utf-8")
    counts = {}
    for e in entries.values():
        counts[e[0]] = counts.get(e[0], 0) + 1
    print(f"{len(entries)} entries from {len(files)} files, {len(groups)} status groups -> {OUT_JSON}")
    print("  ", {k: v for k, v in sorted(counts.items(), key=lambda kv: -kv[1])})


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--no-extract", action="store_true")
    ap.add_argument("--divine", type=Path, help="Divine.exe from LSLib")
    ap.add_argument("--game-data", type=Path, help=r"the game's Data folder (...\Baldurs Gate 3\Data)")
    a = ap.parse_args()
    if not a.no_extract:
        if not a.divine or not a.game_data:
            ap.error("--divine and --game-data are needed to extract (or use --no-extract)")
        extract(a.divine, a.game_data)
    if not OUT_DIR.exists():
        sys.exit(f"No {OUT_DIR}: run without --no-extract first.")
    build()
