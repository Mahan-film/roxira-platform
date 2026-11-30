"""Offline fixture tests for scripts/dev/repo_map.py (#1563). No repo scan, no git, no network."""

import importlib.util
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts/dev/repo_map.py"


@pytest.fixture(scope="module")
def rm():
    spec = importlib.util.spec_from_file_location("repo_map", SCRIPT)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


def _write(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")


def test_parse_python_ast_and_tables(rm):
    src = '''
class _InternalHelper:
    pass

class LegalRetriever:
    __tablename__ = "legal_chunks"

    def search(self):
        return []

class DjangoDoc:
    class Meta:
        db_table = "doc_records"

def _private_fn():
    pass

async def fetch_judgment():
    return None
'''
    exports, tables = rm.parse_python(src)
    assert exports == ("LegalRetriever", "DjangoDoc", "fetch_judgment")
    assert tables == ("legal_chunks", "doc_records")


def test_parse_python_respects_all_and_handles_syntax_error(rm):
    src = '''
__all__ = ["PublicApi", "run_task"]

class PublicApi:
    pass

def helper_not_exported():
    pass

def run_task():
    pass
'''
    exports, tables = rm.parse_python(src)
    assert exports == ("PublicApi", "run_task")
    assert tables == ()
    assert rm.parse_python("def broken(:\n") == ((), ())


def test_parse_typescript_exports_and_entities(rm):
    src = """
// export class CommentedOut {}
/* export function AlsoCommented() {} */
import { Column, Entity } from 'typeorm';

@Entity({ name: 'fin_vouchers' })
export class VoucherEntity {
  @Column()
  code: string;
}

@Entity('fin_voucher_lines')
export class VoucherLineEntity {}

@Entity()
export class BareEntity {}

export async function postVoucher(id: string): Promise<void> {}
export const VOUCHER_STATUS = 'POSTED';
export interface VoucherDto { id: string; }
export type { InternalThing as PublicAlias };
"""
    exports, tables = rm.parse_typescript(src)
    assert exports == (
        "VoucherEntity",
        "VoucherLineEntity",
        "BareEntity",
        "postVoucher",
        "VOUCHER_STATUS",
        "VoucherDto",
        "PublicAlias",
    )
    assert tables == ("fin_vouchers", "fin_voucher_lines", "BareEntity")


def test_scan_repo_module_scoping_and_skip_tests(rm, tmp_path):
    _write(
        tmp_path / "output_apps/enterprise_hub/modules/accounting/entities/voucher.entity.ts",
        "@Entity({ name: 'fin_vouchers' })\nexport class VoucherEntity {}\n",
    )
    _write(
        tmp_path / "output_apps/enterprise_hub/modules/accounting/services/voucher.service.ts",
        "export class VoucherService {}\n",
    )
    _write(
        tmp_path / "output_apps/enterprise_hub/modules/accounting/voucher.spec.ts",
        "export const SPEC_HELPER = 1;\n",
    )
    _write(
        tmp_path / "output_apps/enterprise_hub/modules/invoicing/services/invoice.service.ts",
        "export class InvoiceService {}\n",
    )

    scoped = rm.scan_repo(tmp_path, module_paths=["output_apps/enterprise_hub/modules/accounting"])
    assert list(scoped) == ["output_apps/enterprise_hub/modules/accounting"]
    items = scoped["output_apps/enterprise_hub/modules/accounting"]
    assert [i.rel_path for i in items] == [
        "output_apps/enterprise_hub/modules/accounting/entities/voucher.entity.ts",
        "output_apps/enterprise_hub/modules/accounting/services/voucher.service.ts",
    ]
    assert items[0].tables == ("fin_vouchers",)

    out = rm.format_map(scoped, max_tokens=8000, scope_label="accounting")
    assert "VoucherEntity" in out
    assert "VoucherService" in out
    assert "fin_vouchers" in out
    assert "InvoiceService" not in out
    assert "SPEC_HELPER" not in out


def test_token_budget_enforced_under_8k(rm, tmp_path):
    mod = tmp_path / "output_apps/enterprise_hub/modules/bigmod"
    for idx in range(250):
        _write(
            mod / f"file_{idx:03d}.ts",
            "\n".join(f"export function handler_{idx}_{j}() {{}}" for j in range(12)) + "\n",
        )

    grouped = rm.scan_repo(tmp_path, module_paths=["output_apps/enterprise_hub/modules/bigmod"])
    out = rm.format_map(grouped, max_tokens=8000, scope_label="bigmod")
    assert rm.estimate_tokens(out) <= 8000
    assert len(out) <= 8000 * rm.CHARS_PER_TOKEN
    assert "truncated" in out


def test_cli_missing_module_exits_2(rm, tmp_path, capsys):
    rc = rm.main(["--root", str(tmp_path), "--module", "does/not/exist"])
    assert rc == 2
    assert "does not exist" in capsys.readouterr().err


def test_cli_escape_root_exits_2(rm, tmp_path, capsys):
    outside = tmp_path.parent
    rc = rm.main(["--root", str(tmp_path), "--module", str(outside)])
    assert rc == 2
    assert "escapes root" in capsys.readouterr().err
