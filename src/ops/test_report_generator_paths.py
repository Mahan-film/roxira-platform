"""report_generator output paths must stay inside the target dir (CodeQL py/path-injection)."""

import importlib.util
from pathlib import Path

import pytest

_ROOT = Path(__file__).resolve().parents[2]
_SRC = _ROOT / "output_apps/ecosystem_core/src/factory/report_generator.py"


@pytest.fixture(scope="module")
def rg():
    # Load lazily (no import-time side effects; docx is only needed by this module).
    pytest.importorskip("docx")
    spec = importlib.util.spec_from_file_location("report_generator_under_test", _SRC)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_plain_name_resolves_inside_target(rg, tmp_path):
    out = Path(rg._safe_output_path(str(tmp_path), "USER-1_Report.docx"))
    assert out.parent == tmp_path.resolve()


_BAD = ["../../etc/passwd", "a/../../b", "x\r\nSet-Cookie: a=b", "/abs/path"]


@pytest.mark.parametrize("name", _BAD)
def test_traversal_and_crlf_are_neutralised(rg, tmp_path, name):
    out = Path(rg._safe_output_path(str(tmp_path), name))
    assert out.parent == tmp_path.resolve()
    assert "\r" not in out.name and "\n" not in out.name


def test_dots_only_name_is_refused(rg, tmp_path):
    with pytest.raises(ValueError):
        rg._safe_output_path(str(tmp_path), "..")


def test_markdown_report_writes_inside_target(rg, tmp_path):
    path = rg.generate_markdown_report("../evil", "p", str(tmp_path), {}, {})
    assert Path(path).parent == tmp_path.resolve()
