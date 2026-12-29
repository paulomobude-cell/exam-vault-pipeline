#!/usr/bin/env python3
"""
Safely ships clean OBJ/MCQ net-new questions from cleaned-export/batches/*.json
into Cloudflare D1 eduprep-db as NON-LIVE, UNREVIEWED, UNANSWERED pool rows:
  - isPublic = 0
  - isDiagnostic = 0 (never leaks into diagnostic test, pending approvals, or badKeys)
  - reviewedAt = NULL
  - rejectReason = NULL (distinct from rejected questions)
  - explanationHtml = NULL
  - examId = NULL
  - QuestionOption.isCorrect = 0
  - QuestionTag.tag = 'pool:needs-answer'
  - contentKey matches EDUPREPNG seo-questions.ts questionId() (sha1)
  - INSERT OR IGNORE (never overwrites existing live or rejected rows)
  - Tracks shipped IDs in cleaned-export/eduprep-import-ledger.json with checkpointing
"""
import argparse
import glob
import hashlib
import html
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from collections import Counter

ACCOUNT_ID = "5b554ada716805addad5f0038adca553"
DATABASE_ID = "35d298f7-b712-4c48-89fc-cf7cf7e94459"
D1_URL = f"https://api.cloudflare.com/client/v4/accounts/{ACCOUNT_ID}/d1/database/{DATABASE_ID}/query"
LEDGER_PATH = "cleaned-export/eduprep-import-ledger.json"

EXAM_BODY_MAP = {
    "POST_UTME": "Post-UTME",
    "POST-UTME": "Post-UTME",
    "UTME": "JAMB",
    "WASSCE": "WAEC",
}


def sql_str(val):
    if val is None:
        return "NULL"
    s = str(val).replace("\x00", "")
    return "'" + s.replace("'", "''") + "'"


def norm_seo(s):
    return re.sub(r"[^a-z0-9]+", " ", (s or "").lower()).strip()


def strip_html(h):
    h = re.sub(r"<br\s*/?>", " ", h, flags=re.I)
    h = re.sub(r"<[^>]+>", " ", h)
    h = html.unescape(h)
    return re.sub(r"\s+", " ", h).strip()


def md_to_html(text):
    if not text:
        return ""
    esc = html.escape(str(text).strip())
    esc = re.sub(r"\*\*(.+?)\*\*", r"<strong>\1</strong>", esc)
    paras = [p.strip().replace("\n", "<br/>") for p in re.split(r"\n{2,}", esc) if p.strip()]
    return "".join(f"<p>{p}</p>" for p in paras) if paras else f"<p>{esc}</p>"


def map_difficulty(val):
    if val in (1, "1", "easy"):
        return "easy"
    if val in (3, "3", "hard"):
        return "hard"
    return "medium"


def normalize_exam_body(val):
    if not val:
        return None
    s = str(val).strip()
    return EXAM_BODY_MAP.get(s.upper(), s)


def d1_query(sql, token, retries=5):
    payload = json.dumps({"sql": sql}).encode("utf-8")
    for attempt in range(retries):
        req = urllib.request.Request(
            D1_URL,
            data=payload,
            headers={
                "Authorization": f"Bearer {token}",
                "Content-Type": "application/json",
            },
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=90) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            if not data.get("success"):
                raise RuntimeError(f"D1 error: {data.get('errors')}")
            return data["result"]
        except urllib.error.HTTPError as exc:
            body = exc.read().decode("utf-8", errors="replace")[:500]
            if exc.code == 400 or attempt == retries - 1:
                raise RuntimeError(f"D1 HTTP {exc.code}: {body}") from exc
            wait = min(30, 2 ** (attempt + 1))
            print(f"  [retry {attempt + 1}/{retries}] D1 HTTP {exc.code} ({body}); sleeping {wait}s...", file=sys.stderr, flush=True)
            time.sleep(wait)
        except (urllib.error.URLError, TimeoutError, RuntimeError) as exc:
            if attempt == retries - 1:
                raise
            wait = min(30, 2 ** (attempt + 1))
            print(f"  [retry {attempt + 1}/{retries}] D1 call failed ({exc}); sleeping {wait}s...", file=sys.stderr, flush=True)
            time.sleep(wait)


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
    tmp = LEDGER_PATH + ".tmp"
    with open(tmp, "w") as f:
        json.dump(ledger, f, indent=2)
    os.replace(tmp, LEDGER_PATH)


def build_question_html(q, passages):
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
    return "".join(parts_html)


def compute_content_key(q_html, opt_texts):
    plain_q = norm_seo(strip_html(q_html))
    plain_opts = "|".join(norm_seo(strip_html(o)) for o in opt_texts)
    return hashlib.sha1(f"{plain_q}|{plain_opts}".encode("utf-8")).hexdigest()[:10]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--limit", type=int, default=5000, help="Max questions to ship (0 = all eligible)")
    parser.add_argument("--chunk-size", type=int, default=80)
    parser.add_argument("--tag", default="pool:needs-answer")
    parser.add_argument("--skip-assets", action="store_true", default=True)
    parser.add_argument("--include-assets", action="store_true", default=False)
    parser.add_argument("--skip-live-dedupe", action="store_true", default=False)
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--label", default="batch-001-5k")
    args = parser.parse_args()

    skip_assets = not args.include_assets
    token = os.environ.get("CLOUDFLARE_API_TOKEN")
    if not args.dry_run and not token:
        print("ERROR: CLOUDFLARE_API_TOKEN not set", file=sys.stderr)
        sys.exit(1)

    snap = json.load(open("cleaned-export/eduprep-taxonomy-snapshot.json"))
    subj_map = {s["id"]: s for s in snap["subjects"]}
    topic_map = {t["id"]: t for t in snap["topics"]}
    sub_map = {st["id"]: st for st in snap["subtopics"]}
    passages = load_passages()
    ledger = load_ledger()
    already_shipped = set(ledger.get("shippedIds", []))

    live_keys = set()
    if token and not args.skip_live_dedupe:
        res = d1_query("SELECT contentKey FROM Question WHERE contentKey IS NOT NULL;", token)
        live_keys = {r["contentKey"] for r in res[0]["results"]}
        print(f"Loaded {len(live_keys)} existing contentKeys from live eduprep-db", flush=True)

    candidates = []
    seen_keys = set(live_keys)
    skipped_theory = 0
    skipped_assets = 0
    skipped_shipped = 0
    skipped_bad_tax = 0
    skipped_no_opts = 0
    skipped_dup_key = 0

    for bf in sorted(glob.glob("cleaned-export/batches/*.json")):
        for q in json.load(open(bf)):
            qid = q["id"]
            if qid in already_shipped:
                skipped_shipped += 1
                continue
            if q.get("paperType") == "THEORY":
                skipped_theory += 1
                continue
            assets = q.get("assets") or []
            image_url = None
            if assets:
                if skip_assets:
                    skipped_assets += 1
                    continue
                first_rp = assets[0].get("repoPath", "")
                if not first_rp or not os.path.exists(first_rp):
                    skipped_assets += 1
                    continue
                parts = first_rp.split("/")
                image_url = f"https://api.eduprep.ng/pool-assets/{parts[-2]}/{parts[-1]}"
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

            q_html = build_question_html(q, passages)
            opt_texts = [str(o.get("textMd") or "").strip() for o in opts]
            ckey = compute_content_key(q_html, opt_texts)
            if ckey in seen_keys:
                skipped_dup_key += 1
                continue
            seen_keys.add(ckey)
            candidates.append((q, q_html, ckey, image_url))

    print(
        f"Pool scan: {len(candidates)} eligible net-new OBJ | "
        f"skipped: theory={skipped_theory}, assets={skipped_assets}, "
        f"already_shipped={skipped_shipped}, dup_contentKey={skipped_dup_key}, "
        f"bad_tax={skipped_bad_tax}, no_opts={skipped_no_opts}",
        flush=True,
    )

    selected = candidates if args.limit == 0 else candidates[: args.limit]
    subj_dist = Counter(q["subjectCode"] for q, _, _, _ in selected)
    print(f"Selected {len(selected)} questions for '{args.label}' (tag={args.tag})", flush=True)
    print("Subject breakdown:", dict(subj_dist.most_common()), flush=True)

    if args.dry_run:
        if selected:
            q0, qh0, ck0, img0 = selected[0]
            print("\nSample row[0]:", q0["id"], q0["subjectCode"], "contentKey=", ck0, "imageUrl=", img0, q0["eduprepTaxonomy"])
            print("  html:", qh0[:160])
            print("  options:", [(o.get("key"), (o.get("textMd") or "")[:40]) for o in q0.get("options", [])])
        return

    total_sent = 0
    total_inserted_q = 0
    total_inserted_o = 0
    total_inserted_t = 0
    shipped_ids_now = []
    t0 = time.time()

    max_stmt_bytes = 70_000
    idx_pos = 0
    while idx_pos < len(selected):
        q_vals = []
        o_vals = []
        t_vals = []
        chunk_qids = []
        q_bytes = 0
        o_bytes = 0

        while idx_pos < len(selected) and len(chunk_qids) < args.chunk_size:
            q, q_html, ckey, image_url = selected[idx_pos]
            canon_id = q["id"]
            db_qid = f"ev_{hashlib.sha256(canon_id.encode('utf-8')).hexdigest()[:12]}"

            tax = q["eduprepTaxonomy"]
            sid, tid, stid = tax["subjectId"], tax["topicId"], tax["subTopicId"]
            diff = map_difficulty(q.get("difficulty"))
            apps = q.get("appearances") or []
            exam_body = normalize_exam_body(apps[0].get("examBody") if apps else None)
            year_val = apps[0].get("examYear") if apps else None
            year_sql = "NULL" if (not year_val or year_val == 0) else str(int(year_val))
            source_url = f"exam-vault:{canon_id}"

            qv = (
                f"({sql_str(db_qid)}, NULL, {sql_str(sid)}, {sql_str(tid)}, {sql_str(stid)}, NULL, "
                f"{sql_str(q_html)}, {sql_str(image_url)}, 'MCQ', {sql_str(diff)}, 1, NULL, {year_sql}, 0, "
                f"{sql_str(exam_body)}, 0, {sql_str(ckey)}, {sql_str(source_url)}, NULL, NULL, NULL, NULL)"
            )
            row_o_vals = []
            for idx, opt in enumerate(q.get("options") or []):
                label = str(opt.get("key") or chr(65 + idx)).strip()[:4]
                otext = str(opt.get("textMd") or "").strip()
                oid = f"evo_{hashlib.sha256(f'{db_qid}:{idx}:{label}'.encode('utf-8')).hexdigest()[:14]}"
                row_o_vals.append(f"({sql_str(oid)}, {sql_str(db_qid)}, {sql_str(label)}, {sql_str(otext)}, 0)")

            qv_len = len(qv.encode("utf-8")) + 2
            ov_len = sum(len(x.encode("utf-8")) + 2 for x in row_o_vals)
            if chunk_qids and (q_bytes + qv_len > max_stmt_bytes or o_bytes + ov_len > max_stmt_bytes):
                break

            q_vals.append(qv)
            o_vals.extend(row_o_vals)
            q_bytes += qv_len
            o_bytes += ov_len

            tid_row = f"evt_{hashlib.sha256(f'{db_qid}:{args.tag}'.encode('utf-8')).hexdigest()[:14]}"
            t_vals.append(f"({sql_str(tid_row)}, {sql_str(db_qid)}, {sql_str(args.tag)})")
            chunk_qids.append(canon_id)
            idx_pos += 1
        chunk = chunk_qids

        # 3 batched statements per chunk; options/tags filtered via EXISTS(Question.id) so collisions never leave orphans.
        stmts = [
            "INSERT OR IGNORE INTO Question "
            "(id, examId, subjectId, topicId, subTopicId, institutionId, questionHtml, imageUrl, "
            "type, difficulty, marks, explanationHtml, yearAppeared, isDiagnostic, "
            "examBody, isPublic, contentKey, sourceUrl, diagramSvg, reviewedAt, rejectReason, teacherNote) VALUES\n"
            + ",\n".join(q_vals)
            + ";",
            "WITH v(id, questionId, label, text, isCorrect) AS (VALUES\n"
            + ",\n".join(o_vals)
            + "\n) INSERT OR IGNORE INTO QuestionOption (id, questionId, label, text, isCorrect) "
            "SELECT v.id, v.questionId, v.label, v.text, v.isCorrect FROM v "
            "WHERE EXISTS (SELECT 1 FROM Question q WHERE q.id = v.questionId);",
            "WITH v(id, questionId, tag) AS (VALUES\n"
            + ",\n".join(t_vals)
            + "\n) INSERT OR IGNORE INTO QuestionTag (id, questionId, tag) "
            "SELECT v.id, v.questionId, v.tag FROM v "
            "WHERE EXISTS (SELECT 1 FROM Question q WHERE q.id = v.questionId);",
        ]

        res = d1_query("\n".join(stmts), token)
        q_chg = (res[0].get("meta") or {}).get("changes", 0)
        o_chg = (res[1].get("meta") or {}).get("changes", 0)
        t_chg = (res[2].get("meta") or {}).get("changes", 0)

        total_sent += len(chunk)
        total_inserted_q += q_chg
        total_inserted_o += o_chg
        total_inserted_t += t_chg
        shipped_ids_now.extend(chunk_qids)

        if total_sent % 2000 < args.chunk_size or total_sent == len(selected):
            elapsed = time.time() - t0
            rate = total_sent / max(0.1, elapsed)
            print(
                f"  progress: {total_sent}/{len(selected)} ({rate:.0f} q/s) | "
                f"inserted Q={total_inserted_q}, Opt={total_inserted_o}, Tag={total_inserted_t}",
                flush=True,
            )
            # Checkpoint ledger periodically so interrupted runs resume cleanly
            ledger["tag"] = args.tag
            ledger.setdefault("shippedIds", []).extend(shipped_ids_now)
            shipped_ids_now = []
            save_ledger(ledger)

    ledger["tag"] = args.tag
    if shipped_ids_now:
        ledger.setdefault("shippedIds", []).extend(shipped_ids_now)
    ledger.setdefault("batches", []).append(
        {
            "label": args.label,
            "sent": total_sent,
            "insertedQuestions": total_inserted_q,
            "insertedOptions": total_inserted_o,
            "insertedTags": total_inserted_t,
            "skippedCollisions": total_sent - total_inserted_q,
            "skippedDupContentKey": skipped_dup_key,
            "skippedAssets": skipped_assets,
            "subjects": dict(subj_dist.most_common()),
        }
    )
    save_ledger(ledger)
    print(
        f"\nDONE '{args.label}': sent={total_sent}, insertedQuestions={total_inserted_q}, "
        f"insertedOptions={total_inserted_o}, insertedTags={total_inserted_t}, "
        f"skippedCollisions={total_sent - total_inserted_q}",
        flush=True,
    )


if __name__ == "__main__":
    main()
