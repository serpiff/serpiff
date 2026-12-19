//! Prints the Rust dictionary as a JSON array of `{ "key", "name", "en", "ja" }`,
//! in definition order (docs/design.md §44 "並べて確かめる表").

use serpiff_i18n::{Lang, Message};

fn main() {
    let rows: Vec<serde_json::Value> = Message::ALL
        .iter()
        .map(|m| {
            let mut row = serde_json::Map::new();
            row.insert("key".into(), m.key().into());
            row.insert("name".into(), m.name().into());
            for lang in Lang::ALL {
                row.insert(lang.code().into(), m.text(lang).into());
            }
            row.into()
        })
        .collect();
    println!(
        "{}",
        serde_json::to_string_pretty(&rows).expect("serialize the dictionary")
    );
}
