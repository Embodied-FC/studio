import sys

import mujoco
import numpy as np
import pytest

import efc_lab.pool as pool_module
from efc_lab.pool import Pool


@pytest.fixture
def model():
    return mujoco.MjModel.from_xml_string(
        """
        <mujoco>
          <option timestep="0.004"/>
          <worldbody>
            <geom type="plane" size="5 5 0.1"/>
            <body pos="0 0 0.2">
              <joint name="slide" type="slide" axis="1 0 0"/>
              <joint type="slide" axis="0 0 1"/>
              <geom type="sphere" size="0.08" mass="1"/>
            </body>
          </worldbody>
          <actuator><motor joint="slide"/></actuator>
        </mujoco>
        """
    )


def test_native_steps_match_direct_mujoco(model):
    if sys.platform not in ("darwin", "linux"):
        pytest.skip("native compiler backend is supported on macOS and Linux")
    with Pool(model, 11, 4) as pool:
        assert pool.backend == "cpp", pool.fallback_reason
        controls = np.linspace(-2.0, 2.0, 11)
        native_data = pool.data
        reference = [mujoco.MjData(model) for _ in controls]
        assert len({data._address for data in native_data}) == len(controls)
        for idx, (native, serial) in enumerate(zip(native_data, reference)):
            native.qpos[:] = serial.qpos[:] = (0.03 * idx, 0.002 * idx)
            native.qvel[:] = serial.qvel[:] = (0.01 * idx, 0)
        for iteration, substeps in enumerate((0, 4, 25, 1, 8, 20, 9, 10)):
            expected_controls = (-1) ** iteration * controls
            for native, serial, action in zip(native_data, reference, expected_controls):
                native.ctrl[0] = serial.ctrl[0] = action
            pool.step(substeps)
            for native, serial, action in zip(native_data, reference, expected_controls):
                mujoco.mj_step(model, serial, nstep=substeps)
                assert native.time == serial.time
                assert native.ctrl[0] == action
                for field in ("qpos", "qvel", "qacc", "sensordata", "qfrc_constraint"):
                    np.testing.assert_array_equal(getattr(native, field), getattr(serial, field))
        assert any(data.ncon > 0 for data in native_data)


def test_serial_failure_fallback_and_lifetime(model, monkeypatch):
    def unavailable():
        raise OSError("compiler unavailable")

    monkeypatch.setattr(pool_module, "_load_native", unavailable)
    with Pool(model, 3, 2) as pool:
        assert pool.backend == "python"
        assert pool.fallback_reason == "compiler unavailable"
        references = pool.data
        pool.data.clear()
        pool.step(2)
        assert [data.time for data in references] == [2 * model.opt.timestep] * 3
        with pytest.raises(ValueError):
            pool.step(-1)
    pool.close()
    with pytest.raises(RuntimeError, match="closed"):
        pool.step(1)


def test_runtime_callback_preserves_sequential_order(model):
    with Pool(model, 3, 3) as pool:
        seen = []
        original = mujoco.get_mjcb_control()
        try:
            mujoco.set_mjcb_control(lambda m, data: seen.append(data._address))
            assert pool.backend == "python"
            pool.step(2)
        finally:
            mujoco.set_mjcb_control(original)
        assert seen == [data._address for data in pool.data for _ in range(2)]
