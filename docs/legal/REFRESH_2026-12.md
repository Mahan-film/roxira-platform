# Legal corpus refresh 2026-12 (SKELETON, fetch blocked)

Status: the live refresh did NOT run. Both ekhtebar hosts answered a plain GET of `/robots.txt` with a
302 to `/.wgchallenge/challenge.cgi?...` (a bot challenge), on 2026-12-01:

- `https://www.ekhtebar.ir/robots.txt` -> 302 challenge (2 of 2 GETs; a HEAD returned 200, not used)
- `https://www.ekhtebar.com/robots.txt` -> 302 challenge (1 of 1 GETs)

Rules applied: generic UA `RoxiraBot/1.0 (+https://ghazihoushmand.ir)`, robots.txt read first, stop on
any challenge, never solve or bypass it. Nothing was fetched, so there are NO new data files and the
"diff vs ekhtebar" below is local-only. Unblocking needs the site owner or a human browser session;
see "To unblock and run".

## What we have (local, from the repo)

| Item | Value |
|---|---|
| `config/ekhtebar_laws.json` targets | 12 laws |
| Staged files in `data/legal/staged/` | 88 files, about 49 MB |
| Staged rows by family | iran_relay 1123, coverage_nezamat 1409, admin_court_board_rulings 1119, unity_rulings 612 (+1 delta), corpus_fill 799, circulars 483, cbi_circulars 371, rc_laws 332, law_watch 316, qavanin_laws 252, qavanin_ip1403 150, ekhtebar_api_tag_cbi 152, deregulation_board 89, qavanin 81, ekhtebar_api_tag_sabti 15 |
| Prod `iran_laws_v6` | 6304 points |
| Other prod collections | `iran_regulations_v3b`, `iran_rulings_v1`, `judiciary_circulars` (250) |

## Known gaps (from `docs/legal_sources/CORPUS_INVENTORY.md`)

| Collection | Points | Gap |
|---|---|---|
| `judicial_precedents` | 6 | pilot only; unity-of-practice (وحدت رویه) rulings live in `iran_rulings_v1`, not here |
| `legal_advisory_opinions` | 0 | empty; the inventory says about 28 MB of advisory-opinion raw files already exist in raw staging (ingest those before fetching) |
| `judiciary_circulars` | 250 | thin versus `circulars_2026-10-13.jsonl` (483 rows staged) |
| Central bank circulars | in `iran_regulations_v3b` | 371 + 152 staged rows exist (`cbi_circulars_*`, `ekhtebar_api_tag_cbi_*`); freshness unknown |

Priority amended-law list for the next fetch (modified date newer than our fetch): civil code, civil
procedure, criminal procedure, Islamic penal code, labour law, commercial code, cheque law, family
protection, landlord-tenant. Not yet diffed: needs `modified` dates from the API.

## To unblock and run (hub or owner, from a network the site accepts)

```bash
python3 -I scripts/legal/ekhtebar_api.py tag "بخشنامه-بانک-مرکزی"        # central bank circulars
python3 -I scripts/legal/ekhtebar_api.py search "آرای وحدت رویه" --limit 300
python3 -I scripts/legal/ekhtebar_api.py search "نظریه مشورتی" --limit 300
python3 scripts/legal_coverage_report.py --data-dir data/legal --json-out "$TMPDIR/coverage_manifest.json"
python3 -c "import json,os;print('\n'.join(l['name'] for l in json.load(open(os.environ['TMPDIR']+'/coverage_manifest.json'))['laws']))" > "$TMPDIR/corpus_laws.txt"
python3 -I scripts/legal/ekhtebar_api.py gaps --corpus-laws "$TMPDIR/corpus_laws.txt"   # new/missing laws
```

`ekhtebar_api.py` writes NEW files `data/legal/staged/ekhtebar_api_<kind>_<date>.jsonl` (>= 2 s delay,
stops on a challenge). Move the outputs to `data/legal/staged/refresh_2026-12/`. Do not commit them if
the total exceeds 20 MB. Rows stay `source_tier: unofficial`, `needs_review: true`.

## Embed and upsert into NEW versioned collections (hub, on the server)

Never target `iran_laws_v6` or an existing collection. Run the dry run first and read the report
(`docs/legal/BUILD_V7.md` section 2 for the checks).

```bash
cd /opt/roxira_platform
QDRANT=${QDRANT_URL:-http://127.0.0.1:6333}; OUT=/root/deploy-state/refresh_2026-12; mkdir -p "$OUT"
FILES=$(ls data/legal/staged/refresh_2026-12/*.jsonl | grep -v '\.repealed\.jsonl$')

# 1. laws -> iran_laws_v9 (= iran_laws_v6 + refreshed rows; v6 text wins conflicts unless --replace-law NAME)
python3 scripts/legal/build_v7.py --out "$OUT" --qdrant "$QDRANT" --src-collection iran_laws_v6 --files $FILES
EMBED_BACKEND=cf python3 scripts/legal/build_v7.py --apply --collection iran_laws_v9 \
  --out "$OUT" --qdrant "$QDRANT" --src-collection iran_laws_v6 --files $FILES      # needs CF_ACCOUNT_ID / CF_AI_TOKEN

# 2. regulations / central bank circulars -> new iran_regulations_v4
python3 scripts/legal/build_v7.py --apply --target regulations --collection iran_regulations_v4 \
  --out "$OUT/reg" --qdrant "$QDRANT" --src-collection iran_regulations_v3b --files $FILES

# 3. precedents -> judicial_precedents_v2 (point-per-ruling, full text in payload; refuses existing collections)
python3 scripts/legal/ingest_rulings.py validate data/legal/staged/refresh_2026-12/unity_rulings_*.jsonl
python3 scripts/legal/ingest_rulings.py apply data/legal/staged/refresh_2026-12/unity_rulings_*.jsonl \
  --collection judicial_precedents_v2 --qdrant "$QDRANT" --dry-run     # drop --dry-run to write
```

Open points for the hub before running:

- `legal_advisory_opinions_v1`: `ingest_rulings.py` only knows the two ruling pseudo-law names (`LAW_SC`,
  `LAW_ADMIN`). Advisory opinions need a third pseudo-law name added in a reviewed change before
  `apply --collection legal_advisory_opinions_v1`. Not done here (no data to test with).
- Confirm `build_v7.py --target regulations` accepts `--src-collection iran_regulations_v3b`; its
  default regulations base was written for v3. These commands were not executed.
- Ingest gates still need new law names in `config/legal_allowlist.json` after lawyer review.
- Hybrid (dense + BM25) variant: `scripts/legal/build_v8_hybrid.py --src iran_laws_v9 --dst iran_laws_v9h --apply`
  (copies vectors, no re-embedding).
- Switching serving to any new collection is a separate owner-approved step.
