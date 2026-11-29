"""Offline tests for scripts/legal/relay_supersede.py (pure decision logic, no gh, no git).

Run ONLY this file:
  python3 -m pytest scripts/legal/tests/test_relay_supersede.py -q
"""
import importlib.util
import io
import json
from pathlib import Path

import pytest

HELPER = Path(__file__).resolve().parents[1] / "relay_supersede.py"
S = "data/legal/staged/"


@pytest.fixture
def rs():
    spec = importlib.util.spec_from_file_location("relay_supersede", HELPER)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def pr(number, head, *paths):
    return {"number": number, "headRefName": head, "files": [{"path": p} for p in paths]}


def test_closes_only_contained_staged_relay_prs(rs):
    a, b, c = S + "a.jsonl", S + "b.jsonl", S + "c.jsonl"
    prs = [
        pr(10, "relay/1", a),
        pr(11, "relay/2", a, b),
        pr(12, "relay/3", a, "scripts/x.py"),  # touches code: keep
        pr(13, "relay/4", a, "data/legal/other/z.jsonl"),  # outside staged/: keep
        pr(14, "feature/x", a),  # not a relay branch: keep
        pr(15, "relay/5", a, S + "zzz.jsonl"),  # has a file the new PR lacks: keep
        pr(16, "relay/6"),  # no files: keep
    ]
    assert rs.prs_to_close(prs, 20, [a, b, c]) == [10, 11]


def test_never_closes_new_or_newer_pr(rs):
    a = S + "a.jsonl"
    prs = [pr(20, "relay/n", a), pr(21, "relay/newer", a)]
    assert rs.prs_to_close(prs, 20, [a]) == []


def test_pr_at_gh_file_cap_is_not_closed(rs):
    paths = [f"{S}f{i}.jsonl" for i in range(100)]
    assert rs.prs_to_close([pr(1, "relay/x", *paths)], 2, paths) == []


def test_newest_pr_and_empty_input(rs):
    assert rs.newest_pr([]) is None
    assert rs.newest_pr(None) is None
    assert rs.newest_pr([pr(1, "main"), pr(5, "relay/a"), pr(7, "relay/b")])["number"] == 7


def test_is_duplicate_same_paths_and_blobs(rs):
    old = {S + "a.jsonl": "b1", S + "b.jsonl": "b2"}
    assert rs.is_duplicate({S + "a.jsonl": "b1"}, old)
    assert rs.is_duplicate(dict(old), old)


def test_is_duplicate_false_on_new_path_or_changed_blob_or_empty(rs):
    old = {S + "a.jsonl": "b1"}
    assert not rs.is_duplicate({S + "a.jsonl": "other"}, old)
    assert not rs.is_duplicate({S + "a.jsonl": "b1", S + "c.jsonl": "b3"}, old)
    assert not rs.is_duplicate({}, old)


def test_local_stamp_is_ignored_when_comparing(rs):
    old = {S + "iran_relay_x_local-20261129-0900.jsonl": "b1"}
    assert rs.is_duplicate({S + "iran_relay_x_local-20261130-0900.jsonl": "b1"}, old)
    assert not rs.is_duplicate({S + "iran_relay_x_local-20261130-0900.jsonl": "b2"}, old)


def test_cli_close_and_newest(rs, tmp_path, monkeypatch, capsys):
    a = S + "a.jsonl"
    prs = json.dumps([pr(1, "relay/a", a), pr(2, "relay/b", a)])
    pf = tmp_path / "paths.txt"
    pf.write_text(a + "\n", encoding="utf-8")
    monkeypatch.setattr("sys.stdin", io.StringIO(prs))
    assert rs.main(["close", "--new-number", "3", "--new-paths", str(pf)]) == 0
    assert capsys.readouterr().out.split() == ["1", "2"]
    monkeypatch.setattr("sys.stdin", io.StringIO(""))  # empty gh output = no PRs
    assert rs.main(["newest"]) == 0
    assert capsys.readouterr().out == ""
    monkeypatch.setattr("sys.stdin", io.StringIO(prs))
    rs.main(["newest"])
    assert capsys.readouterr().out.splitlines() == ["2\trelay/b", a]


def test_cli_skip_exit_codes(rs, tmp_path):
    new, old = tmp_path / "n.tsv", tmp_path / "o.tsv"
    old.write_text(f"{S}a.jsonl\tb1\n", encoding="utf-8")
    new.write_text(f"{S}a.jsonl\tb1\n", encoding="utf-8")
    assert rs.main(["skip", "--new", str(new), "--old", str(old)]) == 0
    new.write_text(f"{S}a.jsonl\tb2\n", encoding="utf-8")
    assert rs.main(["skip", "--new", str(new), "--old", str(old)]) == 1
