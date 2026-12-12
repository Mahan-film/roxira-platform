import hashlib
import importlib.util
import logging
import os
import pathlib
import sqlite3
import sys
import tempfile
import types
import unittest
from unittest.mock import MagicMock, patch


def _load_unifiedauth(db_path: pathlib.Path):
    mod_path = pathlib.Path(__file__).resolve().parent / "unifiedauth_module.py"
    spec = importlib.util.spec_from_file_location("unifiedauth_under_test", mod_path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    stubs = {}
    try:
        import fastapi  # noqa: F401
    except ModuleNotFoundError:
        fake_fastapi = types.ModuleType("fastapi")
        fake_fastapi.APIRouter = lambda **kw: MagicMock()
        fake_fastapi.HTTPException = Exception
        fake_fastapi.Request = object
        fake_responses = types.ModuleType("fastapi.responses")
        fake_responses.JSONResponse = MagicMock()
        fake_responses.RedirectResponse = MagicMock()
        stubs["fastapi"] = fake_fastapi
        stubs["fastapi.responses"] = fake_responses
    try:
        import pydantic  # noqa: F401
    except ModuleNotFoundError:
        fake_pydantic = types.ModuleType("pydantic")
        fake_pydantic.BaseModel = object
        stubs["pydantic"] = fake_pydantic
    with patch.dict(
        os.environ,
        {
            "UNIFIEDAUTH_DB_PATH": str(db_path),
            "JWT_SECRET": "test-only-jwt-secret-value",
            "KAVENEGAR_API_KEY": "test-kavenegar-placeholder",
        },
    ), patch.dict(sys.modules, stubs):
        spec.loader.exec_module(mod)
    return mod


class TestPasswordRehash(unittest.TestCase):
    def test_unifiedauth_signup_uses_pbkdf2_and_login_rehashes_legacy(self):
        with tempfile.TemporaryDirectory() as tmp:
            db_path = pathlib.Path(tmp) / "auth.db"
            mod = _load_unifiedauth(db_path)
            mod.DB_PATH = db_path
            mod._init_db()

            with sqlite3.connect(mod.DB_PATH) as conn:
                cols = {r[1]: r[2] for r in conn.execute("PRAGMA table_info(users)").fetchall()}
            self.assertEqual(cols.get("password_hash", "").upper(), "TEXT")

            new_hash = mod.hash_password("StrongPass!123")
            self.assertTrue(new_hash.startswith("pbkdf2_sha256$"))
            self.assertNotEqual(len(new_hash), 64)

            legacy_plain = hashlib.sha256(b"LegacyPlain!1").hexdigest()
            salt = "deadbeef1234"
            legacy_salted = (
                f"{hashlib.sha256(('LegacySalted!2' + salt).encode()).hexdigest()}${salt}"
            )

            with sqlite3.connect(mod.DB_PATH) as conn:
                conn.execute(
                    "INSERT INTO users (username, email, phone, password_hash, role) VALUES (?, ?, ?, ?, ?)",
                    ("legacy1", "l1@example.com", "09120000001", legacy_plain, "LEGAL_USER"),
                )
                conn.execute(
                    "INSERT INTO users (username, email, phone, password_hash, role) VALUES (?, ?, ?, ?, ?)",
                    ("legacy2", "l2@example.com", "09120000002", legacy_salted, "LEGAL_USER"),
                )
                conn.commit()

            with self.assertLogs(mod.logger, level=logging.INFO) as logs:
                res1 = mod._do_login("legacy1", "LegacyPlain!1")
            self.assertEqual(res1["status"], "AUTHENTICATED")
            self.assertTrue(any("remaining legacy rows=1" in m for m in logs.output))

            with sqlite3.connect(mod.DB_PATH) as conn:
                row1 = conn.execute(
                    "SELECT password_hash FROM users WHERE username = 'legacy1'"
                ).fetchone()
                row2 = conn.execute(
                    "SELECT password_hash FROM users WHERE username = 'legacy2'"
                ).fetchone()
            self.assertTrue(row1[0].startswith("pbkdf2_sha256$"))
            self.assertEqual(row2[0], legacy_salted)

            res2 = mod._do_login("legacy2", "LegacySalted!2")
            self.assertEqual(res2["status"], "AUTHENTICATED")
            with sqlite3.connect(mod.DB_PATH) as conn:
                row2_after = conn.execute(
                    "SELECT password_hash FROM users WHERE username = 'legacy2'"
                ).fetchone()
            self.assertTrue(row2_after[0].startswith("pbkdf2_sha256$"))

    def test_security_auth_engine_pbkdf2_and_rehash(self):
        fake_cfg = types.ModuleType("src.roxira_config")
        fake_cfg.postgres_dsn = lambda **kw: "postgresql://test"
        fake_src = types.ModuleType("src")
        fake_psycopg = MagicMock()

        mod_path = (
            pathlib.Path(__file__).resolve().parents[2]
            / "ecosystem_core"
            / "src"
            / "auth"
            / "auth_engine.py"
        )
        spec = importlib.util.spec_from_file_location("auth_engine_under_test", mod_path)
        assert spec and spec.loader
        mod = importlib.util.module_from_spec(spec)

        with patch.dict(
            os.environ, {"JWT_SECRET": "test-only-jwt-secret-value"}
        ), patch.dict(
            sys.modules,
            {"src": fake_src, "src.roxira_config": fake_cfg, "psycopg": fake_psycopg},
        ):
            spec.loader.exec_module(mod)

            engine = mod.SecurityAuthEngine
            hashed = engine._hash_password("Secret#999")
            self.assertTrue(hashed.startswith("pbkdf2_sha256$"))
            self.assertLessEqual(len(hashed), 128)
            self.assertTrue(engine._verify_password("Secret#999", hashed))
            self.assertFalse(engine._verify_password("wrong", hashed))

            legacy_hash = hashlib.sha256(b"OldPass#1").hexdigest()
            cur = MagicMock()
            cur.fetchone.return_value = (42, "Test User", "ADMIN", "t1", True, legacy_hash)
            conn = MagicMock()
            conn.__enter__.return_value = conn
            conn.cursor.return_value.__enter__.return_value = cur
            mod.psycopg.connect.return_value = conn

            tok = engine.authenticate_and_generate_token("alice", "OldPass#1")
            self.assertEqual(tok["token_type"], "bearer")
            update_calls = [
                c for c in cur.execute.call_args_list if "UPDATE system_users" in c.args[0]
            ]
            self.assertEqual(len(update_calls), 1)
            self.assertIn("AND password_hash = %s", update_calls[0].args[0])
            self.assertTrue(update_calls[0].args[1][0].startswith("pbkdf2_sha256$"))
            self.assertEqual(update_calls[0].args[1][2], legacy_hash)

            cur.reset_mock()
            mod.init_auth_schema()
            ddl_sql = "\n".join(c.args[0] for c in cur.execute.call_args_list)
            self.assertIn("password_hash TEXT NOT NULL", ddl_sql)
            self.assertIn("ALTER COLUMN password_hash TYPE TEXT", ddl_sql)


if __name__ == "__main__":
    unittest.main()
