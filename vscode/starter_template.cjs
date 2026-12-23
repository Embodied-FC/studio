// Shared by the build and project wizard. The starter-team checkout owns these sources.
const root = 'out/templates/starter-team'
const graph = 'efc_starter_team/strategy.py'
const files = [
  '.gitignore',
  'LICENSE',
  'README.md',
  'efc.yaml',
  'pyproject.toml',
  'config/five.yaml',
  'efc_starter_team/__init__.py',
  'efc_starter_team/football.py',
  'efc_starter_team/playtest.py',
  graph,
  'scripts/build_playtest.py',
  'scripts/evaluate_five.py',
  'scripts/learn_next_touch.py',
  'tests/conftest.py',
  'tests/test_ai_replay.py',
  'tests/test_five_metrics.py',
  'tests/test_football.py',
  'tests/test_learn_next_touch.py',
  'tests/test_playtest.py',
  'tests/test_team_workbench.py',
]

// vsce may drop .gitignore entries; store them under a neutral name until project creation.
const assetName = file => file === '.gitignore' ? 'gitignore.template' : file

module.exports = { root, graph, files, assetName }
