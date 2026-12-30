#!/usr/bin/env python3
"""
Wave 3 cleaning: filter the never-exported Nigeria-only verified vault questions
against Wave 1 + Wave 2 cleaned exports AND the live eduprep-db snapshot FIRST,
then clean only the genuinely net-new survivors and export them isolated into
cleaned-export-v3/.

Scope: JAMB, WAEC, NECO, POST_UTME ONLY (same as Wave 2; BECE stays in vault for now).

Duplicate rule (user-specified, same as Wave 2):
  - Same question occurring in DIFFERENT exam years -> NOT a duplicate (KEPT).
  - Same (subjectCode, examBody, examYear, questionNumber) -> DUPLICATE (collapse, keep richest).
  - Same (normalizedStem, examYear) -> DUPLICATE (collapse, keep richest).
  - Near-duplicate vs existing cleaned exports or live eduprep-db ONLY within
    the same year (or both year=0), bigram Jaccard >= 0.85, identical
    digit/negation signature.

Live eduprep-db snapshot path: EDUPREP_LIVE_SNAP env var, default
snapshots/eduprep-live-2026-12-30.jsonl.gz (JSONL; gzip supported; fields
normText, yearAppeared, sourceUrl, examBody, isPublic, rejectReason; produced by
scripts/export-eduprep-snapshot.py).

Already-rejected rows from earlier waves (broken-quarantine / quarantine-invalid)
are NOT re-cleaned. Frozen Wave 1 / Wave 2 exports are never modified.
"""
import glob
import json
import os
import re
import time
from collections import Counter, defaultdict
from datetime import datetime, timezone

TARGET_BODIES = {"JAMB", "WAEC", "NECO", "POST_UTME"}
NIGERIA_ALL_BODIES = TARGET_BODIES | {"BECE"}
OUT_DIR = "cleaned-export-v3"
BATCH_SIZE = 2000
SCHEMA = "4.0.0-wave3-clean-pre-label"
EDUPREP_LIVE_SNAP = os.environ.get(
    "EDUPREP_LIVE_SNAP", "snapshots/eduprep-live-2026-12-30.jsonl.gz"
)

MOJIBAKE_FIXES = [
    ("╬⌐", "Ω"), ("┬░", "°"), ("╬╝", "μ"), ("╬╕", "θ"), ("╬▒", "α"), ("╬▓", "β"),
    ("╬│", "γ"), ("╬┤", "δ"), ("╬╗", "λ"), ("╬╣", "ι"), ("ΓêÜ", "√"), ("Γëñ", "≤"),
    ("ΓëÑ", "≥"), ("Γëá", "≠"), ("ΓåÆ", "→"), ("Γéé", "₂"), ("Γéâ", "₃"), ("Γéä", "₄"),
    ("┬▓", "²"), ("┬│", "³"), ("┬╣", "¹"), ("├ù", "×"), ("├╖", "÷"), ("┬▒", "±"),
    ("â€™", "'"), ("â€˜", "'"), ("â€œ", '"'), ("â€\x9d", '"'), ("â€“", "–"), ("â€”", "—"),
    ("â€¦", "…"), ("\u00a0", " "),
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
    # Keep Unicode letters/digits so Arabic and other non-Latin stems never collapse to "".
    s = re.sub(r"[^\w\s]|_", " ", s, flags=re.UNICODE)
    return re.sub(r"\s+", " ", s).strip()


def open_snapshot(path):
    if path.endswith(".gz"):
        import gzip
        return gzip.open(path, "rt", encoding="utf-8")
    return open(path, encoding="utf-8")


def bigrams(s):
    toks = s.split()
    if len(toks) < 2:
        return set(toks)
    return {toks[i] + " " + toks[i + 1] for i in range(len(toks) - 1)}


def signature(s):
    return (tuple(re.findall(r"\d+", s)), tuple(sorted(w for w in s.split() if w in NEG_WORDS)))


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


def load_exports(out_dir):
    """Load clean OBJ + Theory/Practical records from a frozen cleaned export dir."""
    records = []
    for bf in sorted(glob.glob(f"{out_dir}/batches/*.json")):
        with open(bf) as f:
            records.extend(json.load(f))
    th_path = f"{out_dir}/theory/theory-questions.json"
    if os.path.exists(th_path):
        with open(th_path) as f:
            th = json.load(f)
        records.extend(th if isinstance(th, list) else th.get("questions", []))
    return records


def load_quarantine_ids(out_dir, filename):
    p = f"{out_dir}/{filename}"
    if not os.path.exists(p):
        return set()
    with open(p) as f:
        data = json.load(f)
    return {q["id"] for q in data.get("questions", []) if q.get("id")}


def load_vault_passages():
    pmap = {}
    for pf in sorted(glob.glob("vault/passages/*.jsonl")):
        with open(pf) as f:
            for line in f:
                if line.strip():
                    p = json.loads(line)
                    pmap[p["id"]] = p
    return pmap


def dedupe_extra_options(q):
    """Wave 2 gap-closure rule: collapse duplicate 5th option, keep first occurrence,
    renumber keys A-D, remap verifiedAnswer. Returns (fixed_q, changed, ok)."""
    if (q.get("paperType") or "OBJ").upper() != "OBJ":
        return q, False, True
    old_opts = q.get("options") or []
    seen = {}
    uniq = []
    key_to_norm = {}
    for o in old_opts:
        txt = re.sub(r"\s+", " ", str(o.get("textMd") or o.get("text") or "")).strip()
        k = str(o.get("key") or "").strip()
        key_to_norm[k] = txt
        if txt in seen:
            continue
        seen[txt] = True
        uniq.append({"key": chr(65 + len(uniq)), "textMd": o.get("textMd") or o.get("text") or ""})
    if len(uniq) < 4:
        return q, True, False
    changed = len(uniq) != len(old_opts) or any(
        str(o.get("key")) != u["key"] for o, u in zip(old_opts, uniq)
    )
    if not changed:
        return q, False, True
    ans = q.get("verifiedAnswer")
    new_ans = ans
    if ans in key_to_norm:
        txt = key_to_norm[ans]
        for u in uniq:
            if re.sub(r"\s+", " ", str(u["textMd"])).strip() == txt:
                new_ans = u["key"]
                break
    q2 = dict(q)
    q2["options"] = uniq
    q2["verifiedAnswer"] = new_ans
    return q2, True, True


def main():
    t0 = time.time()
    os.makedirs(f"{OUT_DIR}/batches", exist_ok=True)
    os.makedirs(f"{OUT_DIR}/theory", exist_ok=True)
    for old in glob.glob(f"{OUT_DIR}/batches/*.json"):
        os.remove(old)

    # ------------------------------------------------------------------
    # 1. Load Wave 1 + Wave 2 clean exports (the already cleaned pools)
    # ------------------------------------------------------------------
    w1_records = load_exports("cleaned-export")
    w2_records = load_exports("cleaned-export-v2")
    w1_ids = {q["id"] for q in w1_records}
    w2_ids = {q["id"] for q in w2_records}
    clean_export_ids = w1_ids | w2_ids
    w1_broken_ids = load_quarantine_ids("cleaned-export", "broken-quarantine.json")
    w2_broken_ids = load_quarantine_ids("cleaned-export-v2", "broken-quarantine.json")
    w2_invalid_ids = load_quarantine_ids("cleaned-export-v2", "quarantine-invalid.json")
    legacy_quarantine_ids = w1_broken_ids | w2_broken_ids | w2_invalid_ids

    print(f"Loaded frozen exports: Wave1={len(w1_ids)}, Wave2={len(w2_ids)}, total clean={len(clean_export_ids)}")
    print(f"Legacy quarantined: w1_broken={len(w1_broken_ids)}, w2_broken={len(w2_broken_ids)}, w2_invalid={len(w2_invalid_ids)}, union={len(legacy_quarantine_ids)}")

    # Build dedupe indexes from Wave 1 + Wave 2 clean exports
    exp_pos = set()          # (subjectCode, examBody, examYear, questionNumber)
    exp_stem_year = set()    # (norm_stem, examYear)
    exp_stems_any = set()    # norm_stem anywhere (for same-stem diff-year reporting)
    exp_anchor = defaultdict(list)  # (year, tok1, tok2) -> capped list[(norm, bigrams, sig)]

    for q in w1_records + w2_records:
        st = norm_stem(q.get("stemMd"))
        if not st:
            continue
        exp_stems_any.add(st)
        subj = q.get("subjectCode") or "UNK"
        qapps = q.get("appearances") or []
        if not qapps:
            exp_stem_year.add((st, 0))
        for a in qapps:
            yr = int(a.get("examYear") or 0)
            eb = (a.get("examBody") or "").upper()
            qn = int(a.get("questionNumber") or 0)
            exp_stem_year.add((st, yr))
            if yr > 0 and qn > 0:
                exp_pos.add((subj, eb, yr, qn))
        if len(st) >= 35:
            toks = sorted({w for w in st.split() if len(w) >= 5})
            if len(toks) >= 2:
                bg = bigrams(st)
                sg = signature(st)
                seen_years = set()
                for a in (qapps or [{"examYear": 0}]):
                    yr = int(a.get("examYear") or 0)
                    if yr in seen_years:
                        continue
                    seen_years.add(yr)
                    key = (yr, toks[0], toks[1])
                    if len(exp_anchor[key]) < 25:
                        exp_anchor[key].append((st, bg, sg))
    print(f"Export dedupe indexes: pos={len(exp_pos)}, stem_year={len(exp_stem_year)}, stems={len(exp_stems_any)}, anchors={len(exp_anchor)}")

    # ------------------------------------------------------------------
    # 1b. Load live eduprep-db snapshot (read-only, exported 2026-12-30)
    # ------------------------------------------------------------------
    if not os.path.exists(EDUPREP_LIVE_SNAP):
        raise FileNotFoundError(
            f"Live eduprep-db snapshot missing: {EDUPREP_LIVE_SNAP}. "
            "Export Question via wrangler d1 export and run scripts/export-eduprep-snapshot.py first."
        )
    live_stem_year = {}      # (norm_stem, year) -> set(categories)
    live_stems_any = set()   # norm_stem anywhere (for same-stem diff-year reporting)
    live_by_ysig = defaultdict(list)  # (year, signature) -> list[norm_stem] (complete near-dup index)
    live_total = 0
    live_norm_rows = 0
    live_categories = Counter()

    with open_snapshot(EDUPREP_LIVE_SNAP) as f:
        for line in f:
            if not line.strip():
                continue
            r = json.loads(line)
            live_total += 1
            nt = norm_stem(r.get("normText") or "")
            if not nt:
                continue
            live_norm_rows += 1
            yr = int(r.get("yearAppeared") or 0)
            su = r.get("sourceUrl") or ""
            if su.startswith("exam-vault:"):
                cat = "wave1_imported_pool"
            elif r.get("rejectReason"):
                cat = "rejected"
            elif int(r.get("isPublic") or 0):
                cat = "live_public"
            else:
                cat = "live_private_other"
            live_categories[cat] += 1
            live_stems_any.add(nt)
            live_stem_year.setdefault((nt, yr), set()).add(cat)
            if len(nt) >= 35:
                live_by_ysig[(yr, signature(nt))].append(nt)

    print(f"Loaded live eduprep-db snapshot: {live_total:,} rows ({live_norm_rows:,} non-empty stems), "
          f"categories={dict(live_categories)}, stem_year_keys={len(live_stem_year):,}, "
          f"ysig_buckets={len(live_by_ysig):,}")

    # ------------------------------------------------------------------
    # 2. Load vault appearances (both Nigeria-scope bodies and target bodies)
    # ------------------------------------------------------------------
    apps_by_q = defaultdict(list)       # target-body appearances only (export record shape)
    all_bodies_by_q = defaultdict(set)  # all appearance bodies (for Nigeria-only scope test)
    for af in sorted(glob.glob("vault/appearances/*.jsonl")):
        with open(af) as f:
            for line in f:
                if not line.strip():
                    continue
                a = json.loads(line)
                qid = a["canonicalQuestionId"]
                eb = (a.get("examBody") or "").upper()
                all_bodies_by_q[qid].add(eb)
                if eb in TARGET_BODIES:
                    apps_by_q[qid].append(a)

    # ------------------------------------------------------------------
    # 3. Scan vault questions
    # ------------------------------------------------------------------
    stats = Counter()
    legacy_breakdown = Counter()
    bece_only_subjects = Counter()
    invalid_items = []
    candidates = []  # (score, norm_stem, rec)

    for qf in sorted(glob.glob("vault/questions/*.jsonl")):
        with open(qf) as f:
            for line in f:
                if not line.strip():
                    continue
                q = json.loads(line)
                stats["vault_total"] += 1
                qid = q["id"]
                bodies = all_bodies_by_q.get(qid)

                # Nigeria-only scope: all appearances must be Nigerian exam bodies.
                if not bodies or not bodies.issubset(NIGERIA_ALL_BODIES):
                    stats["excluded_non_nigeria_scope"] += 1
                    continue
                stats["nigeria_only_total"] += 1

                if qid in clean_export_ids:
                    stats["already_in_wave1_or_wave2_clean"] += 1
                    continue

                # Not in a clean export => raw net-new candidate pool (71k on 2026-12-30)
                stats["candidate_not_in_exports"] += 1

                if qid in legacy_quarantine_ids:
                    stats["excluded_legacy_quarantine"] += 1
                    if qid in w1_broken_ids: legacy_breakdown["wave1_broken_quarantine"] += 1
                    if qid in w2_broken_ids: legacy_breakdown["wave2_broken_quarantine"] += 1
                    if qid in w2_invalid_ids: legacy_breakdown["wave2_invalid_quarantine"] += 1
                    continue

                qapps = apps_by_q.get(qid)
                if not qapps:
                    # Exclusively BECE (or other non-target Nigerian body) -> held back, keep collecting
                    stats["excluded_bece_only_held_back"] += 1
                    bece_only_subjects[q.get("subjectCode") or "UNK"] += 1
                    continue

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

                # Validity checks (same as Wave 2)
                if len(stem) < 8:
                    stats["invalid_short_stem"] += 1
                    invalid_items.append({"id": qid, "subjectCode": subj, "paperType": pt, "reason": "short_or_empty_stem", "stemMd": stem})
                    continue
                if pt == "OBJ" and len(opts_clean) < 4:
                    stats["invalid_obj_fewer_than_4_opts"] += 1
                    invalid_items.append({"id": qid, "subjectCode": subj, "paperType": pt, "reason": f"obj_fewer_than_4_opts({len(opts_clean)})", "stemMd": stem, "options": opts_clean})
                    continue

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
                    "eduprepTaxonomy": None,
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

                # Wave 2 gap-closure: collapse duplicate extra option (5th option) in place
                rec, opt_fixed, opt_ok = dedupe_extra_options(rec)
                if not opt_ok:
                    stats["invalid_obj_fewer_than_4_unique_opts"] += 1
                    invalid_items.append({"id": qid, "subjectCode": subj, "paperType": pt, "reason": "duplicate_options_lt4_unique", "stemMd": stem, "options": opts_clean})
                    continue
                if opt_fixed:
                    stats["fixed_duplicate_extra_options"] += 1

                # --- Dedupe vs Wave 1 + Wave 2 clean exports (non-overlapping waterfall) ---
                st_norm = norm_stem(rec["stemMd"])
                qapps_clean = rec["appearances"]
                years = sorted({a["examYear"] for a in qapps_clean})
                pos_hit = any(
                    (subj, a["examBody"], a["examYear"], a["questionNumber"]) in exp_pos
                    for a in qapps_clean if a["examYear"] > 0 and a["questionNumber"] > 0
                )
                if pos_hit:
                    stats["dup_export_same_year_position"] += 1
                    continue
                sy_hit = any((st_norm, yr) in exp_stem_year for yr in years)
                if sy_hit:
                    stats["dup_export_same_stem_year"] += 1
                    continue
                near_hit = False
                if len(st_norm) >= 35:
                    toks = sorted({w for w in st_norm.split() if len(w) >= 5})
                    if len(toks) >= 2:
                        my_bg = bigrams(st_norm)
                        my_sg = signature(st_norm)
                        for yr in years:
                            for _e_st, e_bg, e_sg in exp_anchor.get((yr, toks[0], toks[1]), []):
                                if e_sg != my_sg:
                                    continue
                                inter = len(my_bg & e_bg)
                                if inter and inter / len(my_bg | e_bg) >= 0.85:
                                    near_hit = True
                                    break
                            if near_hit:
                                break
                if near_hit:
                    stats["dup_export_near_same_year"] += 1
                    continue

                if st_norm in exp_stems_any:
                    stats["kept_same_stem_diff_year_vs_export"] += 1

                candidates.append((quality_score(rec), st_norm, rec))

    print(f"Scanned vault: {stats['vault_total']:,} total, {stats['nigeria_only_total']:,} Nigeria-only, "
          f"{stats['candidate_not_in_exports']:,} not in Wave 1/2 clean exports")
    print(f"After legacy quarantine ({stats['excluded_legacy_quarantine']:,}) and BECE-only holdback "
          f"({stats['excluded_bece_only_held_back']:,}): pre-export-dedupe target candidates={len(candidates):,}")

    # ------------------------------------------------------------------
    # 4. Internal Wave 3 dedupe (same year + position / same year + stem), richest wins
    # ------------------------------------------------------------------
    candidates.sort(key=lambda x: -x[0])
    seen_pos = set()
    seen_stem_yr = set()
    internal_survivors = []
    for score, st_norm, rec in candidates:
        subj = rec["subjectCode"]
        apps = rec["appearances"]
        pkeys = [
            (subj, a["examBody"], a["examYear"], a["questionNumber"])
            for a in apps if a["examYear"] > 0 and a["questionNumber"] > 0
        ]
        if any(pk in seen_pos for pk in pkeys):
            stats["dup_internal_same_year_position"] += 1
            continue
        skeys = [(st_norm, a["examYear"]) for a in apps]
        if any(sk in seen_stem_yr for sk in skeys):
            stats["dup_internal_same_stem_year"] += 1
            continue
        for pk in pkeys:
            seen_pos.add(pk)
        for sk in skeys:
            seen_stem_yr.add(sk)
        internal_survivors.append((st_norm, rec))

    print(f"After internal dedupe: {len(internal_survivors):,} "
          f"(collapsed pos={stats['dup_internal_same_year_position']}, stem+yr={stats['dup_internal_same_stem_year']})")

    # ------------------------------------------------------------------
    # 4b. Dedupe survivors against live eduprep-db (read-only snapshot)
    # ------------------------------------------------------------------
    live_exact = 0
    live_near = 0
    kept_diff_year_vs_live = 0
    live_overlap_breakdown = Counter()
    live_survivors = []
    live_bg_cache = {}

    for st_norm, rec in internal_survivors:
        years = sorted({int(a.get("examYear") or 0) for a in rec["appearances"]})
        exact_cats = set()
        for yr in years:
            cats = live_stem_year.get((st_norm, yr))
            if cats:
                exact_cats.update(cats)
        if exact_cats:
            live_exact += 1
            for c in exact_cats:
                live_overlap_breakdown[f"exact:{c}"] += 1
            continue

        is_near = False
        near_cats = set()
        if len(st_norm) >= 35:
            my_bg = bigrams(st_norm)
            my_sg = signature(st_norm)
            for yr in years:
                # Complete same-year + same-signature bucket (no token anchor sampling).
                for e_nt in live_by_ysig.get((yr, my_sg), ()):
                    e_bg = live_bg_cache.get(e_nt)
                    if e_bg is None:
                        e_bg = bigrams(e_nt)
                        live_bg_cache[e_nt] = e_bg
                    inter = len(my_bg & e_bg)
                    if inter and inter / len(my_bg | e_bg) >= 0.85:
                        is_near = True
                        near_cats.update(live_stem_year.get((e_nt, yr), ()))
                        break
                if is_near:
                    break
        if is_near:
            live_near += 1
            for c in near_cats:
                live_overlap_breakdown[f"near:{c}"] += 1
            continue

        if st_norm in live_stems_any:
            kept_diff_year_vs_live += 1
        live_survivors.append((st_norm, rec))

    stats["dup_eduprep_exact_stem_year"] = live_exact
    stats["dup_eduprep_near_same_year"] = live_near
    stats["kept_same_stem_diff_year_vs_eduprep"] = kept_diff_year_vs_live
    print(f"After live eduprep-db dedupe: {len(live_survivors):,} "
          f"(exact stem+year dropped={live_exact:,}, near same-year dropped={live_near:,}, "
          f"same-stem diff-year kept={kept_diff_year_vs_live:,})")

    # ------------------------------------------------------------------
    # 4c. Final complete same-year near/exact recheck vs Wave 1 + Wave 2 exports
    #     (anchor prefilter in step 3 can miss near-dups whose first tokens differ;
    #      this full signature+year bucket pass guarantees the final file is clean)
    # ------------------------------------------------------------------
    exp_by_ysig = defaultdict(list)
    for q in w1_records + w2_records:
        st = norm_stem(q.get("stemMd"))
        if len(st) < 35:
            continue
        sg = signature(st)
        seen_years = set()
        for a in (q.get("appearances") or [{"examYear": 0}]):
            yr = int(a.get("examYear") or 0)
            if yr in seen_years:
                continue
            seen_years.add(yr)
            exp_by_ysig[(yr, sg)].append(st)

    post_export_exact = 0
    post_export_near = 0
    post_export_survivors = []
    exp_bg_cache = {}
    for st_norm, rec in live_survivors:
        years = sorted({int(a.get("examYear") or 0) for a in rec["appearances"]})
        if any((st_norm, yr) in exp_stem_year for yr in years):
            post_export_exact += 1
            continue
        hit = False
        if len(st_norm) >= 35:
            my_bg = bigrams(st_norm)
            my_sg = signature(st_norm)
            for yr in years:
                for e_nt in exp_by_ysig.get((yr, my_sg), ()):
                    e_bg = exp_bg_cache.get(e_nt)
                    if e_bg is None:
                        e_bg = bigrams(e_nt)
                        exp_bg_cache[e_nt] = e_bg
                    inter = len(my_bg & e_bg)
                    if inter and inter / len(my_bg | e_bg) >= 0.85:
                        hit = True
                        break
                if hit:
                    break
        if hit:
            post_export_near += 1
            continue
        post_export_survivors.append((st_norm, rec))

    stats["dup_export_same_stem_year"] += post_export_exact
    stats["dup_export_near_same_year"] += post_export_near
    stats["post_live_export_recheck_exact"] = post_export_exact
    stats["post_live_export_recheck_near"] = post_export_near
    live_survivors = post_export_survivors
    print(f"Final export recheck: dropped exact={post_export_exact}, near={post_export_near}; survivors={len(live_survivors)}")

    # ------------------------------------------------------------------
    # 5. Split OBJ / Theory-Practical
    # ------------------------------------------------------------------
    final_obj = []
    final_theory = []
    subj_counts_obj = Counter()
    subj_counts_theory = Counter()
    body_counts = Counter()
    src_counts = Counter()
    for _st, rec in live_survivors:
        if rec["paperType"] == "OBJ":
            final_obj.append(rec)
            subj_counts_obj[rec["subjectCode"]] += 1
        else:
            final_theory.append(rec)
            subj_counts_theory[rec["subjectCode"]] += 1
        for b in {a["examBody"] for a in rec["appearances"]}:
            body_counts[b] += 1
        for sp in {":".join((a["sourceId"] or "").split(":")[:2]) for a in rec["appearances"]}:
            src_counts[sp or "NONE"] += 1

    stats["final_net_new_obj"] = len(final_obj)
    stats["final_net_new_theory_practical"] = len(final_theory)
    stats["final_total_net_new"] = len(final_obj) + len(final_theory)

    # ------------------------------------------------------------------
    # 6. Write OBJ batches by subject (<= BATCH_SIZE each)
    # ------------------------------------------------------------------
    by_subj_obj = defaultdict(list)
    for r in final_obj:
        by_subj_obj[r["subjectCode"]].append(r)

    # Remove stale batch files from any earlier run so shrinking subjects cannot leave old rows behind.
    for old_batch in glob.glob(f"{OUT_DIR}/batches/*.json"):
        os.remove(old_batch)

    batch_manifest = []
    subjects_summary = []
    everything = final_obj + final_theory
    for subj in sorted(set(subj_counts_obj) | set(subj_counts_theory)):
        qs = by_subj_obj.get(subj, [])
        bfiles = []
        for idx in range(0, len(qs), BATCH_SIZE):
            part = qs[idx: idx + BATCH_SIZE]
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

    # ------------------------------------------------------------------
    # 7. Write Theory/Practical file
    # ------------------------------------------------------------------
    with open(f"{OUT_DIR}/theory/theory-questions.json", "w") as f:
        json.dump({
            "schemaVersion": SCHEMA,
            "count": len(final_theory),
            "bySubject": dict(sorted(subj_counts_theory.items(), key=lambda kv: -kv[1])),
            "questions": final_theory,
        }, f, ensure_ascii=False)

    # ------------------------------------------------------------------
    # 8. Write linked passages used by Wave 3 only
    # ------------------------------------------------------------------
    needed_pids = {r["passageId"] for r in everything if r.get("passageId")}
    all_passages = load_vault_passages()
    w3_passages = {pid: all_passages[pid] for pid in needed_pids if pid in all_passages}
    with open(f"{OUT_DIR}/passages.json", "w") as f:
        json.dump(w3_passages, f, ensure_ascii=False)

    # ------------------------------------------------------------------
    # 9. Write dedupe report / manifest / README
    # ------------------------------------------------------------------
    report = {
        "schemaVersion": SCHEMA,
        "targetExamBodies": sorted(TARGET_BODIES),
        "excludedBodiesHeldBackInVault": ["BECE"],
        "comparedAgainstExports": ["cleaned-export/ (Wave 1)", "cleaned-export-v2/ (Wave 2)"],
        "comparedAgainstLiveEduprepDb": {
            "snapshot": EDUPREP_LIVE_SNAP,
            "rows": live_total,
            "nonEmptyStemRows": live_norm_rows,
            "categories": dict(live_categories),
        },
        "duplicateRule": {
            "sameStemDifferentYear": "KEPT (net-new)",
            "sameSubjectBodyYearPosition": "DUPLICATE (dropped/collapsed)",
            "sameNormalizedStemYear": "DUPLICATE (dropped/collapsed)",
            "nearDuplicateVsExportsSameYear": "bigram Jaccard >= 0.85 + identical digit/negation signature -> DUPLICATE",
            "nearDuplicateVsLiveDbSameYear": "bigram Jaccard >= 0.85 + identical digit/negation signature -> DUPLICATE",
            "legacyQuarantinedRows": "excluded (already rejected as broken/invalid in earlier waves)",
        },
        "funnel": dict(stats),
        "liveEduprepOverlapBreakdown": dict(live_overlap_breakdown),
        "legacyQuarantineBreakdown": dict(legacy_breakdown),
        "beceOnlyHeldBackBySubject": dict(bece_only_subjects.most_common()),
        "finalByExamBody": dict(body_counts.most_common()),
        "finalTopSources": dict(src_counts.most_common(25)),
    }
    with open(f"{OUT_DIR}/dedupe-report.json", "w") as f:
        json.dump(report, f, indent=2)

    manifest = {
        "schemaVersion": SCHEMA,
        "isolatedFromHarvester": True,
        "exportedAt": datetime.now(timezone.utc).isoformat(),
        "targetExamBodies": sorted(TARGET_BODIES),
        "excludedBodiesHeldBackInVault": ["BECE"],
        "totals": {
            "netNewObjQuestions": len(final_obj),
            "netNewTheoryPracticalQuestions": len(final_theory),
            "totalNetNewWave3": len(final_obj) + len(final_theory),
            "batchFiles": len(batch_manifest),
            "passagesLinked": len(w3_passages),
            "missingPassageRefs": len(needed_pids) - len(w3_passages),
            "quarantinedInvalid": len(invalid_items),
            "fixedDuplicateExtraOptions": stats["fixed_duplicate_extra_options"],
            "withAssets": sum(1 for r in everything if r.get("assets")),
            "yearZero": sum(1 for r in everything if all(a["examYear"] == 0 for a in r["appearances"])),
            "rawNotInExportsCandidates": stats["candidate_not_in_exports"],
            "excludedLegacyQuarantine": stats["excluded_legacy_quarantine"],
            "excludedBeceOnlyHeldBack": stats["excluded_bece_only_held_back"],
            "dedupedOutVsExports": stats["dup_export_same_year_position"] + stats["dup_export_same_stem_year"] + stats["dup_export_near_same_year"],
            "dedupedOutInternal": stats["dup_internal_same_year_position"] + stats["dup_internal_same_stem_year"],
            "eduprepDbSnapshotRows": live_total,
            "dedupedOutVsEduprepDb": live_exact + live_near,
            "dedupedOutVsEduprepDbExactStemYear": live_exact,
            "dedupedOutVsEduprepDbNearSameYear": live_near,
            "keptSameStemDiffYearVsEduprepDb": kept_diff_year_vs_live,
        },
        "subjects": sorted(subjects_summary, key=lambda x: -x["totalNetNew"]),
    }
    with open(f"{OUT_DIR}/manifest.json", "w") as f:
        json.dump(manifest, f, indent=2)

    readme = f"""# Wave 3 Cleaned Export (`{SCHEMA}`)

Built by `scripts/build-wave3-clean.py` on 2026-12-30. Isolated from `vault/`, Wave 1 (`cleaned-export/`) and Wave 2 (`cleaned-export-v2/`).

## What it is

The `71,362` Nigeria-only verified vault questions that were NOT in Wave 1 or Wave 2 were **first filtered against all {len(clean_export_ids):,} already-cleaned questions** (Wave 1 + Wave 2) and the read-only live `eduprep-db` snapshot (`{EDUPREP_LIVE_SNAP}`), then only the genuine net-new survivors were cleaned and exported here. Normalization is Unicode-aware so Arabic and other non-Latin stems remain distinct.

## Scope & Rules

- **Included exam bodies:** `JAMB`, `WAEC`, `NECO`, `POST_UTME` only (same as Wave 2).
- **Held back (still collected in `vault/`):** `BECE` only — {stats['excluded_bece_only_held_back']:,} net-new BECE items not exported here.
- **Excluded already-rejected rows:** {stats['excluded_legacy_quarantine']:,} rows already quarantined in earlier waves (`1,144` Wave 1 broken + `807` Wave 2 broken + `354` Wave 2 invalid; unions overlap) were not re-cleaned.
- **Dedupe vs Wave 1 + Wave 2 clean exports** (same year only; different-year repeats kept):
  - Same `(subjectCode, examBody, examYear, questionNumber)` dropped
  - Same `(normalizedStem, examYear)` dropped
  - Near-duplicate within same year (bigram Jaccard >= 0.85 + identical digit/negation signature) dropped
  - Same stem in a **different year** kept as net-new ({stats['kept_same_stem_diff_year_vs_export']:,} kept vs exports)
- **Dedupe vs live `eduprep-db`** (read-only snapshot of **{live_total:,}** Question rows: {live_categories.get('live_public', 0):,} live public + {live_categories.get('wave1_imported_pool', 0):,} Wave 1 pool + {live_categories.get('rejected', 0):,} rejected + {live_categories.get('live_private_other', 0):,} other private):
  - Exact `(normalizedStem, examYear)` dropped: **{live_exact:,}**
  - Near-duplicate same year (bigram Jaccard >= 0.85 + identical digit/negation signature) dropped: **{live_near:,}**
  - Same stem in a **different year** kept as net-new: **{kept_diff_year_vs_live:,}**
- **Internal Wave 3 dedupe** (richest wins): same year + position and same year + stem collapsed; different-year repeats kept.
- **Gap closure:** {stats['fixed_duplicate_extra_options']} duplicate extra 5th options fixed in place; {len(invalid_items)} invalid items (all surviving source rows were capture-verified in the Nigeria-scope audit).

## Funnel

| Stage | Count |
| --- | ---: |
| Nigeria-only verified vault questions | {stats['nigeria_only_total']:,} |
| Already in Wave 1 or Wave 2 clean exports | {stats['already_in_wave1_or_wave2_clean']:,} |
| **Not in either clean export (raw candidate pool)** | **{stats['candidate_not_in_exports']:,}** |
| — already quarantined in earlier waves | {stats['excluded_legacy_quarantine']:,} |
| — BECE-only (held back) | {stats['excluded_bece_only_held_back']:,} |
| — duplicate of Wave 1/2 export (same year) | {stats['dup_export_same_year_position'] + stats['dup_export_same_stem_year'] + stats['dup_export_near_same_year']:,} |
| — invalid (short stem / bad options) | {len(invalid_items):,} |
| — internal Wave 3 duplicate (same year) | {stats['dup_internal_same_year_position'] + stats['dup_internal_same_stem_year']:,} |
| — already in live `eduprep-db` (same year; exact {live_exact:,} + near {live_near:,}) | {live_exact + live_near:,} |
| **Net-new clean Wave 3 (OBJ + Theory)** | **{stats['final_total_net_new']:,}** |

## Contents

| Path | Count | Description |
| --- | ---: | --- |
| `batches/{{SUBJ}}-batch-{{NNN}}.json` | **{len(final_obj):,}** | Clean OBJ/MCQ questions (`{len(batch_manifest)}` files, `eduprepTaxonomy: null` pending manual labeling). |
| `theory/theory-questions.json` | **{len(final_theory):,}** | Clean Theory & Practical questions, isolated from OBJ batches. |
| `passages.json` | **{len(w3_passages):,}** | Linked comprehension/cloze/literature passages referenced by `passageId`. |
| `dedupe-report.json` | — | Full funnel, legacy quarantine breakdown, body/subject/source counts. |
| `manifest.json` | — | Per-subject OBJ/Theory counts + batch file index. |
"""
    with open(f"{OUT_DIR}/README.md", "w") as f:
        f.write(readme)

    # ------------------------------------------------------------------
    # 10. Update persistent processed-export-ledger.json + PROCESSED_NOTE.md
    # ------------------------------------------------------------------
    ledger_path = "vault/ledger/processed-export-ledger.json"
    ledger = json.load(open(ledger_path))
    ledger["wave3"] = {
        "exportDir": f"{OUT_DIR}/",
        "targetExamBodies": sorted(TARGET_BODIES),
        "rawCandidatesNotInExports": stats["candidate_not_in_exports"],
        "excludedLegacyQuarantine": stats["excluded_legacy_quarantine"],
        "excludedBeceOnlyHeldBack": stats["excluded_bece_only_held_back"],
        "dedupedOutVsWave1And2": stats["dup_export_same_year_position"] + stats["dup_export_same_stem_year"] + stats["dup_export_near_same_year"],
        "dedupedOutInternal": stats["dup_internal_same_year_position"] + stats["dup_internal_same_stem_year"],
        "comparedAgainstLiveEduprepDb": True,
        "eduprepDbSnapshotRows": live_total,
        "eduprepDbSnapshotCategories": dict(live_categories),
        "dedupedOutVsEduprepDb": live_exact + live_near,
        "dedupedOutVsEduprepDbExactStemYear": live_exact,
        "dedupedOutVsEduprepDbNearSameYear": live_near,
        "keptSameStemDiffYearVsEduprepDb": kept_diff_year_vs_live,
        "netNewObjCount": len(final_obj),
        "netNewTheoryPracticalCount": len(final_theory),
        "totalNetNew": len(final_obj) + len(final_theory),
        "fixedDuplicateExtraOptions": stats["fixed_duplicate_extra_options"],
        "manuallyLabeledTaxonomy": False,
    }
    ledger["wave3QueuedIds"] = sorted(r["id"] for r in everything)
    with open(ledger_path, "w") as f:
        json.dump(ledger, f)

    note_path = "vault/ledger/PROCESSED_NOTE.md"
    note = open(note_path).read()
    wave3_note = f"""- **Wave 3 (`cleaned-export-v3/`, {SCHEMA}):**
  - Scope: **`JAMB`, `WAEC`, `NECO`, `POST_UTME` only** (BECE held back).
  - Built from the `{stats['candidate_not_in_exports']:,}` Nigeria-only verified vault questions that were NOT in Wave 1/2 clean exports, filtered first against all `{len(clean_export_ids):,}` Wave 1+2 clean questions, then filtered against the read-only live `eduprep-db` snapshot (`{EDUPREP_LIVE_SNAP}`, {live_total:,} rows: {live_categories.get('live_public', 0):,} public + {live_categories.get('wave1_imported_pool', 0):,} Wave 1 pool + {live_categories.get('rejected', 0):,} rejected + {live_categories.get('live_private_other', 0):,} other private), then cleaned only net-new survivors.
  - Live `eduprep-db` overlap removed: **{live_exact + live_near:,}** same-year duplicates (`{live_exact:,}` exact stem+year + `{live_near:,}` near-duplicate); `{kept_diff_year_vs_live:,}` same-stem different-year rows kept as net-new.
  - **`{len(final_obj):,}`** net-new OBJ questions staged in `{OUT_DIR}/batches/*.json`; **`{len(final_theory):,}`** net-new Theory/Practical in `{OUT_DIR}/theory/theory-questions.json` (pending manual `eduprepTaxonomy` labeling).
  - `{stats['excluded_legacy_quarantine']:,}` already-quarantined Wave 1/2 rows and `{stats['excluded_bece_only_held_back']:,}` BECE-only items excluded."""
    if "Wave 3 (`cleaned-export-v3/`" in note:
        note = re.sub(
            r"- \*\*Wave 3 \(`cleaned-export-v3/`.*?(?=\n\n## Excluded From Export)",
            wave3_note,
            note,
            count=1,
            flags=re.S,
        )
    else:
        note = note.replace(
            "\n## Excluded From Export (Keep Collecting in `vault/`)",
            "\n" + wave3_note + "\n\n## Excluded From Export (Keep Collecting in `vault/`)",
        )
    note = note.replace(
        "1. Skip IDs in `processed-export-ledger.json -> alreadyProcessedIds` and `wave2QueuedIds`.",
        "1. Skip IDs in `processed-export-ledger.json -> alreadyProcessedIds`, `wave2QueuedIds`, and `wave3QueuedIds`.",
    )
    note = note.replace(
        "4. Keep `cleaned-export/` and `cleaned-export-v2/` isolated from `vault/`.",
        "4. Keep `cleaned-export/`, `cleaned-export-v2/` and `cleaned-export-v3/` isolated from `vault/`.",
    )
    with open(note_path, "w") as f:
        f.write(note)

    print(f"\n=== WAVE 3 FINAL FUNNEL ({time.time() - t0:.1f}s) ===")
    for k in [
        "vault_total", "nigeria_only_total", "excluded_non_nigeria_scope",
        "already_in_wave1_or_wave2_clean", "candidate_not_in_exports",
        "excluded_legacy_quarantine", "excluded_bece_only_held_back",
        "dup_export_same_year_position", "dup_export_same_stem_year",
        "dup_export_near_same_year", "kept_same_stem_diff_year_vs_export",
        "invalid_short_stem", "invalid_obj_fewer_than_4_opts",
        "invalid_obj_fewer_than_4_unique_opts", "fixed_duplicate_extra_options",
        "dup_internal_same_year_position", "dup_internal_same_stem_year",
        "dup_eduprep_exact_stem_year", "dup_eduprep_near_same_year",
        "kept_same_stem_diff_year_vs_eduprep",
        "final_net_new_obj", "final_net_new_theory_practical", "final_total_net_new",
    ]:
        print(f"  {k:38s}: {stats.get(k, 0):,}")
    print(f"\nExported -> {OUT_DIR}/ ({len(batch_manifest)} OBJ batch files, {len(final_theory)} Theory, {len(w3_passages)} passages)")
    print("Top Wave 3 subjects:")
    for s in sorted(subjects_summary, key=lambda x: -x["totalNetNew"])[:15]:
        print(f"  {s['subjectCode']:8s}: {s['totalNetNew']:6d} (OBJ={s['objQuestions']}, Th={s['theoryPracticalQuestions']})")


if __name__ == "__main__":
    main()
