//! Memory recall ranking (phase 5 section 9.2, D125): BM25 per reader filter and tie-breaking
//! order, shared across backends.
//!
//! FTS5's `bm25()` reads whole-table statistics: every row's length and every row holding a
//! phrase, readable or not. Recall instead computes FTS5's own BM25 formula (`fts5Bm25Function`:
//! `k1 = 1.2`, `b = 0.75`, IDF floored at `1e-6`, phrase frequency weighted per column
//! `[3.0, 2.0, 1.0]` for `subject`, `tags`, `text`, row length summed across columns) with
//! statistics over only the records the reader may read. A matched record's own frequencies come
//! from its opened body, tokenised by [`super::tokenizer::tokens`].

use std::cmp::Ordering;

use super::tokenizer::tokens;
use super::{Millis, QueryTerm, TermField};
use crate::envelope::Authority;

/// FTS5's `k1`.
const K1: f64 = 1.2;
/// FTS5's `b`.
const B: f64 = 0.75;
/// The column weights recall gives `bm25()`: subject, tags, text.
const WEIGHTS: [f64; 3] = [3.0, 2.0, 1.0];

/// One phrase of a recall query: its stemmed tokens, whether the last token is a prefix, its
/// permitted columns (`[subject, tags, text]`), and its field restriction if any.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Phrase {
    /// Stemmed tokens of the term text.
    pub tokens: Vec<String>,
    /// Whether the trailing token matches by prefix.
    pub prefix: bool,
    /// Permitted columns: `[subject, tags, text]`.
    pub columns: [bool; 3],
    /// Optional single-column restriction from the parsed query term.
    pub field: Option<TermField>,
}

impl Phrase {
    /// The phrase FTS5 makes of `term`: its text tokenised, limited to its field's column.
    #[must_use]
    pub fn of(term: &QueryTerm) -> Self {
        let columns = match term.field {
            None => [true; 3],
            Some(TermField::Subject) => [true, false, false],
            Some(TermField::Tags) => [false, true, false],
            Some(TermField::Body) => [false, false, true],
        };
        Self {
            tokens: tokens(&term.text),
            prefix: term.prefix,
            columns,
            field: term.field,
        }
    }

    /// Whether the term tokenised to nothing, so it can hold no instance.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.tokens.is_empty()
    }

    /// How many times the phrase starts in `column`'s stemmed tokens.
    #[must_use]
    pub fn instances(&self, column: &[String]) -> u64 {
        let n = self.tokens.len();
        if n == 0 || column.len() < n {
            return 0;
        }
        let mut count = 0;
        for start in 0..=column.len() - n {
            let found = self.tokens.iter().enumerate().all(|(i, token)| {
                let at = &column[start + i];
                if self.prefix && i + 1 == n {
                    at.starts_with(token.as_str())
                } else {
                    at == token
                }
            });
            if found {
                count += 1;
            }
        }
        count
    }
}

/// A record's stemmed tokens per column: `[subject, tags, text]`, where tags are joined by spaces
/// as FTS5 indexes them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Columns(pub [Vec<String>; 3]);

impl Columns {
    /// Tokenise a record's body as FTS5 indexes it.
    #[must_use]
    pub fn of(subject: &str, tags: &[String], text: &str) -> Self {
        Self([tokens(subject), tokens(&tags.join(" ")), tokens(text)])
    }

    /// The row's length: its total token count across all three columns.
    fn length(&self) -> u64 {
        self.0.iter().map(|c| c.len() as u64).sum()
    }
}

/// The reader's corpus statistics: the indexed readable records, their total length in tokens,
/// and per phrase how many of them hold it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Corpus {
    /// Count of readable indexed records.
    pub records: u64,
    /// Total tokens across those records.
    pub tokens: u64,
    /// Document frequency per phrase, aligned with the `phrases` slice passed to [`score`].
    pub holding: Vec<u64>,
}

/// FTS5's IDF of a phrase that `holding` of `records` records hold, floored at `1e-6`.
#[allow(clippy::cast_precision_loss)]
fn idf(records: u64, holding: u64) -> f64 {
    let val = ((records as f64 - holding as f64 + 0.5) / (holding as f64 + 0.5)).ln();
    if val > 0.0 { val } else { 1e-6 }
}

/// A matched record's BM25 score, positive (FTS5's `bm25()` is its negation), over `corpus`.
#[allow(clippy::cast_precision_loss)]
#[must_use]
pub fn score(phrases: &[Phrase], corpus: &Corpus, columns: &Columns) -> f64 {
    let average = if corpus.records == 0 {
        0.0
    } else {
        corpus.tokens as f64 / corpus.records as f64
    };
    let length = columns.length() as f64;
    let norm = if average > 0.0 {
        1.0 - B + B * length / average
    } else {
        1.0
    };
    let mut total = 0.0;
    for (phrase, holding) in phrases.iter().zip(&corpus.holding) {
        let mut frequency = 0.0;
        for (c, column) in columns.0.iter().enumerate() {
            if phrase.columns[c] {
                frequency += WEIGHTS[c] * phrase.instances(column) as f64;
            }
        }
        total += idf(corpus.records, *holding) * (frequency * (K1 + 1.0)) / (frequency + K1 * norm);
    }
    total
}

/// A score as the integer its fourth decimal place makes, as `round(bm25(...), 4)` orders.
#[allow(clippy::cast_possible_truncation)]
#[must_use]
pub fn rounded(score: f64) -> i64 {
    (score * 10_000.0).round() as i64
}

/// Sort key for one recall hit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RecallRankKey<'a> {
    /// Four-decimal-place rounded BM25 score from [`rounded`].
    pub score: i64,
    /// Matching version's authority.
    pub authority: Authority,
    /// Matching version's `recorded_at` instant.
    pub recorded_at: Millis,
    /// Record id.
    pub id: &'a str,
}

/// Compare two recall hits in canonical rank order (phase 5 section 9.2):
/// 1. Rounded BM25 score (four decimal places) descending;
/// 2. [`Authority::tier`] ascending;
/// 3. `recorded_at` descending (newest first);
/// 4. Record `id` ascending (UTF-8 byte order).
#[must_use]
pub fn cmp_recall_rank(a: RecallRankKey<'_>, b: RecallRankKey<'_>) -> Ordering {
    b.score
        .cmp(&a.score)
        .then_with(|| a.authority.tier().cmp(&b.authority.tier()))
        .then_with(|| b.recorded_at.cmp(&a.recorded_at))
        .then_with(|| a.id.cmp(b.id))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::memory::Occur;

    fn term(text: &str, field: Option<TermField>, prefix: bool) -> QueryTerm {
        QueryTerm {
            occur: Occur::Should,
            field,
            text: text.to_owned(),
            phrase: text.contains(' '),
            prefix,
        }
    }

    #[test]
    fn phrases_count_stemmed_instances_in_their_columns() {
        let columns = Columns::of(
            "Rollbacks and rollback plans",
            &["deploy".into(), "rollback".into()],
            "a rollback plan, then the rollback",
        );
        assert_eq!(
            Phrase::of(&term("rollbacks", None, false)).instances(&columns.0[0]),
            2
        );
        assert_eq!(
            Phrase::of(&term("rollback plan", None, false)).instances(&columns.0[2]),
            1
        );
        assert_eq!(
            Phrase::of(&term("roll", None, true)).instances(&columns.0[1]),
            1
        );
        let subject_only = Phrase::of(&term("rollback", Some(TermField::Subject), false));
        assert_eq!(subject_only.columns, [true, false, false]);
        assert_eq!(subject_only.field, Some(TermField::Subject));
        assert!(Phrase::of(&term("---", None, false)).is_empty());
    }

    #[test]
    fn the_formula_is_fts5s() {
        // One phrase, one record holding it once in its text, among 10 records of average
        // length 4: FTS5's idf(10, 1) * (1 * 2.2) / (1 + 1.2 * (0.25 + 0.75 * 4 / 4)).
        let phrases = vec![Phrase::of(&term("zebra", None, false))];
        let corpus = Corpus {
            records: 10,
            tokens: 40,
            holding: vec![1],
        };
        let columns = Columns::of("one two", &[], "three zebra");
        let expected = (9.5f64 / 1.5).ln() * 2.2 / (1.0 + 1.2);
        assert!((score(&phrases, &corpus, &columns) - expected).abs() < 1e-12);

        // A phrase every record holds scores at the IDF floor (1e-6).
        let common = Corpus {
            records: 2,
            tokens: 8,
            holding: vec![2],
        };
        let floored = score(&phrases, &common, &columns);
        assert!(floored > 0.0 && floored < 1e-5);
        assert_eq!(rounded(floored), 0);

        // Subject weighs 3, tags 2, text 1.
        let in_subject = Columns::of("zebra x", &[], "y z");
        let in_tags = Columns::of("x y", &["zebra".into()], "z");
        assert!(
            score(&phrases, &corpus, &in_subject) > score(&phrases, &corpus, &in_tags)
                && score(&phrases, &corpus, &in_tags) > score(&phrases, &corpus, &columns)
        );

        // Zero-record corpus uses norm = 1.0 without dividing by zero.
        let empty = Corpus {
            records: 0,
            tokens: 0,
            holding: vec![0],
        };
        assert!(score(&phrases, &empty, &columns).is_finite());

        // Inconsistent holding > records (where ln produces NaN) still floors at 1e-6.
        let inconsistent = Corpus {
            records: 2,
            tokens: 8,
            holding: vec![5],
        };
        let floored_inconsistent = score(&phrases, &inconsistent, &columns);
        assert!(floored_inconsistent.is_finite() && floored_inconsistent > 0.0);
        assert!(floored_inconsistent < 1e-5);
    }

    #[test]
    fn rounding_and_rank_tie_breakers() {
        // Two scores differing below the fourth decimal place round equal.
        assert_eq!(rounded(1.23454), 12_345);
        assert_eq!(rounded(1.23446), 12_345);
        assert_eq!(rounded(1.23456), 12_346);

        let mut keys = [
            RecallRankKey {
                score: 12_345,
                authority: Authority::Agent,
                recorded_at: 200,
                id: "mem-0002",
            },
            RecallRankKey {
                score: 12_345,
                authority: Authority::Agent,
                recorded_at: 200,
                id: "mem-0001",
            },
            RecallRankKey {
                score: 12_345,
                authority: Authority::Agent,
                recorded_at: 300,
                id: "mem-0009",
            },
            RecallRankKey {
                score: 12_345,
                authority: Authority::Person,
                recorded_at: 100,
                id: "mem-0010",
            },
            RecallRankKey {
                score: 12_346,
                authority: Authority::Transcript,
                recorded_at: 50,
                id: "mem-0099",
            },
        ];
        keys.sort_by(|a, b| cmp_recall_rank(*a, *b));
        let ordered: Vec<&str> = keys.iter().map(|k| k.id).collect();
        assert_eq!(
            ordered,
            vec!["mem-0099", "mem-0010", "mem-0009", "mem-0001", "mem-0002"]
        );
    }
}
