# 🔎 Nigeria Exam Vault Capture Audit (JAMB · WAEC · NECO · POST-UTME · BECE)

* **Audited At:** `2026-12-30T09:46:47.128Z`
* **Scope:** Canonical questions whose appearances are exclusively Nigerian exam bodies. Foreign/international datasets and mixed Nigerian+foreign clones are excluded and untouched.
* **Policy:** Zero-AI deterministic repair + quarantine of unrecoverable items; no fabricated diagrams, passages, or options.

## Nigeria-Scoped Totals
| Metric | Count |
| :--- | ---: |
| **Nigeria-Only Canonical Questions (before gap closure)** | **313,942** |
| **Capture Verified (active vault after closure)** | **311,762** |
| **Remaining OCR Corrupted** | 0 |
| **Remaining Incomplete Options** | 0 |
| **Remaining Missing Diagram** | 0 |
| **Remaining Missing Passage** | 0 |

## Gap-Closure Actions
| Action | Count |
| :--- | ---: |
| Original Nigeria-scoped gaps found | **2,248** |
| OCR artifacts repaired (LaTeX macros, naira mojibake, bracket typos) | 26 |
| Passages recovered from asogwa `question_ref` | 12 |
| Options recovered from asogwa SQLite | 29 |
| Diagrams recovered from asogwa `photo`/`editor_images` | 0 |
| Diagrams recovered from SchoolNGR detail pages | 1 |
| Unrecoverable questions quarantined (`vault/ledger/capture-quarantine.jsonl`) | 2,180 |
| — OCR corrupted | 85 |
| — Incomplete options | 407 |
| — Missing diagram | 1,422 |
| — Missing passage | 266 |

> Quarantine is append-only: each entry in `vault/ledger/capture-quarantine.jsonl` holds the full original canonical question plus its appearance records so nothing is lost, and no diagrams/passages/options were fabricated.
