#![forbid(unsafe_code)]

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;
use std::process::Command;

/// Read-only PostgreSQL catalog query for `rls-audit --live-psql`.
/// Uses `unnest(i.indkey) WITH ORDINALITY` (`ord = 1`) so leading-column detection is
/// immune to `int2vector` 0-based vs 1-based subscript differences, while `a.attnum > 0`
/// excludes expression keys and `i.indisvalid AND i.indisready` filters out invalid indexes.
pub const LIVE_RLS_AUDIT_SQL: &str = "SELECT 'ROLE\t' || rolname || '\t' || rolsuper || '\t' || rolbypassrls FROM pg_roles WHERE rolname = 'roxira_app' UNION ALL SELECT 'TABLE\t' || n.nspname || '\t' || c.relname || '\t' || c.relrowsecurity || '\t' || c.relforcerowsecurity || '\t' || EXISTS (SELECT 1 FROM pg_index i JOIN pg_class idx ON idx.oid = i.indexrelid JOIN pg_am am ON am.oid = idx.relam JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = (SELECT u.k FROM unnest(i.indkey) WITH ORDINALITY AS u(k, ord) WHERE u.ord = 1) WHERE i.indrelid = c.oid AND i.indisvalid AND i.indisready AND am.amname = 'btree' AND a.attnum > 0 AND NOT a.attisdropped AND a.attname = 'tenant_id') || '\t' || has_table_privilege('roxira_app', c.oid, 'MAINTAIN') FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('r','p') AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast') AND n.nspname NOT LIKE 'pg_temp_%' AND n.nspname NOT LIKE 'pg_toast_temp_%' AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped);";

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct RlsTableEntry {
    pub schema: String,
    pub table: String,
    pub rls_enabled: bool,
    pub force_rls: bool,
    pub has_leading_tenant_id_btree_index: bool,
    #[serde(default)]
    pub roxira_app_has_maintain: bool,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct RoleAuditInfo {
    pub role_name: String,
    pub rolsuper: bool,
    pub rolbypassrls: bool,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct RlsCatalogSnapshot {
    pub role: RoleAuditInfo,
    pub tables: Vec<RlsTableEntry>,
}

#[derive(Debug, Clone, Serialize)]
pub struct RlsAuditReport {
    pub total_tenant_tables: usize,
    pub rls_and_force_rls_compliant: usize,
    pub non_rls_tables: Vec<String>,
    pub missing_leading_tenant_id_index_tables: Vec<String>,
    /// Informational: `MAINTAIN` permits VACUUM/ANALYZE and does not bypass RLS or grant row access.
    pub maintain_privileged_tables: Vec<String>,
    pub role_name: String,
    pub rolsuper: bool,
    pub rolbypassrls: bool,
    pub rls_ok: bool,
    pub indexes_ok: bool,
    pub strict_indexes: bool,
    pub ok: bool,
}

pub fn audit_rls_snapshot(snapshot: &RlsCatalogSnapshot, strict_indexes: bool) -> RlsAuditReport {
    let mut non_rls_tables = Vec::new();
    let mut missing_index_tables = Vec::new();
    let mut maintain_tables = Vec::new();
    let mut compliant_rls = 0usize;
    for t in &snapshot.tables {
        let label = format!("{}.{}", t.schema, t.table);
        if t.rls_enabled && t.force_rls {
            compliant_rls += 1;
        } else {
            non_rls_tables.push(label.clone());
        }
        if !t.has_leading_tenant_id_btree_index {
            missing_index_tables.push(label.clone());
        }
        if t.roxira_app_has_maintain {
            maintain_tables.push(label);
        }
    }
    let rls_ok =
        !snapshot.role.rolsuper && !snapshot.role.rolbypassrls && non_rls_tables.is_empty();
    let indexes_ok = missing_index_tables.is_empty();
    let ok = rls_ok && (!strict_indexes || indexes_ok);
    RlsAuditReport {
        total_tenant_tables: snapshot.tables.len(),
        rls_and_force_rls_compliant: compliant_rls,
        non_rls_tables,
        missing_leading_tenant_id_index_tables: missing_index_tables,
        maintain_privileged_tables: maintain_tables,
        role_name: snapshot.role.role_name.clone(),
        rolsuper: snapshot.role.rolsuper,
        rolbypassrls: snapshot.role.rolbypassrls,
        rls_ok,
        indexes_ok,
        strict_indexes,
        ok,
    }
}

pub fn parse_tsv_snapshot(tsv: &str) -> Result<RlsCatalogSnapshot, String> {
    let mut role: Option<RoleAuditInfo> = None;
    let mut tables = Vec::new();
    for (lineno, raw) in tsv.lines().enumerate() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let cols: Vec<&str> = line.split('\t').collect();
        match cols.first().copied() {
            Some("ROLE") if cols.len() >= 4 => {
                let rname = cols[1].trim().to_string();
                if rname.is_empty() {
                    return Err(format!(
                        "missing role name in ROLE row at line {}",
                        lineno + 1
                    ));
                }
                role = Some(RoleAuditInfo {
                    role_name: rname,
                    rolsuper: cols[2].trim().eq_ignore_ascii_case("true") || cols[2].trim() == "t",
                    rolbypassrls: cols[3].trim().eq_ignore_ascii_case("true")
                        || cols[3].trim() == "t",
                });
            }
            Some("TABLE") if cols.len() >= 6 => {
                let maintain = cols
                    .get(6)
                    .map(|v| v.trim().eq_ignore_ascii_case("true") || v.trim() == "t")
                    .unwrap_or(false);
                tables.push(RlsTableEntry {
                    schema: cols[1].trim().to_string(),
                    table: cols[2].trim().to_string(),
                    rls_enabled: cols[3].trim().eq_ignore_ascii_case("true")
                        || cols[3].trim() == "t",
                    force_rls: cols[4].trim().eq_ignore_ascii_case("true") || cols[4].trim() == "t",
                    has_leading_tenant_id_btree_index: cols[5].trim().eq_ignore_ascii_case("true")
                        || cols[5].trim() == "t",
                    roxira_app_has_maintain: maintain,
                });
            }
            _ => return Err(format!("invalid TSV snapshot row at line {}", lineno + 1)),
        }
    }
    let resolved_role = role
        .ok_or_else(|| "fail-closed: missing ROLE record for roxira_app in snapshot".to_string())?;
    if resolved_role.role_name != "roxira_app" {
        return Err(format!(
            "fail-closed: expected roxira_app role record, got {}",
            resolved_role.role_name
        ));
    }
    Ok(RlsCatalogSnapshot {
        role: resolved_role,
        tables,
    })
}

pub fn load_rls_snapshot(
    input_path: Option<&Path>,
    live_psql: bool,
) -> Result<RlsCatalogSnapshot, String> {
    if let Some(p) = input_path {
        let content = fs::read_to_string(p).map_err(|e| format!("failed reading snapshot: {e}"))?;
        if content.trim_start().starts_with('{') {
            let snap: RlsCatalogSnapshot = serde_json::from_str(&content)
                .map_err(|e| format!("invalid JSON RLS snapshot: {e}"))?;
            if snap.role.role_name != "roxira_app" {
                return Err(format!(
                    "fail-closed: expected roxira_app role record, got {}",
                    snap.role.role_name
                ));
            }
            Ok(snap)
        } else {
            parse_tsv_snapshot(&content)
        }
    } else if live_psql {
        let out = Command::new("psql")
            .args([
                "-X",
                "-q",
                "-t",
                "-A",
                "-v",
                "ON_ERROR_STOP=1",
                "-c",
                LIVE_RLS_AUDIT_SQL,
            ])
            .output()
            .map_err(|e| format!("failed executing read-only psql audit: {e}"))?;
        if !out.status.success() {
            return Err("psql read-only audit returned non-zero status".to_string());
        }
        parse_tsv_snapshot(&String::from_utf8_lossy(&out.stdout))
    } else {
        Err("either --input <path> or --live-psql is required for rls-audit".to_string())
    }
}
