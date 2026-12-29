#!/usr/bin/env python3
"""
Wave 2 cleaning, year+position-aware deduplication, eduprep-db comparison,
and isolated export into cleaned-export-v2/ + persistent harvester ledger.

Scope: JAMB, WAEC, NECO, POST_UTME ONLY.
BECE and global corpora (GMAT_GRE, MMLU, RACE, ARC, SCIQ, SAT, USMLE, etc.)
are left completely untouched in vault/ so the harvester keeps collecting them.

Duplicate rule (user-specified):
  - Same question occurring in DIFFERENT exam years -> NOT a duplicate (KEPT).
  - Same (subjectCode, examBody, examYear, questionNumber) -> DUPLICATE (collapse, keep richest).
  - Same (normalized stem, examYear) -> DUPLICATE (collapse, keep richest).
  - Near-duplicate check vs eduprep-db ONLY within the same year (or both year=0),
    same subject, bigram Jaccard >= 0.85, AND identical digit/negation signature.
"""
import glob
import json
import os
import re
from collections import Counter, defaultdict

TARGET_BODIES = {"JAMB", "WAEC", "NECO", "POST_UTME"}
OUT_DIR = "cleaned-export-v2"
BATCH_SIZE = 2000
EDUPREP_SNAP = "/tmp/eduprep-snap/questions.jsonl"

MOJIBAKE_FIXES = [
    ("╬⌐", "Ω"),
    ("┬░", "°"),
    ("╬╝", "μ"),
    ("╬╕", "θ"),
    ("╬▒", "α"),
    ("╬▓", "β"),
    ("╬│", "γ"),
    ("╬┤", "δ"),
    ("╬╗", "λ"),
    ("╬╣", "ι"),
    ("ΓêÜ", "√"),
    ("Γëñ", "≤"),
    ("ΓëÑ", "≥"),
    ("Γëá", "≠"),
    ("ΓåÆ", "→"),
    ("Γéé", "₂"),
    ("Γéâ", "₃"),
    ("Γéä", "₄"),
    ("┬▓", "²"),
    ("┬│", "³"),
    ("┬╣", "¹"),
    ("├ù", "×"),
    ("├╖", "÷"),
    ("┬▒", "±"),
    ("â€™", "'"),
    ("â€˜", "'"),
    ("â€œ", '"'),
    ("â€\x9d", '"'),
    ("â€“", "–"),
    ("â€”", "—"),
    ("â€¦", "…"),
    ("\u00a0", " "),
]

NEG_WORDS = {"not", "no", "never", "except", "incorrect", "false", "neither", "nor", "without", "unlikely", "least", "unlike"}


def clean_text(s):
    if not s:
        return ""
    s = str(s)
    for bad, good in MOJIBAKE_FIXES:
        if bad in s:
            s = s.replace(bad, good)
    s = re.sub(r"[ \t]+", " ", s)
    s = re.sub(r"\n{3,}", "\n\n", s)
    return s.strip()


def norm_stem(s):
    s = (s or "").lower().strip()
    s = re.sub(r"[^a-z0-9\s]", " ", s)
    s = re.sub(r"\s+", " ", s).strip()
    return s


def bigrams(s):
    toks = s.split()
    if len(toks) < 2:
        return set(toks)
    return {toks[i] + " " + toks[i + 1] for i in range(len(toks) - 1)}


def signature(s):
    nums = tuple(re.findall(r"\d+", s))
    negs = tuple(sorted(w for w in s.split() if w in NEG_WORDS))
    return (nums, negs)


def quality_score(q):
    score = 0
    if q.get("assets"):
        score += 4
    if q.get("passageId"):
        score += 3
    if q.get("sectionInstruction"):
        score += 2
    if q.get("explanationMd"):
        score += 2
    if q.get("verifiedAnswer"):
        score += 1
    score += min(len(q.get("options") or []), 5) * 0.2
    score += min(len(q.get("stemMd") or ""), 300) / 1000.0
    return score


def load_vault_passages():
    pmap = {}
    for pf in sorted(glob.glob("vault/passages/*.jsonl")):
        with open(pf) as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                p = json.loads(line)
                pmap[p["id"]] = p
    return pmap


def main():
    os.makedirs(f"{OUT_DIR}/batches", exist_ok=True)
    os.makedirs(f"{OUT_DIR}/theory", exist_ok=True)

    # Clear any prior batch files in OUT_DIR
    for old in glob.glob(f"{OUT_DIR}/batches/*.json"):
        os.remove(old)

    # 1. Load Wave 1 baselines (cleaned-export 72,522 + broken-quarantine 1,144 + shipped 68,455)
    w1_ids = set()
    w1_pos_keys = set()   # (subjectCode, examBody, examYear, questionNumber)
    w1_stem_year = set()  # (norm_stem, examYear)
    w1_stems_any = set()

    def register_w1(q):
        w1_ids.add(q["id"])
        st = norm_stem(q.get("stemMd"))
        if st:
            w1_stems_any.add(st)
        apps = q.get("appearances") or []
        if not apps:
            if st:
                w1_stem_year.add((st, 0))
        for a in apps:
            yr = int(a.get("examYear") or 0)
            eb = (a.get("examBody") or "").upper()
            qn = int(a.get("questionNumber") or 0)
            if yr > 0 and qn > 0:
                w1_pos_keys.add((q["subjectCode"], eb, yr, qn))
            if st:
                w1_stem_year.add((st, yr))

    for bf in sorted(glob.glob("cleaned-export/batches/*.json")):
        for q in json.load(open(bf)):
            register_w1(q)
    for q in json.load(open("cleaned-export/theory/theory-questions.json"))["questions"]:
        register_w1(q)

    bq_ids = {q["id"] for q in json.load(open("cleaned-export/broken-quarantine.json"))["questions"]}
    shipped_ids = set()
    if os.path.exists("cleaned-export/eduprep-import-ledger.json"):
        shipped_ids = set(json.load(open("cleaned-export/eduprep-import-ledger.json")).get("shippedIds", []))

    print(f"Loaded Wave 1 baseline: {len(w1_ids)} clean IDs, {len(bq_ids)} broken-quarantine IDs, {len(shipped_ids)} shipped to eduprep-db")
    print(f"  Wave 1 pos keys: {len(w1_pos_keys)}, (stem, year) keys: {len(w1_stem_year)}")

    # 2. Load eduprep-db live snapshot (read-only)
    snap_tax = json.load(open("cleaned-export/eduprep-taxonomy-snapshot.json"))
    sid_to_slug = {s["id"]: s["slug"] for s in snap_tax["subjects"]}
    eduprep_source_ids = set()
    eduprep_stem_year = set()   # (norm_stem, year)
    eduprep_stems_any = set()
    # Anchor index for near-dup check: (year, first_rare_or_long_token) -> list of (normText, bigrams, sig)
    eduprep_total = 0
    eduprep_anchor = defaultdict(list)

    with open(EDUPREP_SNAP) as f:
        for line in f:
            r = json.loads(line)
            eduprep_total += 1
            su = r.get("sourceUrl") or ""
            if su.startswith("exam-vault:"):
                eduprep_source_ids.add(su.split("exam-vault:", 1)[1])
            nt = norm_stem(r.get("normText") or "")
            if not nt:
                continue
            yr = int(r.get("yearAppeared") or 0)
            eduprep_stem_year.add((nt, yr))
            eduprep_stems_any.add(nt)
            # Build lightweight anchor (first two sorted tokens >=5 chars) only for stems >= 35 chars
            if len(nt) >= 35:
                toks = sorted({w for w in nt.split() if len(w) >= 5})
                if len(toks) >= 2:
                    key = (yr, toks[0], toks[1])
                    if len(eduprep_anchor[key]) < 25:
                        eduprep_anchor[key].append((nt, bigrams(nt), signature(nt)))

    print(f"Loaded eduprep-db snapshot: {eduprep_total} rows, {len(eduprep_stem_year)} (stem, year) keys, {len(eduprep_source_ids)} exam-vault IDs")

    # 3. Load vault/appearances/*.jsonl (filtered to TARGET_BODIES)
    apps_by_q = defaultdict(list)
    for af in sorted(glob.glob("vault/appearances/*.jsonl")):
        with open(af) as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                a = json.loads(line)
                eb = (a.get("examBody") or "").upper()
                if eb in TARGET_BODIES:
                    apps_by_q[a["canonicalQuestionId"]].append(a)

    # 4. Scan vault/questions/*.jsonl -> filter scope, clean, check validity, dedupe vs Wave 1
    stats = Counter()
    invalid_items = []
    candidates = []  # (score, cleaned_q)
    kept_diff_year_vs_w1 = 0
    kept_diff_year_vs_eduprep = 0

    for qf in sorted(glob.glob("vault/questions/*.jsonl")):
        with open(qf) as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                q = json.loads(line)
                stats["vault_total"] += 1
                qid = q["id"]

                if qid in w1_ids:
                    stats["already_in_wave1_clean"] += 1
                    continue
                if qid in bq_ids:
                    stats["already_in_wave1_broken_quarantine"] += 1
                    continue
                if qid in eduprep_source_ids:
                    stats["already_in_eduprep_source_url"] += 1
                    continue

                qapps = apps_by_q.get(qid)
                if not qapps:
                    stats["excluded_non_target_body"] += 1
                    continue

                # Clean text fields
                subj = q.get("subjectCode") or "UNK"
                pt = (q.get("paperType") or "OBJ").upper()
                stem = clean_text(q.get("stemMd") or "")
                instr = clean_text(q.get("sectionInstruction") or "") or None
                exp = clean_text(q.get("explanationMd") or "") or None
                opts_clean = []
                for idx, o in enumerate(q.get("options") or []):
                    t = clean_text(o.get("textMd") or o.get("text") or "")
                    k = str(o.get("key") or o.get("label") or chr(65 + idx)).strip()
                    if t:
                        opts_clean.append({"key": k, "textMd": t})

                # Validity check (clean before dedupe)
                if len(stem) < 8:
                    stats["quarantined_short_stem"] += 1
                    invalid_items.append({"id": qid, "subjectCode": subj, "paperType": pt, "reason": "short_or_empty_stem", "stemMd": stem})
                    continue
                if pt == "OBJ" and len(opts_clean) < 4:
                    stats["quarantined_obj_fewer_than_4_opts"] += 1
                    invalid_items.append({"id": qid, "subjectCode": subj, "paperType": pt, "reason": f"obj_fewer_than_4_opts({len(opts_clean)})", "stemMd": stem, "options": opts_clean})
                    continue

                # Dedupe vs Wave 1 (year + position aware)
                st_norm = norm_stem(stem)
                if any((subj, (a.get("examBody") or "").upper(), int(a.get("examYear") or 0), int(a.get("questionNumber") or 0)) in w1_pos_keys
                       for a in qapps if int(a.get("examYear") or 0) > 0 and int(a.get("questionNumber") or 0) > 0):
                    stats["dup_wave1_same_year_position"] += 1
                    continue
                if any((st_norm, int(a.get("examYear") or 0)) in w1_stem_year for a in qapps):
                    stats["dup_wave1_same_stem_year"] += 1
                    continue
                if st_norm in w1_stems_any:
                    kept_diff_year_vs_w1 += 1

                # Build clean record
                rec = {
                    "id": qid,
                    "subjectCode": subj,
                    "paperType": pt,
                    "stemMd": stem,
                    "options": opts_clean,
                    "passageId": q.get("passageId") or None,
                    "sectionInstruction": instr,
                    "assets": q.get("assets") or [],
                    "difficulty": q.get("difficulty") or 2,
                    "eduprepTaxonomy": None,  # pending manual review
                    "appearances": [
                        {
                            "examBody": (a.get("examBody") or "").upper(),
                            "examYear": int(a.get("examYear") or 0),
                            "questionNumber": int(a.get("questionNumber") or 0),
                            "institutionCode": a.get("institutionCode") or "",
                            "sourceId": a.get("sourceId") or "",
                        }
                        for a in qapps
                    ],
                    "verifiedAnswer": q.get("verifiedAnswer") or None,
                    "explanationMd": exp,
                }
                candidates.append((quality_score(rec), st_norm, rec))

    print(f"Pre-internal-dedupe target candidates: {len(candidates)} (kept {kept_diff_year_vs_w1} same-stem different-year vs Wave 1)")

    # 5. Internal Wave 2 dedupe (year + position aware), highest quality_score wins!
    candidates.sort(key=lambda x: -x[0])
    seen_pos = set()
    seen_stem_yr = set()
    internal_survivors = []
    internal_dups_pos = 0
    internal_dups_stem = 0

    for score, st_norm, rec in candidates:
        subj = rec["subjectCode"]
        apps = rec["appearances"]
        # Check exact (subj, body, year, qnum)
        pkeys = [
            (subj, a["examBody"], a["examYear"], a["questionNumber"])
            for a in apps
            if a["examYear"] > 0 and a["questionNumber"] > 0
        ]
        if any(pk in seen_pos for pk in pkeys):
            internal_dups_pos += 1
            continue
        # Check exact (norm_stem, year)
        skeys = [(st_norm, a["examYear"]) for a in apps]
        if any(sk in seen_stem_yr for sk in skeys):
            internal_dups_stem += 1
            continue
        for pk in pkeys:
            seen_pos.add(pk)
        for sk in skeys:
            seen_stem_yr.add(sk)
        internal_survivors.append((st_norm, rec))

    stats["dup_internal_same_year_position"] = internal_dups_pos
    stats["dup_internal_same_stem_year"] = internal_dups_stem
    print(f"After internal Wave 2 dedupe: {len(internal_survivors)} (collapsed pos={internal_dups_pos}, stem+yr={internal_dups_stem})")

    # 6. Dedupe survivors against live eduprep-db (read-only snapshot)
    final_obj = []
    final_theory = []
    eduprep_exact = 0
    eduprep_near = 0
    subj_counts_obj = Counter()
    subj_counts_theory = Counter()
    body_counts = Counter()
    src_counts = Counter()

    for st_norm, rec in internal_survivors:
        apps = rec["appearances"]
        years = {a["examYear"] for a in apps}
        # Exact (stem, year) match against eduprep-db
        if any((st_norm, yr) in eduprep_stem_year for yr in years):
            eduprep_exact += 1
            continue
        # Near-duplicate check ONLY within the same year (or both 0)
        is_near = False
        if len(st_norm) >= 35:
            toks = sorted({w for w in st_norm.split() if len(w) >= 5})
            if len(toks) >= 2:
                my_bg = None
                my_sig = None
                for yr in years:
                    bucket = eduprep_anchor.get((yr, toks[0], toks[1]))
                    if not bucket:
                        continue
                    if my_bg is None:
                        my_bg = bigrams(st_norm)
                        my_sig = signature(st_norm)
                    for e_nt, e_bg, e_sig in bucket:
                        if e_sig != my_sig:
                            continue
                        inter = len(my_bg & e_bg)
                        if inter == 0:
                            continue
                        union = len(my_bg | e_bg)
                        if inter / union >= 0.85:
                            is_near = True
                            break
                    if is_near:
                        break
        if is_near:
            eduprep_near += 1
            continue

        if st_norm in eduprep_stems_any:
            kept_diff_year_vs_eduprep += 1

        if rec["paperType"] == "OBJ":
            final_obj.append(rec)
            subj_counts_obj[rec["subjectCode"]] += 1
        else:
            final_theory.append(rec)
            subj_counts_theory[rec["subjectCode"]] += 1
        for b in {a["examBody"] for a in apps}:
            body_counts[b] += 1
        for sp in {":".join((a["sourceId"] or "").split(":")[:2]) for a in apps}:
            src_counts[sp or "NONE"] += 1

    stats["dup_eduprep_exact_stem_year"] = eduprep_exact
    stats["dup_eduprep_near_same_year"] = eduprep_near
    stats["kept_diff_year_vs_w1"] = kept_diff_year_vs_w1
    stats["kept_diff_year_vs_eduprep"] = kept_diff_year_vs_eduprep
    stats["final_net_new_obj"] = len(final_obj)
    stats["final_net_new_theory_practical"] = len(final_theory)

    # 7. Write OBJ batches grouped by subject (<= BATCH_SIZE each)
    by_subj_obj = defaultdict(list)
    for r in final_obj:
        by_subj_obj[r["subjectCode"]].append(r)

    batch_manifest = []
    subjects_summary = []
    for subj in sorted(set(list(subj_counts_obj.keys()) + list(subj_counts_theory.keys()))):
        qs = by_subj_obj.get(subj, [])
        bfiles = []
        for idx in range(0, len(qs), BATCH_SIZE):
            part = qs[idx : idx + BATCH_SIZE]
            bname = f"batches/{subj}-batch-{idx // BATCH_SIZE + 1:03d}.json"
            with open(f"{OUT_DIR}/{bname}", "w") as f:
                json.dump(part, f, ensure_ascii=False)
            bfiles.append(bname)
            batch_manifest.append(bname)
        subjects_summary.append({
            "subjectCode": subj,
            "objQuestions": subj_counts_obj[subj],
            "theoryPracticalQuestions": subj_counts_theory[subj],
            "totalNetNew": subj_counts_obj[subj] + subj_counts_theory[subj],
            "batchFiles": bfiles,
        })

    # 8. Write Theory/Practical separately
    with open(f"{OUT_DIR}/theory/theory-questions.json", "w") as f:
        json.dump({
            "schemaVersion": "3.0.0-wave2-pre-label",
            "count": len(final_theory),
            "bySubject": dict(sorted(subj_counts_theory.items(), key=lambda kv: -kv[1])),
            "questions": final_theory,
        }, f, ensure_ascii=False)

    # 9. Write only linked passages used by Wave 2
    needed_pids = {r["passageId"] for r in final_obj + final_theory if r.get("passageId")}
    all_passages = load_vault_passages()
    w2_passages = {pid: all_passages[pid] for pid in needed_pids if pid in all_passages}
    with open(f"{OUT_DIR}/passages.json", "w") as f:
        json.dump(w2_passages, f, ensure_ascii=False)

    # 10. Write quarantine-invalid.json
    with open(f"{OUT_DIR}/quarantine-invalid.json", "w") as f:
        json.dump({
            "schemaVersion": "3.0.0-wave2-pre-label",
            "count": len(invalid_items),
            "questions": invalid_items,
        }, f, ensure_ascii=False)

    # 11. Write dedupe-report.json & manifest.json
    report = {
        "schemaVersion": "3.0.0-wave2-pre-label",
        "targetExamBodies": sorted(TARGET_BODIES),
        "excludedButStillCollectedInVault": ["BECE", "GMAT_GRE", "MMLU", "RACE", "ARC", "SCIQ", "SAT", "USMLE"],
        "eduprepDbSnapshotRows": eduprep_total,
        "funnel": dict(stats),
        "finalByExamBody": dict(body_counts.most_common()),
        "finalTopSources": dict(src_counts.most_common(25)),
    }
    with open(f"{OUT_DIR}/dedupe-report.json", "w") as f:
        json.dump(report, f, indent=2)

    manifest = {
        "schemaVersion": "3.0.0-wave2-pre-label",
        "isolatedFromHarvester": True,
        "targetExamBodies": sorted(TARGET_BODIES),
        "totals": {
            "netNewObjQuestions": len(final_obj),
            "netNewTheoryPracticalQuestions": len(final_theory),
            "totalNetNewWave2": len(final_obj) + len(final_theory),
            "batchFiles": len(batch_manifest),
            "passagesLinked": len(w2_passages),
            "missingPassageRefs": len(needed_pids) - len(w2_passages),
            "quarantinedInvalid": len(invalid_items),
            "withAssets": sum(1 for r in final_obj + final_theory if r.get("assets")),
            "yearZero": sum(1 for r in final_obj + final_theory if all(a["examYear"] == 0 for a in r["appearances"])),
        },
        "subjects": sorted(subjects_summary, key=lambda x: -x["totalNetNew"]),
    }
    with open(f"{OUT_DIR}/manifest.json", "w") as f:
        json.dump(manifest, f, indent=2)

    # 12. Write persistent harvester ledger & human note in vault/ledger/
    ledger = {
        "schemaVersion": "1.0.0",
        "note": "Tracks questions already cleaned, deduplicated, labeled, quarantined, or shipped to eduprep-db so harvester runs and future agents never redo finished work.",
        "excludedForNowKeepCollecting": ["BECE", "GMAT_GRE", "MMLU", "RACE", "ARC", "SCIQ", "SAT", "USMLE"],
        "wave1": {
            "exportDir": "cleaned-export/",
            "cleanCount": len(w1_ids),
            "objCount": 70666,
            "theoryCount": 1856,
            "brokenQuarantineCount": len(bq_ids),
            "shippedToEduprepCount": len(shipped_ids),
            "manuallyLabeledTaxonomy": True,
        },
        "wave2": {
            "exportDir": "cleaned-export-v2/",
            "targetExamBodies": sorted(TARGET_BODIES),
            "netNewObjCount": len(final_obj),
            "netNewTheoryPracticalCount": len(final_theory),
            "quarantinedInvalidCount": len(invalid_items),
            "dedupedOutVsWave1": stats["dup_wave1_same_year_position"] + stats["dup_wave1_same_stem_year"],
            "dedupedOutInternal": internal_dups_pos + internal_dups_stem,
            "dedupedOutVsEduprepDb": eduprep_exact + eduprep_near,
            "manuallyLabeledTaxonomy": False,
        },
        "alreadyProcessedIds": sorted(w1_ids | bq_ids | shipped_ids),
        "wave2QueuedIds": sorted(r["id"] for r in final_obj + final_theory),
    }
    with open("vault/ledger/processed-export-ledger.json", "w") as f:
        json.dump(ledger, f)

    print("\n=== WAVE 2 FINAL FUNNEL ===")
    for k, v in stats.items():
        print(f"  {k:38s}: {v}")
    print(f"\nExported -> {OUT_DIR}/ ({len(batch_manifest)} OBJ batch files, {len(final_theory)} Theory/Practical, {len(w2_passages)} passages, {len(invalid_items)} quarantined)")
    print("Top Wave 2 subjects (OBJ + Theory/Practical):")
    for s in sorted(subjects_summary, key=lambda x: -x["totalNetNew"])[:15]:
        print(f"  {s['subjectCode']:8s}: {s['totalNetNew']:6d} (OBJ={s['objQuestions']}, Th/Pr={s['theoryPracticalQuestions']})")


if __name__ == "__main__":
    main()
