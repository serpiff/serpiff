//! Parsing of `<target>` and `<repo>` arguments (docs/design.md §30
//! "`<target>` と `--type`").

pub use serpiff_core::resolve::RepoRef;
use serpiff_i18n::{Lang, Message};

/// A `--type pr` target: `1`, `#1`, `<repo>#1` or a PR URL.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrTarget {
    pub repo: Option<RepoRef>,
    pub number: u64,
}

fn parse_number(s: &str, whole: &str, lang: Lang) -> Result<u64, String> {
    match s.parse::<u64>() {
        Ok(n) if n > 0 => Ok(n),
        _ => Err(Message::SerpTargetInvalidPr.format(lang, &[("target", whole)])),
    }
}

/// Parses a `--type pr` target.
pub fn parse_pr_target(s: &str, lang: Lang) -> Result<PrTarget, String> {
    let url_rest = s
        .strip_prefix("https://github.com/")
        .or_else(|| s.strip_prefix("http://github.com/"));
    if let Some(rest) = url_rest {
        let segments: Vec<&str> = rest.split('/').collect();
        if let [owner, name, "pull", number, ..] = segments[..] {
            let digits: String = number.chars().take_while(char::is_ascii_digit).collect();
            let repo = format!("{owner}/{name}")
                .parse::<RepoRef>()
                .map_err(|e| e.message(lang))?;
            return Ok(PrTarget {
                repo: Some(repo),
                number: parse_number(&digits, s, lang)?,
            });
        }
        return Err(Message::SerpTargetInvalidPrUrl.format(lang, &[("target", s)]));
    }
    match s.rfind('#') {
        Some(idx) => {
            let (left, right) = (&s[..idx], &s[idx + 1..]);
            let repo = if left.is_empty() {
                None
            } else {
                Some(left.parse::<RepoRef>().map_err(|e| e.message(lang))?)
            };
            Ok(PrTarget {
                repo,
                number: parse_number(right, s, lang)?,
            })
        }
        None => Ok(PrTarget {
            repo: None,
            number: parse_number(s, s, lang)?,
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn repo(owner: Option<&str>, name: &str) -> Option<RepoRef> {
        Some(RepoRef {
            owner: owner.map(str::to_string),
            name: name.to_string(),
        })
    }

    #[test]
    fn bare_number_and_hash_number() {
        assert_eq!(
            parse_pr_target("1", Lang::En).unwrap(),
            PrTarget {
                repo: None,
                number: 1
            }
        );
        assert_eq!(
            parse_pr_target("#12", Lang::En).unwrap(),
            PrTarget {
                repo: None,
                number: 12
            }
        );
    }

    #[test]
    fn repo_hash_number() {
        assert_eq!(
            parse_pr_target("serpiff-examples#1", Lang::En).unwrap(),
            PrTarget {
                repo: repo(None, "serpiff-examples"),
                number: 1
            }
        );
        assert_eq!(
            parse_pr_target("noi/serpiff-examples#7", Lang::En).unwrap(),
            PrTarget {
                repo: repo(Some("noi"), "serpiff-examples"),
                number: 7
            }
        );
    }

    #[test]
    fn url() {
        assert_eq!(
            parse_pr_target("https://github.com/noi/serpiff/pull/434", Lang::En).unwrap(),
            PrTarget {
                repo: repo(Some("noi"), "serpiff"),
                number: 434
            }
        );
        assert_eq!(
            parse_pr_target(
                "https://github.com/noi/serpiff/pull/434/files#diff",
                Lang::En
            )
            .unwrap(),
            PrTarget {
                repo: repo(Some("noi"), "serpiff"),
                number: 434
            }
        );
        assert!(parse_pr_target("https://github.com/noi/serpiff/issues/4", Lang::En).is_err());
    }

    #[test]
    fn rejects_garbage() {
        for bad in ["", "#", "0", "abc", "a/b/c#1", "repo#x", "#-1", "/x#1"] {
            assert!(
                parse_pr_target(bad, Lang::En).is_err(),
                "{bad:?} should be rejected"
            );
        }
    }

    #[test]
    fn a_bad_repo_in_a_target_is_in_the_given_language() {
        let err = parse_pr_target("a/b/c#1", Lang::Ja).unwrap_err();
        assert_eq!(
            err,
            "リポジトリ`a/b/c`は正しくありません。`owner/name`または`name`で書いてください"
        );
        let err = parse_pr_target("a/b/c#1", Lang::En).unwrap_err();
        assert_eq!(
            err,
            "invalid repository `a/b/c`: expected `owner/name` or `name`"
        );
    }

    #[test]
    fn repo_ref_forms() {
        assert_eq!("o/n".parse::<RepoRef>().unwrap().to_string(), "o/n");
        assert_eq!("n".parse::<RepoRef>().unwrap().owner, None);
        assert!("".parse::<RepoRef>().is_err());
        assert!("a/".parse::<RepoRef>().is_err());
        assert!("a/b/c".parse::<RepoRef>().is_err());
    }
}
