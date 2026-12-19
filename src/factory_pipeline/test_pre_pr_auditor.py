from __future__ import annotations

from src.factory_pipeline.pre_pr_auditor import audit_file_content, audit_files, check_path_lock


def test_detects_broken_markdown_urls_and_ignores_clean_links():
    ex_url = "https://" + "example.com"
    rx_url = "https://" + "roxira.ir"
    gh_url = "https://" + "github.com/Mahan-film/roxira-platform"

    bad_md = (
        f"See [{ex_url}]({ex_url}) and [empty]() "
        f"and [bad space]({ex_url}/a b)\n"
    )
    findings = audit_file_content("docs/ops/demo.md", bad_md)
    assert len(findings) == 3
    assert all(f.rule == "broken-markdown-url" for f in findings)

    good_md = f"See [Roxira]({rx_url}) and {gh_url}\n"
    assert audit_file_content("docs/ops/demo.md", good_md) == []


def test_detects_unsafe_stdout_stderr_concat_without_null_guard():
    bad_py = "def f(res):\n    return res.stdout + res.stderr\n"
    findings = audit_file_content("scripts/dev/sample.py", bad_py)
    assert [f.rule for f in findings] == ["unsafe-stdout-stderr-concat"]

    good_py = 'def f(res):\n    return (res.stdout or "") + (res.stderr or "")\n'
    assert audit_file_content("scripts/dev/sample.py", good_py) == []


def test_detects_hardcoded_secret_and_model_id_with_suppression():
    tok = "sk-" + ("a" * 24)
    bad_py = f'API = "{tok}"\nMODEL = "gpt-4o-mini"\n'
    rules = {f.rule for f in audit_file_content("src/factory_pipeline/x.py", bad_py)}
    assert rules == {"hardcoded-secret", "hardcoded-model-id"}

    suppressed_py = 'MODEL = "gpt-4o-mini"  # model-ok: test fixture\n'
    assert audit_file_content("src/factory_pipeline/x.py", suppressed_py) == []


def test_path_lock_and_nestjs_module_wiring(tmp_path):
    mod_rel = "output_apps/enterprise_hub/modules/demo/demo.module.ts"
    app_rel = "output_apps/enterprise_hub/app.module.ts"
    (tmp_path / mod_rel).parent.mkdir(parents=True)
    (tmp_path / mod_rel).write_text("export class DemoModule {}\n", encoding="utf-8")
    (tmp_path / app_rel).write_text("export class AppModule {}\n", encoding="utf-8")

    rep1 = audit_files(
        tmp_path,
        [mod_rel],
        allowed_prefixes=("output_apps/enterprise_hub/modules/demo/",),
    )
    assert rep1.ok is False
    assert [f.rule for f in rep1.findings] == ["unregistered-nestjs-module"]

    rep2 = audit_files(
        tmp_path,
        [mod_rel],
        allowed_prefixes=("output_apps/enterprise_hub/modules/demo/",),
        pr_body="## Coordinator must add\n- Register DemoModule in app.module.ts",
    )
    assert rep2.ok is True

    lock_hits = check_path_lock(["crates/roxira/src/main.rs"], denied_prefixes=("crates/",))
    assert len(lock_hits) == 1 and lock_hits[0].rule == "path-lock"
