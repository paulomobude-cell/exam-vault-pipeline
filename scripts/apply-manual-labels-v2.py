#!/usr/bin/env python3
"""
Validates and applies manually reviewed labels from `cleaned-export-v2/labels/*.jsonl`
onto `cleaned-export-v2/batches/*.json`, strictly verifying every (subjectId, topicId, subTopicId)
against `cleaned-export/eduprep-taxonomy-snapshot.json`.

ZERO automated classification — validation & merge only.
"""

import glob
import json
import os
import sys
from collections import Counter
from datetime import datetime, timezone

SNAPSHOT_PATH = "cleaned-export/eduprep-taxonomy-snapshot.json"
EXPORT_DIR = "cleaned-export-v2"
MANIFEST_PATH = f"{EXPORT_DIR}/manifest.json"
LABELS_GLOB = f"{EXPORT_DIR}/labels/*.jsonl"
BATCHES_GLOB = f"{EXPORT_DIR}/batches/*.json"
FLAGS_PATH = f"{EXPORT_DIR}/wrong-subject-flags.json"


def main():
    os.makedirs(f"{EXPORT_DIR}/labels", exist_ok=True)
    snap = json.load(open(SNAPSHOT_PATH))
    subj_by_id = {s["id"]: s for s in snap["subjects"]}
    topic_by_id = {t["id"]: t for t in snap["topics"]}
    subtopic_by_id = {st["id"]: st for st in snap["subtopics"]}

    labels_by_id = {}
    errors = []
    wrong_subject_flags = []

    for lpath in sorted(glob.glob(LABELS_GLOB)):
        fname = os.path.basename(lpath)
        for lineno, line in enumerate(open(lpath), 1):
            t = line.strip()
            if not t:
                continue
            try:
                rec = json.loads(t)
            except Exception as e:
                errors.append(f"{fname}:{lineno}: invalid JSON ({e})")
                continue

            qid = rec.get("id")
            sid = rec.get("subjectId")
            tid = rec.get("topicId")
            stid = rec.get("subTopicId")

            if not qid or sid not in subj_by_id:
                errors.append(f"{fname}:{lineno}: invalid id/subjectId ({qid}, {sid})")
                continue
            if tid not in topic_by_id or topic_by_id[tid]["subjectId"] != sid:
                errors.append(f"{fname}:{lineno}: topicId {tid} does not belong to subjectId {sid}")
                continue
            if stid is not None:
                if stid not in subtopic_by_id or subtopic_by_id[stid]["topicId"] != tid:
                    errors.append(f"{fname}:{lineno}: subTopicId {stid} does not belong to topicId {tid}")
                    continue

            labels_by_id[qid] = rec

    if errors:
        print(f"[ApplyManualLabelsV2] VALIDATION FAILED with {len(errors)} error(s):", file=sys.stderr)
        for e in errors[:20]:
            print("  -", e, file=sys.stderr)
        sys.exit(1)

    total_labeled = 0
    total_questions = 0
    labeled_by_subj = Counter()

    for bpath in sorted(glob.glob(BATCHES_GLOB)):
        items = json.load(open(bpath))
        modified = False
        for q in items:
            total_questions += 1
            rec = labels_by_id.get(q["id"])
            if rec:
                s_obj = subj_by_id[rec["subjectId"]]
                t_obj = topic_by_id[rec["topicId"]]
                st_obj = subtopic_by_id.get(rec["subTopicId"]) if rec.get("subTopicId") else None
                ws = rec.get("wrongSubject") or None
                new_tax = {
                    "subjectId": s_obj["id"],
                    "subjectName": s_obj["name"],
                    "subjectSlug": s_obj["slug"],
                    "topicId": t_obj["id"],
                    "topicTitle": t_obj["title"],
                    "topicSlug": t_obj["slug"],
                    "subTopicId": st_obj["id"] if st_obj else None,
                    "subTopicTitle": st_obj["title"] if st_obj else None,
                    "matchMethod": "manual_review",
                    "wrongSubject": ws,
                }
                if q.get("eduprepTaxonomy") != new_tax:
                    q["eduprepTaxonomy"] = new_tax
                    modified = True
                if ws:
                    wrong_subject_flags.append({
                        "id": q["id"],
                        "currentSubjectCode": q["subjectCode"],
                        "wrongSubject": ws,
                        "stemPreview": (q.get("stemMd") or "")[:140],
                    })
                total_labeled += 1
                labeled_by_subj[q["subjectCode"]] += 1
            elif q.get("eduprepTaxonomy") is not None:
                if q["eduprepTaxonomy"].get("matchMethod") != "manual_review":
                    q["eduprepTaxonomy"] = None
                    modified = True
                else:
                    total_labeled += 1
                    labeled_by_subj[q["subjectCode"]] += 1

        if modified:
            with open(bpath, "w", encoding="utf-8") as out:
                json.dump(items, out, ensure_ascii=False)

    manifest = json.load(open(MANIFEST_PATH))
    manifest["updatedAt"] = datetime.now(timezone.utc).isoformat()
    manifest["totals"]["manuallyLabeledObj"] = total_labeled
    manifest["totals"]["remainingToLabelObj"] = total_questions - total_labeled
    manifest["totals"]["wrongSubjectFlags"] = len(wrong_subject_flags)
    for s in manifest["subjects"]:
        s["manuallyLabeledObj"] = labeled_by_subj.get(s["subjectCode"], 0)
        s["remainingToLabelObj"] = s["objQuestions"] - s["manuallyLabeledObj"]

    with open(MANIFEST_PATH, "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=2, ensure_ascii=False)
        f.write("\n")

    with open(FLAGS_PATH, "w", encoding="utf-8") as f:
        json.dump(wrong_subject_flags, f, indent=2, ensure_ascii=False)
        f.write("\n")

    print(
        f"[ApplyManualLabelsV2] Validated & applied {total_labeled:,}/{total_questions:,} manual OBJ labels "
        f"({len(wrong_subject_flags)} flags). Labeled subjects: "
        + ", ".join(
            f"{s['subjectCode']}({s['manuallyLabeledObj']}/{s['objQuestions']})"
            for s in manifest["subjects"]
            if s.get("manuallyLabeledObj", 0) > 0
        )
    )


if __name__ == "__main__":
    main()
