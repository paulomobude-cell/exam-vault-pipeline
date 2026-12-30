#!/usr/bin/env python3
"""
Build the read-only live eduprep-db snapshot used by scripts/build-wave3-clean.py.

This script never connects to Cloudflare or eduprep-db. It only reads a D1 SQL
export (or SQLite copy) produced separately with a read-only command such as:

  wrangler d1 export eduprep-db --remote --skip-confirmation \
    --table Question --no-schema --output=/tmp/eduprep-question.sql

Usage:
  python3 scripts/export-eduprep-snapshot.py /tmp/eduprep-question.sql
  python3 scripts/export-eduprep-snapshot.py /tmp/eduprep-live.sqlite /tmp/eduprep-snap/questions.jsonl
"""
import gzip
import html
import json
import os
import re
import sqlite3
import sys
import tempfile

DEFAULT_OUT = "/tmp/eduprep-snap/questions.jsonl"

QUESTION_COLUMNS = (
    "id", "examId", "subjectId", "topicId", "subTopicId", "institutionId",
    "questionHtml", "imageUrl", "type", "difficulty", "marks",
    "explanationHtml", "yearAppeared", "isDiagnostic", "createdAt",
    "examBody", "isPublic", "contentKey", "sourceUrl", "diagramSvg",
    "reviewedAt", "rejectReason", "teacherNote",
)


def strip_html(h):
    h = re.sub(r"<br\s*/?>", " ", h or "", flags=re.I)
    h = re.sub(r"<[^>]+>", " ", h)
    h = html.unescape(h)
    return re.sub(r"\s+", " ", h).strip()


def norm_stem(s):
    s = (s or "").lower().strip()
    # Keep Unicode letters/digits so Arabic and other non-Latin stems never collapse to "".
    s = re.sub(r"[^\w\s]|_", " ", s, flags=re.UNICODE)
    return re.sub(r"\s+", " ", s).strip()


def open_source(path):
    """Return (connection, temp_path_or_None). Accepts a .sql export or .sqlite DB."""
    if not path.lower().endswith(".sql"):
        return sqlite3.connect(path), None
    tmp = tempfile.NamedTemporaryFile(delete=False, suffix=".sqlite")
    tmp.close()
    con = sqlite3.connect(tmp.name)
    cols = ", ".join(f'"{c}" TEXT' for c in QUESTION_COLUMNS)
    con.execute(f'CREATE TABLE "Question" ({cols})')
    with open(path, encoding="utf-8") as f:
        # The D1 export is INSERT statements only (with --no-schema); executescript
        # runs the whole dump as-is. Very large dumps may be faster with sqlite3 CLI.
        con.executescript(f.read())
    con.commit()
    return con, tmp.name


def main():
    if len(sys.argv) < 2:
        raise SystemExit("Usage: export-eduprep-snapshot.py <d1-export.sql|live.sqlite> [out.jsonl]")
    src = sys.argv[1]
    out = sys.argv[2] if len(sys.argv) > 2 else DEFAULT_OUT
    os.makedirs(os.path.dirname(out) or ".", exist_ok=True)
    con, tmp_path = open_source(src)
    try:
        n = 0
        opener = gzip.open if out.endswith(".gz") else open
        with opener(out, "wt", encoding="utf-8") as f:
            q = (
                "SELECT id, questionHtml, sourceUrl, examBody, yearAppeared, "
                "isPublic, rejectReason, subjectId FROM Question"
            )
            for rid, qh, su, eb, yr, pub, rej, sid in con.execute(q):
                rec = {
                    "id": rid,
                    "normText": norm_stem(strip_html(qh)),
                    "yearAppeared": int(yr or 0),
                    "sourceUrl": su or "",
                    "examBody": eb,
                    "isPublic": int(pub or 0),
                    "rejectReason": rej,
                    "subjectId": sid,
                }
                f.write(json.dumps(rec, ensure_ascii=False) + "\n")
                n += 1
        print(f"Wrote {n:,} live rows to {out}")
    finally:
        con.close()
        if tmp_path:
            os.unlink(tmp_path)


if __name__ == "__main__":
    main()
