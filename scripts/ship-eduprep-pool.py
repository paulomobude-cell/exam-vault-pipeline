#!/usr/bin/env python3
"""
Safely ships clean OBJ/MCQ net-new questions from cleaned-export/batches/*.json
into Cloudflare D1 eduprep-db as NON-LIVE, UNREVIEWED, UNANSWERED pool rows:
  - isPublic = 0
  - reviewedAt = NULL
  - rejectReason = NULL
  - explanationHtml = NULL
  - examId = NULL
  - QuestionOption.isCorrect = 0
  - QuestionTag.tag = 'pool:needs-answer'
  - INSERT OR IGNORE (never overwrites existing live or rejected rows)
  - Tracks shipped IDs in cleaned-export/eduprep-import-ledger.json
"""
import argparse
import glob
import hashlib
import html
import json
import os
import re
import sys
import urllib.request
from collections import Counter

ACCOUNT_ID = "5b554ada716805addad5f0038adca553"
DATABASE_ID = "35d298f7-b712-4c48-89fc-cf7cf7e94459"
D1_URL = f"https://api.cloudflare.com/client/v4/accounts/{ACCOUNT_ID}/d1/database/{DATABASE_ID}/query"
LEDGER_PATH = "cleaned-export/eduprep-import-ledger.json"


def sql_str(val):
    if val is None:
        return "NULL"
    s = str(val).replace("\x00", "")
    return "'" + s.replace("'", "''") + "'"


def normalize_stem(s):
    s = re.sub(r"\s+", " ", (s or "").strip().lower())
    return s


def md_to_html(text):
    if not text:
        return ""
    esc = html.escape(str(text).strip())
    # Simple safe markdown bold/italic/underline preservation
    esc = re.sub(r"\*\*(.+?)\*\*", r"<strong>\1</strong>", esc)
    paras = [p.strip().replace("\n", "<br/>") for p in re.split(r"\n{2,}", esc) if p.strip()]
    return "".join(f"<p>{p}</p>" for p in paras) if paras else f"<p>{esc}</p>"


def map_difficulty(val):
    if val in (1, "1", "easy"):
        return "easy"
    if val in (3, "3", "hard"):
        return "hard"
    return "medium"


def d1_query(sql, token):
    req = urllib.request.Request(
        D1_URL,
        data=json.dumps({"sql": sql}).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=60) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    if not data.get("success"):
        raise RuntimeError(f"D1 error: {data.get('errors')}")
    return data["result"]


def load_passages():
    raw = json.load(open("cleaned-export/passages.json"))
    if isinstance(raw, list):
        return {p["id"]: p for p in raw}
    return raw


def load_ledger():
    if os.path.exists(LEDGER_PATH):
        return json.load(open(LEDGER_PATH))
    return {"tag": "pool:needs-answer", "shippedIds": [], "batches": []}


def save_ledger(ledger):
    with open(LEDGER_PATH, "w") as f:
        json.dump(ledger, f, indent=2)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--limit", type=int, default=5000)
    parser.add_argument("--chunk-size", type=int, default=40)
    parser.add_argument("--tag", default="pool:needs-answer")
    parser.add_argument("--skip-assets", action="store_true", default=True)
    parser.add_argument("--include-assets", action="store_true", default=False)
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--label", default="batch-001-5k")
    args = parser.parse_args()

    skip_assets = not args.include_assets

    snap = json.load(open("cleaned-export/eduprep-taxonomy-snapshot.json"))
    subj_map = {s["id"]: s for s in snap["subjects"]}
    topic_map = {t["id"]: t for t in snap["topics"]}
    sub_map = {st["id"]: st for st in snap["subtopics"]}
    passages = load_passages()
    ledger = load_ledger()
    already_shipped = set(ledger.get("shippedIds", []))

    candidates = []
    skipped_theory = 0
    skipped_assets = 0
    skipped_shipped = 0
    skipped_bad_tax = 0
    skipped_no_opts = 0

    for bf in sorted(glob.glob("cleaned-export/batches/*.json")):
        for q in json.load(open(bf)):
            qid = q["id"]
            if qid in already_shipped:
                skipped_shipped += 1
                continue
            if q.get("paperType") == "THEORY":
                skipped_theory += 1
                continue
            if skip_assets and q.get("assets"):
                skipped_assets += 1
                continue
            opts = q.get("options") or []
            if len(opts) < 2:
                skipped_no_opts += 1
                continue
            tax = q.get("eduprepTaxonomy") or {}
            sid, tid, stid = tax.get("subjectId"), tax.get("topicId"), tax.get("subTopicId")
            if sid not in subj_map or tid not in topic_map or stid not in sub_map:
                skipped_bad_tax += 1
                continue
            if topic_map[tid]["subjectId"] != sid or sub_map[stid]["topicId"] != tid:
                skipped_bad_tax += 1
                continue
            candidates.append(q)

    print(
        f"Pool scan: {len(candidates)} eligible OBJ | "
        f"skipped: theory={skipped_theory}, assets={skipped_assets}, "
        f"already_shipped={skipped_shipped}, bad_tax={skipped_bad_tax}, no_opts={skipped_no_opts}"
    )

    selected = candidates[: args.limit]
    subj_dist = Counter(q["subjectCode"] for q in selected)
    print(f"Selected {len(selected)} questions for '{args.label}' (tag={args.tag})")
    print("Subject breakdown:", dict(subj_dist.most_common()))

    if args.dry_run:
        if selected:
            q0 = selected[0]
            print("\nSample row[0]:", q0["id"], q0["subjectCode"], q0["eduprepTaxonomy"])
            print("  stemMd:", (q0.get("stemMd") or "")[:140])
            print("  options:", [(o.get("key"), (o.get("textMd") or "")[:40]) for o in q0.get("options", [])])
        return

    token = os.environ.get("CLOUDFLARE_API_TOKEN")
    if not token:
        print("ERROR: CLOUDFLARE_API_TOKEN not set", file=sys.stderr)
        sys.exit(1)

    total_sent = 0
    total_inserted_q = 0
    total_inserted_o = 0
    total_inserted_t = 0
    shipped_ids_now = []

    for i in range(0, len(selected), args.chunk_size):
        chunk = selected[i : i + args.chunk_size]
        stmts = []
        chunk_qids = []

        for q in chunk:
            canon_id = q["id"]
            stem_raw = q.get("stemMd") or ""
            instr_raw = q.get("sectionInstruction") or ""
            pid = q.get("passageId")
            parts_html = []
            if pid and pid in passages:
                p_text = passages[pid].get("textMd") or passages[pid].get("contentMd") or passages[pid].get("text") or ""
                if p_text:
                    parts_html.append(md_to_html(p_text))
            if instr_raw:
                parts_html.append(f"<p><em>{html.escape(instr_raw.strip())}</em></p>")
            parts_html.append(md_to_html(stem_raw))
            q_html = "".join(parts_html)

            # Deterministic 10-char hex hash matching eduprep-db contentKey format
            opt_sig = "|".join(normalize_stem(o.get("textMd") or "") for o in (q.get("options") or []))
            ckey = hashlib.sha256(
                f"{normalize_stem(instr_raw)}|{normalize_stem(stem_raw)}|{opt_sig}".encode("utf-8")
            ).hexdigest()[:10]
            # Distinct prefix so exam-vault rows are instantly recognizable
            db_qid = f"ev_{hashlib.sha256(canon_id.encode('utf-8')).hexdigest()[:12]}"

            tax = q["eduprepTaxonomy"]
            sid, tid, stid = tax["subjectId"], tax["topicId"], tax["subTopicId"]
            diff = map_difficulty(q.get("difficulty"))
            apps = q.get("appearances") or []
            exam_body = apps[0].get("examBody") if apps else None
            year_val = apps[0].get("examYear") if apps else None
            if not year_val or year_val == 0:
                year_sql = "NULL"
            else:
                year_sql = str(int(year_val))

            source_url = f"exam-vault:{canon_id}"

            stmts.append(
                "INSERT OR IGNORE INTO Question "
                "(id, examId, subjectId, topicId, subTopicId, institutionId, questionHtml, imageUrl, "
                "type, difficulty, marks, explanationHtml, yearAppeared, isDiagnostic, "
                "examBody, isPublic, contentKey, sourceUrl, diagramSvg, reviewedAt, rejectReason, teacherNote) "
                f"VALUES ({sql_str(db_qid)}, NULL, {sql_str(sid)}, {sql_str(tid)}, {sql_str(stid)}, NULL, "
                f"{sql_str(q_html)}, NULL, 'MCQ', {sql_str(diff)}, 1, NULL, {year_sql}, 0, "
                f"{sql_str(exam_body)}, 0, {sql_str(ckey)}, {sql_str(source_url)}, NULL, NULL, NULL, NULL);"
            )

            for idx, opt in enumerate(q.get("options") or []):
                label = str(opt.get("key") or chr(65 + idx)).strip()[:4]
                otext = str(opt.get("textMd") or "").strip()
                oid = f"evo_{hashlib.sha256(f'{db_qid}:{idx}:{label}'.encode('utf-8')).hexdigest()[:14]}"
                stmts.append(
                    "INSERT OR IGNORE INTO QuestionOption (id, questionId, label, text, isCorrect) "
                    f"SELECT {sql_str(oid)}, {sql_str(db_qid)}, {sql_str(label)}, {sql_str(otext)}, 0 "
                    f"WHERE EXISTS (SELECT 1 FROM Question WHERE id = {sql_str(db_qid)});"
                )

            tid_row = f"evt_{hashlib.sha256(f'{db_qid}:{args.tag}'.encode('utf-8')).hexdigest()[:14]}"
            stmts.append(
                "INSERT OR IGNORE INTO QuestionTag (id, questionId, tag) "
                f"SELECT {sql_str(tid_row)}, {sql_str(db_qid)}, {sql_str(args.tag)} "
                f"WHERE EXISTS (SELECT 1 FROM Question WHERE id = {sql_str(db_qid)});"
            )
            chunk_qids.append(canon_id)

        sql_batch = "\n".join(stmts)
        res = d1_query(sql_batch, token)
        # Count rows inserted (changes) for Question / Option / Tag
        q_chg = 0
        o_chg = 0
        t_chg = 0
        for s_txt, r_obj in zip(stmts, res):
            ch = (r_obj.get("meta") or {}).get("changes", 0)
            if s_txt.startswith("INSERT OR IGNORE INTO Question "):
                q_chg += ch
            elif s_txt.startswith("INSERT OR IGNORE INTO QuestionOption"):
                o_chg += ch
            elif s_txt.startswith("INSERT OR IGNORE INTO QuestionTag"):
                t_chg += ch

        total_sent += len(chunk)
        total_inserted_q += q_chg
        total_inserted_o += o_chg
        total_inserted_t += t_chg
        shipped_ids_now.extend(chunk_qids)
        if total_sent % 400 == 0 or total_sent == len(selected):
            print(
                f"  progress: {total_sent}/{len(selected)} sent | "
                f"inserted Q={total_inserted_q}, Opt={total_inserted_o}, Tag={total_inserted_t}"
            )

    # Persist ledger
    ledger["tag"] = args.tag
    ledger.setdefault("shippedIds", []).extend(shipped_ids_now)
    ledger.setdefault("batches", []).append(
        {
            "label": args.label,
            "sent": total_sent,
            "insertedQuestions": total_inserted_q,
            "insertedOptions": total_inserted_o,
            "insertedTags": total_inserted_t,
            "skippedCollisions": total_sent - total_inserted_q,
            "subjects": dict(subj_dist.most_common()),
        }
    )
    save_ledger(ledger)
    print(
        f"\nDONE '{args.label}': sent={total_sent}, insertedQuestions={total_inserted_q}, "
        f"insertedOptions={total_inserted_o}, insertedTags={total_inserted_t}, "
        f"skippedCollisions={total_sent - total_inserted_q}"
    )


if __name__ == "__main__":
    main()
