#!/usr/bin/env python3
"""
Maps all 94,706 cleaned questions in `cleaned-export/batches/*.json` to the exact
`eduprep-db` (Subject -> Topic -> SubTopic) hierarchy snapshotted in
`cleaned-export/eduprep-taxonomy-snapshot.json`, using:
  1. Exact normalized stem match against eduprep-db's 47,370 labeled questions.
  2. Per-subject hierarchical TF-IDF (unigram + bigram) cosine classifier trained on
     eduprep-db's labeled questions + Topic/SubTopic title anchors.

Outputs:
  - Updates `cleaned-export/batches/*.json` in place with `eduprepTaxonomy` on every question.
  - Writes `cleaned-export/grouped-by-topic-index.json` (Subject -> Topic -> SubTopic counts & IDs).
  - Updates `cleaned-export/manifest.json` with taxonomy snapshot metadata & accuracy metrics.
"""

import glob
import html
import json
import math
import os
import re
import sys
from collections import Counter, defaultdict
from datetime import datetime, timezone

SNAPSHOT_PATH = "cleaned-export/eduprep-taxonomy-snapshot.json"
CORPUS_PATH = sys.argv[1] if len(sys.argv) > 1 else ""

VAULT_TO_EDUPREP_SLUG = {
    "ENG": "use-of-english",
    "BIO": "biology",
    "CHM": "chemistry",
    "MTH": "mathematics",
    "PHY": "physics",
    "ECO": "economics",
    "GOV": "government",
    "GEO": "geography",
    "CRS": "christian-religious-studies",
    "IRS": "islamic-studies",
    "LIT": "literature-in-english",
    "COM": "commerce",
    "AGR": "agricultural-science",
    "ACC": "principles-of-accounts",
    "CSC": "computer-studies",
    "HIS": "history",
    "FDN": "home-economics",
    "PHE": "physical-and-health-education",
    "ART": "art",
    "FRE": "french",
    "YOR": "yoruba",
    # 4 WAEC/NECO-only subjects mapped to closest eduprep-db parent taxonomy
    "CIV": "government",
    "MKT": "commerce",
    "DPR": "computer-studies",
    "FUR_MTH": "mathematics",
}

STOPWORDS = {
    "the", "of", "in", "is", "to", "and", "which", "following", "for", "that",
    "are", "with", "on", "as", "by", "be", "at", "from", "this", "it", "was",
    "or", "an", "one", "what", "who", "when", "where", "why", "how", "option",
    "choose", "best", "question", "answer", "below", "above", "used", "use",
    "can", "not", "has", "have", "had", "were", "will", "would", "should",
    "may", "might", "must", "into", "out", "about", "than", "then", "its",
    "their", "they", "them", "these", "those", "such", "most", "more", "some",
    "all", "any", "each", "other", "only", "also", "does", "do", "did", "been",
    "being", "between", "through", "during", "before", "after", "under", "over",
    "called", "known", "given", "statement", "statements", "true", "false",
    "correct", "incorrect", "except", "lettered", "underlined", "sentence",
}

HTML_TAG_RE = re.compile(r"<[^>]+>")
NON_ALNUM_RE = re.compile(r"[^a-z0-9]+")


def clean_text(raw: str) -> str:
    if not raw:
        return ""
    s = html.unescape(HTML_TAG_RE.sub(" ", raw))
    return NON_ALNUM_RE.sub(" ", s.lower()).strip()


def stem_exact_key(raw: str) -> str:
    s = clean_text(raw)
    return s[:180].strip()


def tokenize(raw: str) -> list[str]:
    words = [w for w in clean_text(raw).split() if len(w) >= 2 and w not in STOPWORDS]
    if not words:
        return []
    toks = list(words)
    # Add word bigrams for high discriminative power
    for i in range(len(words) - 1):
        toks.append(f"{words[i]}_{words[i+1]}")
    return toks


def build_tfidf_vector(counts: Counter, idf: dict[str, float]) -> dict[str, float]:
    vec = {}
    norm_sq = 0.0
    for tok, tf in counts.items():
        w_idf = idf.get(tok)
        if w_idf is None:
            continue
        w = (1.0 + math.log(tf)) * w_idf
        vec[tok] = w
        norm_sq += w * w
    if norm_sq > 0:
        inv = 1.0 / math.sqrt(norm_sq)
        for tok in vec:
            vec[tok] *= inv
    return vec


def dot_sparse(v1: dict[str, float], v2: dict[str, float]) -> float:
    if len(v1) > len(v2):
        v1, v2 = v2, v1
    s = 0.0
    for k, val in v1.items():
        v2_val = v2.get(k)
        if v2_val is not None:
            s += val * v2_val
    return s


def main():
    if not CORPUS_PATH or not os.path.exists(CORPUS_PATH):
        print("Usage: map-eduprep-taxonomy.py <eduprep-corpus.json>", file=sys.stderr)
        sys.exit(1)

    snap = json.load(open(SNAPSHOT_PATH))
    corpus = json.load(open(CORPUS_PATH))["rows"]

    subj_by_slug = {s["slug"]: s for s in snap["subjects"]}
    subj_by_id = {s["id"]: s for s in snap["subjects"]}
    topic_by_id = {t["id"]: t for t in snap["topics"]}
    subtopic_by_id = {st["id"]: st for st in snap["subtopics"]}

    topics_by_subj = defaultdict(list)
    for t in snap["topics"]:
        topics_by_subj[t["subjectId"]].append(t)

    subtopics_by_topic = defaultdict(list)
    for st in snap["subtopics"]:
        subtopics_by_topic[st["topicId"]].append(st)

    # Group eduprep-db labeled questions by subjectId
    corpus_by_subj = defaultdict(list)
    for r in corpus:
        sid = r.get("subjectId")
        tid = r.get("topicId")
        if sid and tid and tid in topic_by_id:
            corpus_by_subj[sid].append(r)

    # Build per-subject exact-match lookup + hierarchical TF-IDF classifier
    exact_by_subj = {}
    models_by_subj = {}

    val_topic_correct = 0
    val_subtopic_correct = 0
    val_total = 0

    for s in snap["subjects"]:
        sid = s["id"]
        rows = corpus_by_subj.get(sid, [])
        exact_map = {}
        for r in rows:
            ek = stem_exact_key(r.get("q", ""))
            if len(ek) >= 25:
                tid = r["topicId"]
                stid = r.get("subTopicId")
                if stid and stid not in subtopic_by_id:
                    stid = None
                exact_map[ek] = (tid, stid)
        exact_by_subj[sid] = exact_map

        # Split 90/10 for quick validation on subjects with >= 50 labeled rows
        train_rows = rows
        val_rows = []
        if len(rows) >= 50:
            val_rows = [r for idx, r in enumerate(rows) if idx % 10 == 0 and r.get("subTopicId") in subtopic_by_id]
            train_rows = [r for idx, r in enumerate(rows) if idx % 10 != 0]

        def train_subject_model(t_rows):
            # Document frequency across classes (subtopic buckets) + training docs
            df = Counter()
            n_docs = 0
            subtopic_tf = defaultdict(Counter)
            topic_tf = defaultdict(Counter)
            subtopic_priors = Counter()

            # 1. Add all training questions
            for r in t_rows:
                tid = r["topicId"]
                stid = r.get("subTopicId")
                if stid not in subtopic_by_id:
                    # Fallback to first subtopic of topic if any
                    sts = subtopics_by_topic.get(tid, [])
                    stid = sts[0]["id"] if sts else None
                if not stid:
                    continue
                toks = tokenize(r.get("q", ""))
                if not toks:
                    continue
                n_docs += 1
                subtopic_priors[stid] += 1
                for tok in set(toks):
                    df[tok] += 1
                subtopic_tf[stid].update(toks)
                topic_tf[tid].update(toks)

            # 2. Add title anchors for EVERY Topic & SubTopic (so zero-shot subtopics work!)
            for t in topics_by_subj.get(sid, []):
                t_toks = tokenize(f"{t['title']} {t['slug'].replace('-', ' ')}")
                sts = subtopics_by_topic.get(t["id"], [])
                for st in sts:
                    st_toks = tokenize(st["title"])
                    anchor = st_toks * 6 + t_toks * 3
                    if anchor:
                        n_docs += 1
                        for tok in set(anchor):
                            df[tok] += 1
                        subtopic_tf[st["id"]].update(anchor)
                        topic_tf[t["id"]].update(t_toks * 3 + st_toks * 2)

            idf = {tok: math.log((n_docs + 1.0) / (cnt + 1.0)) + 1.0 for tok, cnt in df.items()}

            # Build normalized TF-IDF centroids + inverted index for fast scoring
            subtopic_vecs = {}
            topic_vecs = {}
            inv_subtopic = defaultdict(list)

            for tid, cnts in topic_tf.items():
                topic_vecs[tid] = build_tfidf_vector(cnts, idf)

            for t in topics_by_subj.get(sid, []):
                for st in subtopics_by_topic.get(t["id"], []):
                    stid = st["id"]
                    vec = build_tfidf_vector(subtopic_tf[stid], idf)
                    subtopic_vecs[stid] = (t["id"], vec)
                    for tok, w in vec.items():
                        inv_subtopic[tok].append((stid, w))

            # Default fallback subtopic = most populated subtopic in subject
            default_stid = None
            if subtopic_priors:
                default_stid = subtopic_priors.most_common(1)[0][0]
            elif topics_by_subj.get(sid):
                for t in topics_by_subj[sid]:
                    if subtopics_by_topic.get(t["id"]):
                        default_stid = subtopics_by_topic[t["id"]][0]["id"]
                        break

            return {
                "idf": idf,
                "subtopic_vecs": subtopic_vecs,
                "topic_vecs": topic_vecs,
                "inv_subtopic": inv_subtopic,
                "default_stid": default_stid,
            }

        def predict_with_model(model, text: str):
            toks = tokenize(text)
            if not toks:
                stid = model["default_stid"]
                tid = subtopic_by_id[stid]["topicId"] if stid else None
                return tid, stid, 0.1
            qvec = build_tfidf_vector(Counter(toks), model["idf"])
            if not qvec:
                stid = model["default_stid"]
                tid = subtopic_by_id[stid]["topicId"] if stid else None
                return tid, stid, 0.1

            # Fast sparse dot product via inverted index
            st_scores = defaultdict(float)
            for tok, qw in qvec.items():
                postings = model["inv_subtopic"].get(tok)
                if postings:
                    for stid, sw in postings:
                        st_scores[stid] += qw * sw

            if not st_scores:
                stid = model["default_stid"]
                tid = subtopic_by_id[stid]["topicId"] if stid else None
                return tid, stid, 0.1

            # Hierarchical blend: 0.72 * subtopic_cos + 0.28 * parent_topic_cos
            best_stid = None
            best_tid = None
            best_score = -1.0
            topic_score_cache = {}
            for stid, s_cos in st_scores.items():
                tid, _ = model["subtopic_vecs"][stid]
                t_cos = topic_score_cache.get(tid)
                if t_cos is None:
                    tvec = model["topic_vecs"].get(tid)
                    t_cos = dot_sparse(qvec, tvec) if tvec else 0.0
                    topic_score_cache[tid] = t_cos
                combined = 0.72 * s_cos + 0.28 * t_cos
                if combined > best_score:
                    best_score = combined
                    best_stid = stid
                    best_tid = tid

            return best_tid, best_stid, min(0.99, round(best_score, 3))

        # Run 10% holdout validation
        if val_rows:
            val_model = train_subject_model(train_rows)
            for vr in val_rows:
                pt, pst, _ = predict_with_model(val_model, vr.get("q", ""))
                val_total += 1
                if pt == vr["topicId"]:
                    val_topic_correct += 1
                if pst == vr["subTopicId"]:
                    val_subtopic_correct += 1

        # Train final model on 100% of eduprep-db labeled rows
        models_by_subj[sid] = (train_subject_model(rows), predict_with_model)

    val_topic_acc = round((val_topic_correct / max(1, val_total)) * 100, 1)
    val_subtopic_acc = round((val_subtopic_correct / max(1, val_total)) * 100, 1)
    print(
        f"[EduprepMapper] 10% Holdout Validation on {val_total:,} eduprep-db questions: "
        f"Topic accuracy = {val_topic_acc}%, SubTopic accuracy = {val_subtopic_acc}%"
    )

    # Now classify every question across all 61 cleaned-export/batches/*.json files
    batch_files = sorted(glob.glob("cleaned-export/batches/*.json"))
    total_mapped = 0
    exact_matches = 0
    classifier_matches = 0

    # Build grouped index: subjectCode -> eduprepSubject -> topics -> subtopics -> count
    grouped_counts = defaultdict(lambda: defaultdict(lambda: defaultdict(int)))

    for bf in batch_files:
        items = json.load(open(bf))
        for q in items:
            v_subj = q["subjectCode"]
            ep_slug = VAULT_TO_EDUPREP_SLUG[v_subj]
            ep_subj = subj_by_slug[ep_slug]
            sid = ep_subj["id"]

            ek = stem_exact_key(q.get("stemMd", ""))
            exact_hit = exact_by_subj[sid].get(ek) if len(ek) >= 25 else None

            if exact_hit and exact_hit[0] in topic_by_id:
                tid, stid = exact_hit
                if not stid or stid not in subtopic_by_id:
                    sts = subtopics_by_topic.get(tid, [])
                    stid = sts[0]["id"] if sts else None
                method = "exact_eduprep_match"
                conf = 1.0
                exact_matches += 1
            else:
                model, pred_fn = models_by_subj[sid]
                slug_hint = (q.get("syllabusTopicSlug") or "").split("/")[-1].replace("-", " ")
                if slug_hint == "general":
                    slug_hint = ""
                opts_text = " ".join(o.get("textMd", "") for o in (q.get("options") or []))
                full_text = f"{q.get('stemMd', '')} {opts_text} {slug_hint} {slug_hint}"
                tid, stid, conf = pred_fn(model, full_text)
                method = "eduprep_tfidf_classifier"
                classifier_matches += 1

            t_obj = topic_by_id[tid]
            st_obj = subtopic_by_id.get(stid) if stid else None

            q["eduprepTaxonomy"] = {
                "subjectId": sid,
                "subjectName": ep_subj["name"],
                "subjectSlug": ep_subj["slug"],
                "topicId": tid,
                "topicTitle": t_obj["title"],
                "topicSlug": t_obj["slug"],
                "subTopicId": st_obj["id"] if st_obj else None,
                "subTopicTitle": st_obj["title"] if st_obj else None,
                "matchMethod": method,
                "confidence": conf,
            }

            grouped_counts[v_subj][tid][st_obj["id"] if st_obj else "__none__"] += 1
            total_mapped += 1

        with open(bf, "w", encoding="utf-8") as out:
            json.dump(items, out, ensure_ascii=False)
            out.write("\n")

    # Write cleaned-export/grouped-by-topic-index.json
    grouped_out = {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "taxonomySource": "eduprep-db (Cloudflare D1: 35d298f7-b712-4c48-89fc-cf7cf7e94459)",
        "totalQuestionsMapped": total_mapped,
        "exactEduprepMatches": exact_matches,
        "classifierMatches": classifier_matches,
        "holdoutValidation": {
            "sampleSize": val_total,
            "topicAccuracyPct": val_topic_acc,
            "subTopicAccuracyPct": val_subtopic_acc,
        },
        "bySubject": [],
    }

    for v_subj, t_map in sorted(grouped_counts.items(), key=lambda kv: -sum(sum(c.values()) for c in kv[1].values())):
        ep_subj = subj_by_slug[VAULT_TO_EDUPREP_SLUG[v_subj]]
        subj_total = sum(sum(c.values()) for c in t_map.values())
        topics_list = []
        for tid, st_map in sorted(t_map.items(), key=lambda kv: -sum(kv[1].values())):
            t_obj = topic_by_id[tid]
            st_list = []
            for stid, cnt in sorted(st_map.items(), key=lambda kv: -kv[1]):
                st_obj = subtopic_by_id.get(stid)
                st_list.append({
                    "subTopicId": st_obj["id"] if st_obj else None,
                    "subTopicTitle": st_obj["title"] if st_obj else None,
                    "questionCount": cnt,
                })
            topics_list.append({
                "topicId": tid,
                "topicTitle": t_obj["title"],
                "topicSlug": t_obj["slug"],
                "questionCount": sum(st_map.values()),
                "subTopics": st_list,
            })
        grouped_out["bySubject"].append({
            "subjectCode": v_subj,
            "eduprepSubjectId": ep_subj["id"],
            "eduprepSubjectName": ep_subj["name"],
            "eduprepSubjectSlug": ep_subj["slug"],
            "questionCount": subj_total,
            "topicsUsed": len(topics_list),
            "subTopicsUsed": sum(len(t["subTopics"]) for t in topics_list),
            "topics": topics_list,
        })

    with open("cleaned-export/grouped-by-topic-index.json", "w", encoding="utf-8") as f:
        json.dump(grouped_out, f, indent=2, ensure_ascii=False)
        f.write("\n")

    # Update manifest.json with eduprep taxonomy metadata
    manifest_path = "cleaned-export/manifest.json"
    manifest = json.load(open(manifest_path))
    manifest["schemaVersion"] = "1.1.0"
    manifest["eduprepTaxonomy"] = {
        "snapshotFile": "eduprep-taxonomy-snapshot.json",
        "groupedIndexFile": "grouped-by-topic-index.json",
        "database": "eduprep-db",
        "databaseId": "35d298f7-b712-4c48-89fc-cf7cf7e94459",
        "totalQuestionsMapped": total_mapped,
        "exactEduprepMatches": exact_matches,
        "classifierMatches": classifier_matches,
        "holdoutTopicAccuracyPct": val_topic_acc,
        "holdoutSubTopicAccuracyPct": val_subtopic_acc,
    }
    with open(manifest_path, "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=2, ensure_ascii=False)
        f.write("\n")

    print(
        f"[EduprepMapper] Mapped {total_mapped:,} questions across {len(batch_files)} JSON batches "
        f"(exact_eduprep_match={exact_matches:,}, eduprep_tfidf_classifier={classifier_matches:,})."
    )


if __name__ == "__main__":
    main()
