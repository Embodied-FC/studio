# Starter Team Playtest desktop check

Run from Studio after `npm ci`, with the Arena workbench and T2 software motion installed in its Python environment. The default layout is `studio` and `arena` under the same directory. Install VS Code in `/Applications`, then run:

```sh
node test/playtest-e2e/run.mjs
```

The check builds Studio in a temporary directory, opens a separate VS Code profile, uses the project wizard to create Starter Team, and edits and saves the shot distance in the blueprint. It presses F5, checks live node highlighting and tick advancement, matches a runtime trace to the saved Python source hash, and checks pose updates and WebGL rendering in the embedded view. It opens the blue #2 decision frame that used the edited parameter and verifies the shooting range node is highlighted, then checks that player selections synchronize both ways. Finally it restarts, stops, and starts an untraced Play session using the VS Code shortcuts. `--probe` checks only the project wizard and opening the initial blueprint.

Set `PLAYTEST_ARENA`, `PLAYTEST_PYTHON`, or `PLAYTEST_CODE` to override the default locations. Use `PLAYTEST_RESULTS` to choose where to write screenshots and `result.json`. Set `PLAYTEST_KEEP_PROFILE=1` to retain the temporary profile and runtime logs when diagnosing a failure. For the separate browser path, set `PLAYTEST_VIEW=external` and install Chrome. This path verifies that VS Code opens the default browser automatically before using a test Chrome window to check the rendered match.
