**\*Written entirely by AI, so use at your own risk or boycott on principle**

*Depends on the "BG3 Text Support" extension by dev_chromosome16*

Checks the status, passive, spell and interrupt names you use in BG3 stats files (and KHN, Script Extender Lua and progression/list LSX files) against your own mod, vanilla and any other mods you point it at.

- Warning squiggle on an unknown name; error squiggle on a name of the wrong kind (a passive inside `HasStatus`).
- Quick fixes: change to a similar name (typos, wrong capitalisation), declare the missing entry as a stub in a file you pick, or add the name to the whitelist.
- Autocomplete inside `ApplyStatus(`, `HasStatus('`, `HasPassive('`, `data "Passives" "`, `using "` and the like, filtered to the right kind.
- F12 Go to Definition (vanilla too), Shift+F12 Find All References, F2 Rename across the workspace (only names your workspace defines).
- Hover shows a name's kind and where it's defined.

Which arguments count as names is a table in `lib/parse.js` (`SIGNATURES`, `OSI_SIGNATURES`, `FIELDS`), built by checking which arguments vanilla fills with status/passive/spell names. Add your own KHN helpers with the `bg3StatsRefs.extraSignatures` setting. Names built at runtime (Lua string concatenation, `Ext.Stats.Create` with a variable) can't be seen; whitelist them.

Vanilla data: `data/vanilla.json`, built by `python tools/build_vanilla.py` from the game's .pak files (needs Divine from LSLib: `python tools/build_vanilla.py --divine <Divine.exe> --game-data <game's Data folder>`). It also leaves the extracted stats in `vanilla-stats/` for Go to Definition. Re-run it after a game patch.

Install with Ctrl+Shift+P "Developer: Install Extension from Location..." and pick this folder.
