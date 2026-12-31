#!/usr/bin/env python3
"""
Validates and applies manually reviewed labels from `cleaned-export-v2/labels/*.jsonl`
onto `cleaned-export-v2/batches/*.json` (OBJ) and
`cleaned-export-v2/theory/theory-questions.json` (THEORY/PRACTICAL), strictly
verifying every (subjectId, topicId, subTopicId) against
`cleaned-export/eduprep-taxonomy-snapshot.json`.

ZERO automated classification — validation & merge only.

Validation includes:
  - every label ID exists in Wave 2 (OBJ or Theory) and appears exactly once
  - subjectId exists, topicId belongs to subjectId, subTopicId belongs to topicId
  - a topic that has subtopics MUST have a non-null subTopicId (null is only
    allowed for legacy topics with zero subtopics, e.g. ENG Vocabulary)
  - a label whose target subject differs from its legacy subjectCode mapping
    must carry a non-BROKEN wrongSubject audit note (manual rehome)
  - non-BROKEN wrongSubject notes are ONLY allowed for true cross-subject
    rehomes; a note on a label that stays in its legacy subject is rejected
  - BROKEN notes must use the canonical `BROKEN: <reason>` prefix
  - any question with a wrongSubject note is surfaced in wrong-subject-flags.json
  - non-BROKEN wrongSubject labels are true cross-subject rehomes, logged in
    rehome-log.json and counted in manifest.totals.crossSubjectRehomed
"""

import glob
import json
import os
import sys
import tempfile
from collections import Counter
from datetime import datetime, timezone

SNAPSHOT_PATH = "cleaned-export/eduprep-taxonomy-snapshot.json"
EXPORT_DIR = "cleaned-export-v2"
MANIFEST_PATH = f"{EXPORT_DIR}/manifest.json"
LABELS_GLOB = f"{EXPORT_DIR}/labels/*.jsonl"
BATCHES_GLOB = f"{EXPORT_DIR}/batches/*.json"
THEORY_PATH = f"{EXPORT_DIR}/theory/theory-questions.json"
FLAGS_PATH = f"{EXPORT_DIR}/wrong-subject-flags.json"
REHOME_LOG_PATH = f"{EXPORT_DIR}/rehome-log.json"

# Wave 2 subject codes -> eduprep-db taxonomy subject slugs (25-subject schema).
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
    "LIT": "literature-in-english",
    "MKT": "commerce",
    "MTH": "mathematics",
    "MUS": "music",
    "PHE": "physical-and-health-education",
    "PHY": "physics",
    "YOR": "yoruba",
}

# Legacy mixed-science ISC and social-science SOC are split by content.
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


def atomic_write_json(path, data, indent=None):
    d = os.path.dirname(path) or "."
    fd, tmp = tempfile.mkstemp(prefix=".tmp-", suffix=".json", dir=d)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=indent, ensure_ascii=False)
            if indent is not None:
                f.write("\n")
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def main():
    os.makedirs(f"{EXPORT_DIR}/labels", exist_ok=True)
    snap = load_json(SNAPSHOT_PATH)
    subj_by_id = {s["id"]: s for s in snap["subjects"]}
    topic_by_id = {t["id"]: t for t in snap["topics"]}
    subtopic_by_id = {st["id"]: st for st in snap["subtopics"]}
    topics_with_subtopics = {st["topicId"] for st in snap["subtopics"]}

    batch_files = sorted(glob.glob(BATCHES_GLOB))
    obj_by_id = {}
    batch_items = {}
    for bpath in batch_files:
        items = load_json(bpath)
        batch_items[bpath] = items
        for q in items:
            qid = q.get("id")
            if qid in obj_by_id:
                raise SystemExit(f"Duplicate OBJ id in Wave 2 batches: {qid}")
            obj_by_id[qid] = q

    theory = load_json(THEORY_PATH)
    theory_qs = theory["questions"] if isinstance(theory, dict) else theory
    theory_by_id = {}
    for q in theory_qs:
        qid = q.get("id")
        if qid in theory_by_id:
            raise SystemExit(f"Duplicate Theory id in Wave 2 theory file: {qid}")
        theory_by_id[qid] = q

    all_questions = dict(obj_by_id)
    for qid, q in theory_by_id.items():
        if qid in all_questions:
            raise SystemExit(f"ID collision between Wave 2 OBJ and Theory: {qid}")
        all_questions[qid] = q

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
                errors.append(f"{fname}:{lineno}: id {qid!r} not in Wave 2 export")
                continue
            if qid in labels_by_id:
                errors.append(f"{fname}:{lineno}: duplicate label for {qid}")
                continue
            if sid not in subj_by_id:
                errors.append(f"{fname}:{lineno}: invalid subjectId {sid!r} ({qid})")
                continue
            ws = rec.get("wrongSubject")
            if ws is not None and not isinstance(ws, str):
                errors.append(f"{fname}:{lineno}: wrongSubject must be a string or null ({qid})")
                continue
            if ws is not None and not ws.strip():
                errors.append(f"{fname}:{lineno}: empty wrongSubject string must be null ({qid})")
                continue
            if ws is not None and ws.lower().startswith("broken"):
                if not ws.startswith("BROKEN: ") or not ws[len("BROKEN: "):].strip():
                    errors.append(
                        f"{fname}:{lineno}: BROKEN note must start with 'BROKEN: ' followed by a reason ({qid})"
                    )
                    continue
            target_slug = subj_by_id[sid]["slug"]
            allowed_slugs = allowed_slugs_for_code(all_questions[qid].get("subjectCode"))
            if allowed_slugs is None:
                errors.append(
                    f"{fname}:{lineno}: unknown legacy subjectCode "
                    f"{all_questions[qid].get('subjectCode')!r} ({qid})"
                )
                continue
            is_broken = bool(ws and ws.startswith("BROKEN: "))
            if target_slug not in allowed_slugs:
                if not ws or is_broken:
                    errors.append(
                        f"{fname}:{lineno}: silent wrong-subject placement: subjectId {sid} "
                        f"({target_slug}) does not match {all_questions[qid].get('subjectCode')} "
                        f"expected slug(s) {sorted(allowed_slugs)} and no manual wrongSubject audit note ({qid})"
                    )
                    continue
            elif ws and not is_broken:
                errors.append(
                    f"{fname}:{lineno}: same-subject non-BROKEN wrongSubject note is not allowed: "
                    f"target slug {target_slug!r} is already inside legacy subjectCode "
                    f"{all_questions[qid].get('subjectCode')} allowed slugs {sorted(allowed_slugs)}; "
                    f"rehome to the correct subject, or use null / a 'BROKEN: <reason>' note ({qid})"
                )
                continue
            if tid not in topic_by_id or topic_by_id[tid]["subjectId"] != sid:
                errors.append(f"{fname}:{lineno}: topicId {tid} does not belong to subjectId {sid} ({qid})")
                continue
            if stid is None:
                if tid in topics_with_subtopics:
                    errors.append(
                        f"{fname}:{lineno}: subTopicId is null but topicId {tid} "
                        f"({topic_by_id[tid]['title']!r}) has subtopics ({qid})"
                    )
                    continue
            elif stid not in subtopic_by_id or subtopic_by_id[stid]["topicId"] != tid:
                errors.append(f"{fname}:{lineno}: subTopicId {stid} does not belong to topicId {tid} ({qid})")
                continue
            labels_by_id[qid] = rec

    if errors:
        print(f"[ApplyManualLabelsV2] VALIDATION FAILED with {len(errors)} error(s):", file=sys.stderr)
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

    labeled_obj = set()
    labeled_theory = set()

    # Apply OBJ labels; rewrite changed batch files atomically.
    for bpath in batch_files:
        items = batch_items[bpath]
        changed = False
        for q in items:
            rec = labels_by_id.get(q.get("id"))
            if rec:
                new_tax = tax_for(rec)
                if q.get("eduprepTaxonomy") != new_tax:
                    q["eduprepTaxonomy"] = new_tax
                    changed = True
                labeled_obj.add(q["id"])
            elif q.get("eduprepTaxonomy") is not None:
                q["eduprepTaxonomy"] = None
                changed = True
        if changed:
            atomic_write_json(bpath, items)

    # Apply Theory/PRACTICAL labels.
    theory_changed = False
    for q in theory_qs:
        qid = q.get("id")
        rec = labels_by_id.get(qid)
        if rec:
            new_tax = tax_for(rec)
            if q.get("eduprepTaxonomy") != new_tax:
                q["eduprepTaxonomy"] = new_tax
                theory_changed = True
            labeled_theory.add(qid)
        elif q.get("eduprepTaxonomy") is not None:
            q["eduprepTaxonomy"] = None
            theory_changed = True
    if theory_changed:
        atomic_write_json(THEORY_PATH, theory)

    # Surface every wrongSubject/BROKEN note as an audit flag.
    wrong_subject_flags = []
    rehome_log = []
    cross_subject_rehomed = 0
    for qid, rec in labels_by_id.items():
        ws = rec.get("wrongSubject")
        if not ws:
            continue
        q = all_questions[qid]
        wrong_subject_flags.append({
            "id": qid,
            "currentSubjectCode": q.get("subjectCode"),
            "paperType": q.get("paperType"),
            "wrongSubject": ws,
            "stemPreview": (q.get("stemMd") or "")[:140],
        })
        if ws.startswith("BROKEN: "):
            continue
        s_obj = subj_by_id[rec["subjectId"]]
        t_obj = topic_by_id[rec["topicId"]]
        st_obj = subtopic_by_id[rec["subTopicId"]] if rec.get("subTopicId") else None
        # Validation above guarantees every non-BROKEN note is a true
        # cross-subject rehome (target slug outside the legacy allowed slugs).
        cross_subject_rehomed += 1
        rehome_log.append({
            "id": qid,
            "currentSubjectCode": q.get("subjectCode"),
            "targetSubjectId": s_obj["id"] if s_obj else None,
            "targetSubjectName": s_obj["name"] if s_obj else None,
            "targetSubjectSlug": s_obj["slug"] if s_obj else None,
            "targetTopicId": t_obj["id"] if t_obj else None,
            "targetTopicTitle": t_obj["title"] if t_obj else None,
            "targetSubTopicId": st_obj["id"] if st_obj else None,
            "targetSubTopicTitle": st_obj["title"] if st_obj else None,
            "note": ws,
            "stemPreview": (q.get("stemMd") or "")[:140],
        })
    wrong_subject_flags.sort(key=lambda x: (x["currentSubjectCode"] or "", x["id"]))
    rehome_log.sort(key=lambda x: x["id"])

    labeled_obj_by_subj = Counter(all_questions[qid].get("subjectCode") for qid in labeled_obj)
    labeled_theory_by_subj = Counter(all_questions[qid].get("subjectCode") for qid in labeled_theory)
    obj_by_subj = Counter(q.get("subjectCode") for q in obj_by_id.values())
    theory_by_subj = Counter(q.get("subjectCode") for q in theory_by_id.values())

    manifest = load_json(MANIFEST_PATH)
    manifest["updatedAt"] = datetime.now(timezone.utc).isoformat()
    totals = manifest["totals"]
    totals["manuallyLabeledObj"] = len(labeled_obj)
    totals["remainingToLabelObj"] = len(obj_by_id) - len(labeled_obj)
    totals["manuallyLabeledTheoryPractical"] = len(labeled_theory)
    totals["remainingToLabelTheoryPractical"] = len(theory_by_id) - len(labeled_theory)
    totals["manuallyLabeledTotal"] = len(labeled_obj) + len(labeled_theory)
    totals["remainingToLabelTotal"] = (
        len(obj_by_id) - len(labeled_obj) + len(theory_by_id) - len(labeled_theory)
    )
    totals["wrongSubjectFlags"] = len(wrong_subject_flags)
    totals["crossSubjectRehomed"] = cross_subject_rehomed
    for s in manifest["subjects"]:
        code = s["subjectCode"]
        s["manuallyLabeledObj"] = labeled_obj_by_subj.get(code, 0)
        s["remainingToLabelObj"] = obj_by_subj.get(code, 0) - s["manuallyLabeledObj"]
        s["manuallyLabeledTheoryPractical"] = labeled_theory_by_subj.get(code, 0)
        s["remainingToLabelTheoryPractical"] = theory_by_subj.get(code, 0) - s["manuallyLabeledTheoryPractical"]
        s["manuallyLabeledTotal"] = s["manuallyLabeledObj"] + s["manuallyLabeledTheoryPractical"]
        s["remainingToLabelTotal"] = s["remainingToLabelObj"] + s["remainingToLabelTheoryPractical"]

    atomic_write_json(MANIFEST_PATH, manifest, indent=2)
    atomic_write_json(FLAGS_PATH, wrong_subject_flags, indent=2)
    atomic_write_json(REHOME_LOG_PATH, rehome_log, indent=2)

    print(
        f"[ApplyManualLabelsV2] Validated {len(labels_by_id):,}/{len(all_questions):,} manual labels "
        f"(OBJ {len(labeled_obj):,}/{len(obj_by_id):,}, Theory {len(labeled_theory):,}/{len(theory_by_id):,}); "
        f"{len(wrong_subject_flags)} flags ({len(wrong_subject_flags) - sum(1 for f in wrong_subject_flags if f['wrongSubject'].lower().startswith('broken'))} non-BROKEN), "
        f"{cross_subject_rehomed} cross-subject rehomes logged from {len(label_files)} label file(s)."
    )


if __name__ == "__main__":
    main()
