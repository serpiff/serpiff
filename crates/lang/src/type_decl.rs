//! Locating the whole declaration of a type by the position of its name
//! (docs/design.md §10, "型の宣言へのピーク", #952).
//!
//! Most languages cut a type into a head unit (the declaration line, its
//! fields, ...) plus one unit per method (docs/design.md §4, "型の head").
//! A peek that resolves onto the type's *name* should show the whole
//! declaration, up to the closing `}`, so the server extends the head unit's
//! end line to the end of [`type_span`](crate::type_span)'s range.
//!
//! From the node at the name's position the walk climbs the ancestors to the
//! smallest node whose kind a language lists as a "type declaration"; the
//! range is returned only if the position is on that declaration's own name.
//! A method name, a field or anything inside a body therefore yields `None`
//! (the server calls this for every definition site, method heads included),
//! and a nested type's name gives the nested type's range only. Because the
//! innermost listed ancestor must have the position on its name, no separate
//! "stop kind" table is needed: a function body, a parameter list, ... never
//! sit on a type's name.
//!
//! The position-to-node part is shared with [`member`](crate::member).

use std::cell::RefCell;
use std::thread::LocalKey;

use tree_sitter::{Node, Parser, Tree};

use crate::member;

/// One language's rules for [`find_with`].
pub(crate) struct TypeTable {
    /// Node kinds that count as a type declaration.
    pub kinds: &'static [&'static str],
    /// The node that spells the type's name, or `None` if this declaration
    /// has none worth peeking at (an anonymous type, a forward declaration).
    pub name: fn(Node) -> Option<Node>,
    /// The last line of the declaration (usually
    /// `partition::end_line` of the node; Python trims trailing comments).
    pub end_line: fn(Node) -> u32,
    /// Syntax-error policy, as in [`member::MemberTable::tolerate_errors`]:
    /// `None` rejects any error in the file; `Some(f)` lets `f(root, src)`
    /// decide, and the type found must then contain no error itself.
    pub tolerate_errors: Option<fn(Node, &[u8]) -> bool>,
}

/// [`TypeTable::name`] for grammars that give the declaration a `name` field.
pub(crate) fn name_field(node: Node) -> Option<Node> {
    node.child_by_field_name("name")
}

/// Shared implementation of [`Language::type_span`](crate::Language::type_span)
/// for languages with a single thread-local parser.
pub(crate) fn find(
    parser: &'static LocalKey<RefCell<Parser>>,
    table: &TypeTable,
    src: &[u8],
    line: u32,
    character: usize,
) -> Option<(u32, u32)> {
    find_with(
        table,
        src,
        line,
        character,
        || parser.with(|p| p.borrow_mut().parse(src, None)),
        |_| true,
    )
}

/// [`find`] with the parse step spelled out, for languages that pick the
/// grammar themselves. `extra_ok(root)` can reject a tree on top of the
/// table's error policy (C++'s "reads silently wrong" check).
pub(crate) fn find_with(
    table: &TypeTable,
    src: &[u8],
    line: u32,
    character: usize,
    parse: impl FnOnce() -> Option<Tree>,
    extra_ok: impl FnOnce(Node) -> bool,
) -> Option<(u32, u32)> {
    member::with_node_at(
        src,
        line,
        character,
        parse,
        |root| {
            (match table.tolerate_errors {
                None => !root.has_error(),
                Some(ok) => ok(root, src),
            }) && extra_ok(root)
        },
        |leaf| {
            let mut node = leaf;
            loop {
                if table.kinds.contains(&node.kind()) {
                    let name = (table.name)(node)?;
                    // `leaf` is the smallest node covering the queried
                    // character: it is on the name iff it lies inside it.
                    if leaf.start_byte() < name.start_byte() || name.end_byte() < leaf.end_byte() {
                        return None;
                    }
                    if table.tolerate_errors.is_some() && node.has_error() {
                        return None;
                    }
                    return Some((node.start_position().row as u32 + 1, (table.end_line)(node)));
                }
                node = node.parent()?;
            }
        },
    )
}

#[cfg(test)]
mod tests {
    use crate::{Outline, outline, type_span};

    /// Calls [`type_span`] at the `nth` (0-based) occurrence of `needle` in
    /// `src`, converting the byte offset into the (1-based line, 0-based
    /// char) pair the API takes.
    fn at_nth(path: &str, src: &str, needle: &str, nth: usize) -> Option<(u32, u32)> {
        let off = src
            .match_indices(needle)
            .nth(nth)
            .unwrap_or_else(|| panic!("no {needle:?} #{nth}"))
            .0;
        let before = &src[..off];
        let line = before.matches('\n').count() as u32 + 1;
        let line_start = before.rfind('\n').map_or(0, |i| i + 1);
        let character = src[line_start..off].chars().count();
        type_span(path, src.as_bytes(), line, character)
    }

    fn at(path: &str, src: &str, needle: &str) -> Option<(u32, u32)> {
        at_nth(path, src, needle, 0)
    }

    /// The type found at `needle` must end where the last unit starting
    /// inside it ends, and the next unit must start after it: the span
    /// covers the head and every member unit `outline` cuts, no more.
    fn assert_covers_units(path: &str, src: &str, needle: &str) {
        let (start, end) = at(path, src, needle).unwrap_or_else(|| panic!("no span at {needle:?}"));
        let Outline::Decls(decls) = outline(path, src.as_bytes()) else {
            panic!("outline failed")
        };
        let inside: Vec<_> = decls
            .iter()
            .filter(|d| d.start_line >= start && d.start_line <= end)
            .collect();
        assert!(inside.len() >= 2, "{path}: head + members expected");
        let last = inside.last().unwrap();
        assert!(
            last.end_line >= end,
            "{path}: last unit {} ends at {} before the type's end {end}",
            last.key,
            last.end_line
        );
        if let Some(next) = decls.iter().find(|d| d.start_line > end) {
            assert!(
                last.end_line < next.start_line,
                "{path}: unit {} overlaps the next one",
                last.key
            );
        }
        // The type's end is the last non-blank line of its last unit (also
        // when no unit follows: the last unit then runs to the file's end).
        let lines: Vec<&str> = src.lines().collect();
        assert!(
            lines[end as usize..last.end_line as usize]
                .iter()
                .all(|l| l.trim().is_empty()),
            "{path}: lines after the type's end are not blank"
        );
    }

    const TS: &str = "/** Doc. */\nexport class Counter {\n  count = 0;\n\n  constructor(n: number) {\n    this.count = n;\n  }\n\n  inc(): void {\n    class Local {}\n    this.count++;\n  }\n\n  static Nested = class {};\n}\n\nfunction after() {}\n";

    #[test]
    fn typescript_name_gives_the_whole_class() {
        for path in ["a.ts", "a.tsx", "a.js", "a.mjs"] {
            let src = if path.ends_with("ts") || path.ends_with("tsx") {
                TS
            } else {
                // JavaScript has no type annotations.
                &TS.replace(": number", "").replace(": void", "")
            };
            assert_eq!(at(path, src, "Counter"), Some((2, 15)), "{path}");
            // A field, a method name, the constructor, a call in a body.
            assert_eq!(at(path, src, "count = 0"), None, "{path}");
            assert_eq!(at(path, src, "inc("), None, "{path}");
            assert_eq!(at(path, src, "constructor"), None, "{path}");
            assert_eq!(at(path, src, "this.count++"), None, "{path}");
            // A class declared in a method body is a type of its own.
            assert_eq!(at(path, src, "Local"), Some((10, 10)), "{path}");
            // Keyword, braces, whitespace and the name's neighbours.
            assert_eq!(at(path, src, "class Counter"), None, "{path}");
            assert_eq!(at(path, src, "function after"), None, "{path}");
        }
    }

    #[test]
    fn typescript_abstract_and_decorated_classes() {
        let src = "@Component({})\nabstract class Base {\n  abstract run(): void;\n}\n\n@Dec\nclass Deco {\n  x = 1;\n}\n\nexport default class {\n  y = 1;\n}\n";
        assert_eq!(at("a.ts", src, "Base"), Some((1, 4)));
        // The decorator is part of the class node itself.
        assert_eq!(at("a.ts", src, "Deco"), Some((6, 9)));
        assert_eq!(at("a.ts", src, "run"), None);
        // Interfaces, enums and aliases are single units: not listed.
        let src = "interface I {\n  a: number;\n}\nenum E { A }\ntype T = number;\n";
        assert_eq!(at("a.ts", src, "I {"), None);
        assert_eq!(at("a.ts", src, "E {"), None);
    }

    #[test]
    fn typescript_nested_types() {
        let src = "class Outer {\n  m() {\n    class Inner {\n      f() {}\n    }\n  }\n}\n";
        assert_eq!(at("a.ts", src, "Outer"), Some((1, 7)));
        assert_eq!(at("a.ts", src, "Inner"), Some((3, 5)));
        assert_eq!(at("a.ts", src, "f()"), None);
    }

    #[test]
    fn typescript_sanity_covers_units() {
        assert_covers_units("a.ts", TS, "Counter");
        assert_covers_units("a.tsx", TS, "Counter");
    }

    const KOTLIN: &str = "/** Doc. */\nclass Counter(val start: Int) {\n    var count = 0\n\n    fun inc() {\n        val local = 1\n    }\n\n    object Singleton {\n        val x = 1\n    }\n\n    companion object Named {\n        const val K = 1\n    }\n\n    companion object {\n        const val Z = 1\n    }\n}\n\nfun after() {}\n";

    #[test]
    fn kotlin_types() {
        for path in ["C.kt", "C.kts"] {
            assert_eq!(at(path, KOTLIN, "Counter"), Some((2, 20)), "{path}");
            assert_eq!(at(path, KOTLIN, "Singleton"), Some((9, 11)));
            assert_eq!(at(path, KOTLIN, "Named"), Some((13, 15)));
            assert_eq!(at(path, KOTLIN, "start"), None);
            assert_eq!(at(path, KOTLIN, "count"), None);
            assert_eq!(at(path, KOTLIN, "inc"), None);
            assert_eq!(at(path, KOTLIN, "local"), None);
            // `companion object` without a name has no name to be on.
            assert_eq!(at(path, KOTLIN, "companion object {"), None);
            assert_eq!(at(path, KOTLIN, "Z = 1"), None);
        }
        assert_covers_units("C.kt", KOTLIN, "Counter");
    }

    const SWIFT: &str = "/// Doc.\nstruct Counter {\n    var count = 0\n\n    func inc() {\n        let local = 1\n    }\n\n    enum Mode {\n        case a, b\n    }\n}\n\nclass K {\n    var k = 1\n}\n\nactor Ac {\n    var n = 0\n}\n\nprotocol P {\n    func pf()\n}\n\nextension Counter {\n    func more() {}\n}\n\nfunc after() {}\n";

    #[test]
    fn swift_types() {
        assert_eq!(at("a.swift", SWIFT, "Counter"), Some((2, 12)));
        assert_eq!(at("a.swift", SWIFT, "Mode"), Some((9, 11)));
        assert_eq!(at("a.swift", SWIFT, "K {"), Some((14, 16)));
        assert_eq!(at("a.swift", SWIFT, "Ac"), Some((18, 20)));
        assert_eq!(at("a.swift", SWIFT, "P {"), Some((22, 24)));
        assert_eq!(at("a.swift", SWIFT, "count"), None);
        assert_eq!(at("a.swift", SWIFT, "inc"), None);
        assert_eq!(at("a.swift", SWIFT, "local"), None);
        assert_eq!(at("a.swift", SWIFT, "pf"), None);
        assert_eq!(at("a.swift", SWIFT, "more"), None);
        // The name in an `extension` line resolves to that extension, which
        // is harmless: resolving a type's name never lands there.
        assert_eq!(at_nth("a.swift", SWIFT, "Counter", 1), Some((26, 28)));
        assert_covers_units("a.swift", SWIFT, "Counter");
    }

    #[test]
    fn swift_tolerates_errors_in_bodies_only() {
        // An error confined to a method body: the outline still works, and
        // the class has an error inside, so no span (like `member_span`).
        let src = "class A {\n    func f() {\n        let x = \n    }\n}\n\nclass B {\n    var b = 1\n}\n";
        assert_eq!(at("a.swift", src, "B {"), Some((7, 9)));
        assert_eq!(at("a.swift", src, "A {"), None);
    }

    const JAVA: &str = "package p;\n\n/** Doc. */\npublic class Counter {\n    int count;\n\n    Counter(int n) {\n        int local = n;\n    }\n\n    void inc() {}\n\n    enum Mode {\n        A, B;\n    }\n\n    static class Inner {\n        int z;\n    }\n\n    interface J { int K = 1; }\n\n    record R(int q) {}\n\n    @interface Ann {\n        int v();\n    }\n}\n";

    #[test]
    fn java_types() {
        assert_eq!(at("C.java", JAVA, "Counter"), Some((4, 28)));
        assert_eq!(at("C.java", JAVA, "Mode"), Some((13, 15)));
        assert_eq!(at("C.java", JAVA, "Inner"), Some((17, 19)));
        assert_eq!(at("C.java", JAVA, "J {"), Some((21, 21)));
        assert_eq!(at("C.java", JAVA, "R("), Some((23, 23)));
        assert_eq!(at("C.java", JAVA, "Ann"), Some((25, 27)));
        assert_eq!(at("C.java", JAVA, "count"), None);
        assert_eq!(at("C.java", JAVA, "Counter(int"), None);
        assert_eq!(at("C.java", JAVA, "inc"), None);
        assert_eq!(at("C.java", JAVA, "local"), None);
        assert_eq!(at("C.java", JAVA, "z;"), None);
        assert_covers_units("C.java", JAVA, "Counter");
    }

    const CSHARP: &str = "namespace N;\n\n/// Doc.\npublic class Counter\n{\n    int count;\n\n    public Counter(int n)\n    {\n        int local = n;\n    }\n\n    void Inc() {}\n\n    struct Pair\n    {\n        public int A;\n    }\n}\n\ninterface I\n{\n    void M();\n}\n\nenum E { A, B }\n\nrecord R(int Q);\n\nrecord struct RS(int Q)\n{\n    int w;\n}\n\nvoid After() {}\n";

    #[test]
    fn csharp_types() {
        let src = CSHARP.replace("\nvoid After() {}\n", "");
        assert_eq!(at("a.cs", &src, "Counter"), Some((4, 19)));
        assert_eq!(at("a.cs", &src, "Pair"), Some((15, 18)));
        assert_eq!(at("a.cs", &src, "I\n"), Some((21, 24)));
        assert_eq!(at("a.cs", &src, "E {"), Some((26, 26)));
        assert_eq!(at("a.cs", &src, "R(int"), Some((28, 28)));
        assert_eq!(at("a.cs", &src, "RS"), Some((30, 33)));
        assert_eq!(at("a.cs", &src, "count"), None);
        assert_eq!(at("a.cs", &src, "Counter(int"), None);
        assert_eq!(at("a.cs", &src, "Inc"), None);
        assert_eq!(at("a.cs", &src, "local"), None);
        assert_eq!(at("a.cs", &src, "A;"), None);
        assert_covers_units("a.cs", &src, "Counter");
    }

    const PYTHON: &str = "\"\"\"Mod.\"\"\"\n\n\n@decorator\nclass Counter:\n    \"\"\"Doc.\"\"\"\n\n    count = 0\n\n    def inc(self):\n        local = 1\n\n    class Inner:\n        z = 1\n\n\ndef after():\n    pass\n";

    #[test]
    fn python_types() {
        assert_eq!(at("a.py", PYTHON, "Counter"), Some((5, 14)));
        assert_eq!(at("a.py", PYTHON, "Inner"), Some((13, 14)));
        assert_eq!(at("a.py", PYTHON, "count"), None);
        assert_eq!(at("a.py", PYTHON, "inc"), None);
        assert_eq!(at("a.py", PYTHON, "local"), None);
        assert_eq!(at("a.py", PYTHON, "decorator"), None);
        assert_eq!(at("a.py", PYTHON, "after"), None);
        assert_covers_units("a.py", PYTHON, "Counter");
    }

    const CPP: &str = "#include <string>\n\n/// Doc.\nclass Counter {\n public:\n  int count;\n\n  Counter(int n) {\n    int local = n;\n  }\n\n  void inc() {}\n\n  struct Inner {\n    int z;\n  };\n\n  enum class Mode { A, B };\n};\n\nstruct Plain {\n  int x;\n};\n\nunion U {\n  int a;\n  float b;\n};\n\nclass Fwd;\n\nvoid after() {}\n";

    #[test]
    fn cpp_types() {
        for path in ["a.cc", "a.cpp", "a.h", "a.hpp"] {
            assert_eq!(at(path, CPP, "Counter"), Some((4, 19)), "{path}");
            assert_eq!(at(path, CPP, "Inner"), Some((14, 16)));
            assert_eq!(at(path, CPP, "Mode"), Some((18, 18)));
            assert_eq!(at(path, CPP, "Plain"), Some((21, 23)));
            assert_eq!(at(path, CPP, "U {"), Some((25, 28)));
            assert_eq!(at(path, CPP, "count"), None);
            assert_eq!(at(path, CPP, "Counter(int"), None);
            assert_eq!(at(path, CPP, "inc"), None);
            assert_eq!(at(path, CPP, "local"), None);
            // A forward declaration has no body.
            assert_eq!(at(path, CPP, "Fwd"), None);
        }
        assert_covers_units("a.cc", CPP, "Counter");
    }

    #[test]
    fn c_types() {
        let src = "struct point {\n  int x;\n  int y;\n};\n\nenum color { RED, GREEN };\n\nunion u { int a; float b; };\n\nint main(void) {\n  struct point p;\n  return 0;\n}\n";
        for path in ["a.c", "a.h"] {
            assert_eq!(at(path, src, "point {"), Some((1, 4)), "{path}");
            assert_eq!(at(path, src, "color"), Some((6, 6)));
            assert_eq!(at(path, src, "u {"), Some((8, 8)));
            assert_eq!(at(path, src, "x;"), None);
            // A use of the type is not its declaration.
            assert_eq!(at(path, src, "point p"), None);
            assert_eq!(at(path, src, "main"), None);
        }
    }

    #[test]
    fn typescript_generics_implements_and_class_expressions() {
        let src = "class Box<T extends object> extends Base<T> implements I, J {\n  v!: T;\n}\n\nconst X = class Named {\n  m() {}\n};\n";
        assert_eq!(at("a.ts", src, "Box"), Some((1, 3)));
        // Type arguments and the heritage clause name other types.
        assert_eq!(at("a.ts", src, "T extends"), None);
        assert_eq!(at("a.ts", src, "Base"), None);
        assert_eq!(at("a.ts", src, "implements"), None);
        assert_eq!(at("a.ts", src, "I,"), None);
        // A class expression is not in the table, named or not.
        assert_eq!(at("a.ts", src, "Named"), None);
        assert_eq!(at("a.ts", src, "X ="), None);
    }

    #[test]
    fn python_trailing_indented_comments_belong_to_the_next_unit() {
        let src = "class A:\n    def f(self): pass\n    # trailing indented\n\ndef g(): ...\n";
        assert_eq!(at("a.py", src, "A:"), Some((1, 2)));
        let src = "class A:\n    def f(self):\n        pass\n        # deep\n    # shallow\n\n# top level\ndef g(): pass\n";
        assert_eq!(at("a.py", src, "A:"), Some((1, 3)));
        assert_covers_units("a.py", src, "A:");
        // Comments between members stay inside.
        let src = "class A:\n    x = 1\n    # between\n    y = 2\n";
        assert_eq!(at("a.py", src, "A:"), Some((1, 4)));
    }

    #[test]
    fn kotlin_interfaces_and_enum_entries() {
        // A Kotlin `interface` is a `class_declaration` with an `interface`
        // keyword: already covered by the table.
        let src = "interface I {\n    fun f()\n    val v: Int\n}\n\nenum class E {\n    A, B;\n    fun g() {}\n}\n";
        assert_eq!(at("C.kt", src, "I {"), Some((1, 4)));
        assert_eq!(at("C.kt", src, "E {"), Some((6, 9)));
        assert_eq!(at("C.kt", src, "f()"), None);
        assert_eq!(at("C.kt", src, "A,"), None);
        assert_eq!(at("C.kt", src, "B;"), None);
        assert_eq!(at("C.kt", src, "g()"), None);
    }

    #[test]
    fn swift_enum_cases_and_typealiases_are_none() {
        let src = "enum E {\n    case a, b\n    typealias T = Int\n}\n";
        assert_eq!(at("a.swift", src, "E {"), Some((1, 4)));
        assert_eq!(at("a.swift", src, "a,"), None);
        assert_eq!(at("a.swift", src, "b\n"), None);
        assert_eq!(at("a.swift", src, "T ="), None);
    }

    #[test]
    fn c_typedefs() {
        let src = "typedef struct {\n  int x;\n} Anon;\n\ntypedef struct S {\n  int y;\n} S;\n";
        for path in ["a.c", "a.h"] {
            // The typedef name is not the type's name; an anonymous struct
            // has none.
            assert_eq!(at(path, src, "Anon"), None, "{path}");
            assert_eq!(at(path, src, "struct {"), None, "{path}");
            assert_eq!(at(path, src, "S {"), Some((5, 7)), "{path}");
            assert_eq!(at_nth(path, src, "S;", 0), None, "{path}");
        }
    }

    #[test]
    fn c_header_that_only_parses_as_c() {
        // `new` / `class` as plain names degrade the C++ grammar, so a `.h`
        // is read with the C grammar (like the outline does).
        let src =
            "struct point {\n  int new;\n  int class;\n};\n\nint f(int new) { return new; }\n";
        assert_eq!(at("a.h", src, "point"), Some((1, 4)));
        assert_eq!(at("a.c", src, "point"), Some((1, 4)));
        assert_eq!(at("a.h", src, "new;"), None);
    }

    #[test]
    fn cpp_macros_and_templates() {
        // The outline blanks export macros (`EXPORT`-like words), keeping
        // positions, so the name after them is still found.
        let src = "template <typename T>\nclass Q_CORE_EXPORT Box : public Base<T> {\n public:\n  T v;\n};\n\ntemplate <class T>\nstruct Tpl {\n  T t;\n};\n\nclass FOO_API Plain {\n  int a;\n};\n";
        for path in ["a.cc", "a.h"] {
            assert_eq!(at(path, src, "Box"), Some((2, 5)), "{path}");
            assert_eq!(at(path, src, "Tpl"), Some((8, 10)), "{path}");
            assert_eq!(at(path, src, "Plain"), Some((12, 14)), "{path}");
            assert_eq!(at(path, src, "Base"), None, "{path}");
            assert_eq!(at(path, src, "Q_CORE_EXPORT"), None, "{path}");
        }
    }

    #[test]
    fn syntax_error_is_none() {
        assert_eq!(at("a.ts", "class C {\n  x = 1;\n", "C {"), None);
        assert_eq!(at("a.js", "class C {\n  x = 1;\n", "C {"), None);
        assert_eq!(at("C.java", "class C { int a; ", "C {"), None);
        assert_eq!(at("C.kt", "class C { val a = ", "C {"), None);
        assert_eq!(at("a.py", "class C:\n    def (:\n", "C:"), None);
        assert_eq!(at("a.cs", "class C { int a; ", "C {"), None);
        assert_eq!(at("a.cc", "class C { int a; ", "C {"), None);
    }

    #[test]
    fn languages_without_a_table_are_none() {
        assert_eq!(
            at(
                "a.go",
                "package p\n\ntype S struct {\n\tA int\n}\n",
                "S struct"
            ),
            None
        );
        assert_eq!(at("a.rs", "struct S {\n    a: i32,\n}\n", "S {"), None);
        assert_eq!(at("a.md", "# S\n\nbody\n", "S"), None);
        assert_eq!(at("a.pl", "package S;\n\nsub f {}\n", "S;"), None);
        assert_eq!(at("a.txt", "class S {}\n", "S"), None);
    }

    #[test]
    fn bad_input_and_out_of_range_positions_are_none() {
        let src = b"class C { x = 1; }\n";
        assert_eq!(type_span("a.ts", src, 1, 6), Some((1, 1)));
        assert_eq!(type_span("a.ts", src, 0, 6), None);
        assert_eq!(type_span("a.ts", src, 5, 0), None);
        assert_eq!(type_span("a.ts", src, 1, 500), None);
        assert_eq!(type_span("a.ts", b"class C {}\xff", 1, 6), None);
        assert_eq!(type_span("a.ts", b"class C {}\0", 1, 6), None);
        // A multi-byte character before the name counts as one character.
        let src = "/* あ */ class C { x = 1; }\n";
        assert_eq!(type_span("a.ts", src.as_bytes(), 1, 14), Some((1, 1)));
        assert_eq!(type_span("a.ts", src.as_bytes(), 1, 15), None);
    }
}
