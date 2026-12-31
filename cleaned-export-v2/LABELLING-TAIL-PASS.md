# Wave 2 labelling — tail pass (second agent, another machine)

Wave 2 OBJ is being hand-labelled from the END of each subject towards the start, in parallel with the head-first pass. Never label an id that already has a line in labels/*.jsonl (both -part-N and -tail-part-N files).

## Files

- Tail files: {SUBJ}-tail-part-{N}.jsonl, so they cannot collide with the head-first {SUBJ}-part-{N}.jsonl files.
- Same record shape: id, subjectId, topicId, subTopicId, wrongSubject, validated against cleaned-export/eduprep-taxonomy-snapshot.json.
- scripts/apply-manual-labels-v2.py globs labels/*.jsonl, so tail files merge with no code change; run it to refresh manifest counters.
- Tail pass notes live in this file; other machines should check it before starting a subject.

## Coverage so far (positions counted in each subject OBJ list)

- ENG (20,303 OBJ): ENG-tail-part-1.jsonl = positions 20,254-20,303 (50). ENG-tail-part-2.jsonl = positions 20,054-20,203 (150). Next ENG chunk continues at position 20,053 downwards.
- All other subjects: not started by the tail pass yet.

## Meeting rule

Before starting a chunk on a subject, compare the lowest position covered by the tail files with the highest position reached by the head-first files. When they touch, that subject is done.

## Topic conventions used by the tail pass (ENG)

- set-text, character, plot, poem-title questions -> Comprehension and Summary > Approved Reading Text.
- "the underlined is an example of", "X refers to", figures of speech in an extract -> Comprehension and Summary > Comprehension of words, phrases, clauses, sentences, figures of speech and idioms as used in the passages.
- whole-extract inference, tone and mood -> Comprehension and Summary > Comprehension of the whole or part of each passage.
- numbered cloze gaps like (42) (46) (47) -> Comprehension and Summary > Each of the three passages to be set (one will be a cloze test).
- synonym/antonym/word-choice items -> Lexis and Structure > Synonyms / Antonyms; idioms and figurative usage -> Ordinary usage, figurative usage and idiomatic usage.
- concord, tense, degree, question tags -> Mood, tense, aspect, number, agreement/concord, degree and question tags.
- clause, reported-speech, word-order gaps -> Clause and sentence patterns; preposition and pronoun choices -> Word classes and their functions.
- stress -> Oral Forms > Word stress; rhyme -> Rhymes; vowel sound -> Vowels; silent letters -> Consonants.
- general-knowledge items with no language content -> Vocabulary (no subtopic).
