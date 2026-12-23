import json

import pytest

from efc_lab.contract import contract, validate_walk_manifest
from efc_lab.walk import WalkEnv


def test_reject_incompatible_actuator_order_at_same_dimension(tmp_path):
    env = WalkEnv()
    try:
        from robots.t2.profile import T2_PROFILE

        manifest = contract(env, 't2/walk')
        base_pin = T2_PROFILE.manifest(env.arena.arena_root).artifacts["walk"]
        assert manifest['action']['base_sha256'] == base_pin.sha256
        path = tmp_path / 'manifest.json'
        path.write_text(json.dumps(manifest))
        validate_walk_manifest(tmp_path, env.arena)
        manifest['robot']['joints'].reverse()
        path.write_text(json.dumps(manifest))
        with pytest.raises(ValueError, match='robot'):
            validate_walk_manifest(tmp_path, env.arena)
    finally:
        env.close()
