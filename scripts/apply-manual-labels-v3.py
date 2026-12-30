#!/usr/bin/env python3
"""
Validate and apply manually reviewed taxonomy labels from
`cleaned-export-v3/labels/*.jsonl` onto the Wave 3 OBJ batches AND theory file.

ZERO automated classification — this only validates and merges human/agent
manual labels against `cleaned-export/eduprep-taxonomy-snapshot.json`.

Validation includes:
  - every label ID exists in Wave 3 and appears exactly once across label files
  - subjectId belongs to the Wave 3 subjectCode mapping
  - topicId belongs to subjectId and subTopicId belongs to topicId
  - any question with a wrongSubject note is surfaced in wrong-subject-flags.json
"""
import glob
import json
import os
import sys
from collections import Counter
from datetime import datetime, timezone

SNAPSHOT_PATH = "cleaned-export/eduprep-taxonomy-snapshot.json"
EXPORT_DIR = "cleaned-export-v3"
MANIFEST_PATH = f"{EXPORT_DIR}/manifest.json"
LABELS_GLOB = f"{EXPORT_DIR}/labels/*.jsonl"
BATCHES_GLOB = f"{EXPORT_DIR}/batches/*.json"
THEORY_PATH = f"{EXPORT_DIR}/theory/theory-questions.json"
FLAGS_PATH = f"{EXPORT_DIR}/wrong-subject-flags.json"

# Wave 3 subject codes -> eduprep-db taxonomy subject slugs (25-subject schema).
SUBJECT_SLUG_BY_CODE = {
    "ACC": "principles-of-accounts",
    "AGR": "agricultural-science",
    "ARB": "arabic",
    "ART": "art",
    "BIO": "biology",
    "CHM": "chemistry",
    "CIV": "government",
    "COM": "commerce",
    "CRS": "christian-religious-studies",
    "CSC": "computer-studies",
    "DPR": "computer-studies",
    "ECO": "economics",
    "ENG": "use-of-english",
    "FDN": "home-economics",
    "FRE": "french",
    "FUR_MTH": "mathematics",
    "GEO": "geography",
    "GOV": "government",
    "HAU": "hausa",
    "HIS": "history",
    "HMG": "home-economics",
    "IGB": "igbo",
    "IRS": "islamic-studies",
    "ISC": "biology",
    "LIT": "literature-in-english",
    "MKT": "commerce",
    "MTH": "mathematics",
    "MUS": "music",
    "PHE": "physical-and-health-education",
    "PHY": "physics",
    "SOC": "economics",
    "YOR": "yoruba",
}

# Legacy mixed-science code ISC and legacy social-science code SOC are split
# by content across the eduprep-db taxonomy subjects below. Every other code
# maps to exactly one taxonomy subject.
MULTI_SUBJECT_SLUGS_BY_CODE = {
    "ISC": {"biology", "chemistry", "physics"},
    "SOC": {"economics", "geography", "government", "history"},
}


def allowed_slugs_for_code(code):
    code = (code or "").upper()
    if code in MULTI_SUBJECT_SLUGS_BY_CODE:
        return MULTI_SUBJECT_SLUGS_BY_CODE[code]
    slug = SUBJECT_SLUG_BY_CODE.get(code)
    return {slug} if slug else None


def load_json(path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def main():
    os.makedirs(f"{EXPORT_DIR}/labels", exist_ok=True)
    snap = load_json(SNAPSHOT_PATH)
    subj_by_id = {s["id"]: s for s in snap["subjects"]}
    subj_by_slug = {s["slug"]: s for s in snap["subjects"]}
    topic_by_id = {t["id"]: t for t in snap["topics"]}
    subtopic_by_id = {st["id"]: st for st in snap["subtopics"]}

    batch_files = sorted(glob.glob(BATCHES_GLOB))
    obj_by_id = {}
    for bpath in batch_files:
        for q in load_json(bpath):
            if q["id"] in obj_by_id:
                raise SystemExit(f"Duplicate OBJ id in Wave 3 batches: {q['id']}")
            obj_by_id[q["id"]] = (bpath, q)
    theory = load_json(THEORY_PATH)
    theory_qs = theory["questions"] if isinstance(theory, dict) else theory
    theory_by_id = {q["id"]: q for q in theory_qs}
    all_questions = {**{qid: q for qid, (_p, q) in obj_by_id.items()}, **theory_by_id}
    if len(all_questions) != len(obj_by_id) + len(theory_by_id):
        raise SystemExit("ID collision between Wave 3 OBJ and Theory")

    labels_by_id = {}
    errors = []
    label_files = sorted(glob.glob(LABELS_GLOB))
    for lpath in label_files:
        fname = os.path.basename(lpath)
        for lineno, line in enumerate(open(lpath, encoding="utf-8"), 1):
            if not line.strip():
                continue
            try:
                rec = json.loads(line)
            except Exception as e:
                errors.append(f"{fname}:{lineno}: invalid JSON ({e})")
                continue
            qid = rec.get("id")
            sid = rec.get("subjectId")
            tid = rec.get("topicId")
            stid = rec.get("subTopicId")
            if qid not in all_questions:
                errors.append(f"{fname}:{lineno}: id {qid!r} not in Wave 3 export")
                continue
            if qid in labels_by_id:
                errors.append(f"{fname}:{lineno}: duplicate label for {qid}")
                continue
            if sid not in subj_by_id:
                errors.append(f"{fname}:{lineno}: invalid subjectId {sid!r} ({qid})")
                continue
            allowed_slugs = allowed_slugs_for_code(all_questions[qid].get("subjectCode"))
            if allowed_slugs and subj_by_id[sid]["slug"] not in allowed_slugs:
                errors.append(
                    f"{fname}:{lineno}: subjectId {sid} ({subj_by_id[sid]['slug']}) does not match "
                    f"{all_questions[qid].get('subjectCode')} expected slug(s) {sorted(allowed_slugs)} ({qid})"
                )
                continue
            if tid not in topic_by_id or topic_by_id[tid]["subjectId"] != sid:
                errors.append(f"{fname}:{lineno}: topicId {tid!r} does not belong to subjectId {sid} ({qid})")
                continue
            if stid is not None:
                if stid not in subtopic_by_id or subtopic_by_id[stid]["topicId"] != tid:
                    errors.append(f"{fname}:{lineno}: subTopicId {stid!r} does not belong to topicId {tid} ({qid})")
                    continue
            ws = rec.get("wrongSubject")
            if ws is not None and not isinstance(ws, str):
                errors.append(f"{fname}:{lineno}: wrongSubject must be a string or null ({qid})")
                continue
            labels_by_id[qid] = rec

    if errors:
        print(f"[ApplyManualLabelsV3] VALIDATION FAILED with {len(errors)} error(s):", file=sys.stderr)
        for e in errors[:30]:
            print("  -", e, file=sys.stderr)
        sys.exit(1)

    def tax_for(rec):
        s_obj = subj_by_id[rec["subjectId"]]
        t_obj = topic_by_id[rec["topicId"]]
        st_obj = subtopic_by_id.get(rec["subTopicId"]) if rec.get("subTopicId") else None
        return {
            "subjectId": s_obj["id"],
            "subjectName": s_obj["name"],
            "subjectSlug": s_obj["slug"],
            "topicId": t_obj["id"],
            "topicTitle": t_obj["title"],
            "topicSlug": t_obj["slug"],
            "subTopicId": st_obj["id"] if st_obj else None,
            "subTopicTitle": st_obj["title"] if st_obj else None,
            "matchMethod": "manual_review",
            "wrongSubject": rec.get("wrongSubject") or None,
        }

    wrong_subject_flags = []
    labeled_obj = set()
    labeled_theory = set()

    # Apply OBJ labels
    for qid, (bpath, q) in obj_by_id.items():
        rec = labels_by_id.get(qid)
        if rec:
            new_tax = tax_for(rec)
            if q.get("eduprepTaxonomy") != new_tax:
                q["eduprepTaxonomy"] = new_tax
            labeled_obj.add(qid)
        elif q.get("eduprepTaxonomy") is not None:
            if q["eduprepTaxonomy"].get("matchMethod") != "manual_review":
                q["eduprepTaxonomy"] = None

    # Write OBJ batches only when content actually changed
    # (load each batch once and rewrite if needed)
    for bpath in batch_files:
        items = load_json(bpath)
        changed = False
        for q in items:
            rec = labels_by_id.get(q["id"])
            if rec:
                new_tax = tax_for(rec)
                if q.get("eduprepTaxonomy") != new_tax:
                    q["eduprepTaxonomy"] = new_tax
                    changed = True
            elif q.get("eduprepTaxonomy") is not None and q["eduprepTaxonomy"].get("matchMethod") != "manual_review":
                q["eduprepTaxonomy"] = None
                changed = True
        if changed:
            with open(bpath, "w", encoding="utf-8") as f:
                json.dump(items, f, ensure_ascii=False)

    # Apply theory labels
    theory_changed = False
    for q in theory_qs:
        qid = q["id"]
        rec = labels_by_id.get(qid)
        if rec:
            new_tax = tax_for(rec)
            if q.get("eduprepTaxonomy") != new_tax:
                q["eduprepTaxonomy"] = new_tax
                theory_changed = True
            labeled_theory.add(qid)
        elif q.get("eduprepTaxonomy") is not None and q["eduprepTaxonomy"].get("matchMethod") != "manual_review":
            q["eduprepTaxonomy"] = None
            theory_changed = True
    if theory_changed:
        with open(THEORY_PATH, "w", encoding="utf-8") as f:
            json.dump(theory, f, ensure_ascii=False)

    # Surface flags for all labeled questions
    for qid, rec in labels_by_id.items():
        if rec.get("wrongSubject"):
            q = all_questions[qid]
            wrong_subject_flags.append({
                "id": qid,
                "currentSubjectCode": q.get("subjectCode"),
                "paperType": q.get("paperType"),
                "wrongSubject": rec["wrongSubject"],
                "stemPreview": (q.get("stemMd") or "")[:140],
            })
    wrong_subject_flags.sort(key=lambda x: (x["currentSubjectCode"] or "", x["id"]))

    labeled_obj_by_subj = Counter(all_questions[qid].get("subjectCode") for qid in labeled_obj)
    labeled_theory_by_subj = Counter(all_questions[qid].get("subjectCode") for qid in labeled_theory)
    obj_by_subj = Counter(q.get("subjectCode") for _p, q in obj_by_id.values())
    theory_by_subj = Counter(q.get("subjectCode") for q in theory_qs)

    manifest = load_json(MANIFEST_PATH)
    manifest["updatedAt"] = datetime.now(timezone.utc).isoformat()
    totals = manifest["totals"]
    totals["manuallyLabeledObj"] = len(labeled_obj)
    totals["remainingToLabelObj"] = len(obj_by_id) - len(labeled_obj)
    totals["manuallyLabeledTheoryPractical"] = len(labeled_theory)
    totals["remainingToLabelTheoryPractical"] = len(theory_by_id) - len(labeled_theory)
    totals["manuallyLabeledTotal"] = len(labeled_obj) + len(labeled_theory)
    totals["remainingToLabelTotal"] = len(all_questions) - len(labeled_obj) - len(labeled_theory)
    totals["wrongSubjectFlags"] = len(wrong_subject_flags)
    for s in manifest["subjects"]:
        code = s["subjectCode"]
        s["manuallyLabeledObj"] = labeled_obj_by_subj.get(code, 0)
        s["remainingToLabelObj"] = obj_by_subj.get(code, 0) - s["manuallyLabeledObj"]
        s["manuallyLabeledTheoryPractical"] = labeled_theory_by_subj.get(code, 0)
        s["remainingToLabelTheoryPractical"] = theory_by_subj.get(code, 0) - s["manuallyLabeledTheoryPractical"]
        s["manuallyLabeledTotal"] = s["manuallyLabeledObj"] + s["manuallyLabeledTheoryPractical"]
        s["remainingToLabelTotal"] = s["remainingToLabelObj"] + s["remainingToLabelTheoryPractical"]

    with open(MANIFEST_PATH, "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=2, ensure_ascii=False)
        f.write("\n")
    with open(FLAGS_PATH, "w", encoding="utf-8") as f:
        json.dump(wrong_subject_flags, f, indent=2, ensure_ascii=False)
        f.write("\n")

    print(
        f"[ApplyManualLabelsV3] Validated {len(labels_by_id):,}/{len(all_questions):,} labels "
        f"(OBJ {len(labeled_obj):,}/{len(obj_by_id):,}, Theory {len(labeled_theory):,}/{len(theory_by_id):,}); "
        f"{len(wrong_subject_flags)} wrong-subject/broken flags from {len(label_files)} label file(s)."
    )


if __name__ == "__main__":
    main()
