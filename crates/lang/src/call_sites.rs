//! Where the names of function calls are in a file (docs/design.md §72,
//! Issue #1266).
//!
//! The server marks calls on the changed lines of a diff's head side with the
//! state of the declaration they call. This module finds the identifiers: one
//! tree walk over the whole tree (skipping subtrees that lie wholly outside
//! the wanted lines), asking the language's `pick` which node, if any, is the
//! name of the call a node makes.

use std::collections::BTreeSet;

use tree_sitter::Node;

/// The name of a function call: the identifier's place on a line.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct CallSite {
    /// 1-based line number of the identifier (identifiers never span lines).
    pub line: u32,
    /// 0-based count of Unicode scalar values from the line's start to the
    /// identifier's first character (the unit of `character` in
    /// [`member_span`](crate::member_span)).
    pub start: usize,
    /// Like `start`, for the end: the identifier is `[start, end)`.
    pub end: usize,
}

impl CallSite {
    /// The column to ask a language server about, in the unit of `start`:
    /// the first character after the last `::` of the name (`line_text`'s
    /// `start..end`), else `start` (also for a name ending in `::`). perl-lsp resolves `Foo::bar(...)` only
    /// when asked at `bar`, not at `Foo`; the names the other languages
    /// pick have no `::`, so there it equals `start`. `start` too when the
    /// range does not fit the line.
    pub fn query_char(&self, line_text: &str) -> usize {
        let name: String = line_text
            .chars()
            .skip(self.start)
            .take(self.end.saturating_sub(self.start))
            .collect();
        if name.chars().count() != self.end.saturating_sub(self.start) {
            return self.start;
        }
        match name.rfind("::") {
            // Nothing after a trailing `::` to ask at.
            Some(i) if i + 2 < name.len() => self.start + name[..i + 2].chars().count(),
            _ => self.start,
        }
    }
}

/// Reads `src` with the tree `parse` makes of it and returns the call sites
/// `pick` finds on the lines in `lines`, in line then column order without
/// duplicates. `parse` is called once, and only if there is something to read.
///
/// Empty if `lines` is empty, `src` is not clean UTF-8 text (or has a NUL),
/// or the parse fails. A syntax error elsewhere does not stop the walk, but
/// the inside of an `ERROR` node is not read (what tree-sitter made of broken
/// text is not a call to trust) and neither is a missing node.
pub(crate) fn collect(
    src: &[u8],
    lines: &BTreeSet<u32>,
    parse: impl FnOnce() -> Option<tree_sitter::Tree>,
    pick: impl Fn(Node) -> Option<Node>,
) -> Vec<CallSite> {
    collect_with_parent(src, lines, parse, |node, _| pick(node))
}

/// [`collect`] for a `pick` that also looks at the node's parent (`None` for
/// the root). The parent comes from the walk's own stack, so asking for it
/// costs nothing, unlike `Node::parent`, which descends from the root.
pub(crate) fn collect_with_parent(
    src: &[u8],
    lines: &BTreeSet<u32>,
    parse: impl FnOnce() -> Option<tree_sitter::Tree>,
    pick: impl for<'a> Fn(Node<'a>, Option<Node<'a>>) -> Option<Node<'a>>,
) -> Vec<CallSite> {
    if lines.is_empty() || crate::partition::validate_text(src).is_err() {
        return Vec::new();
    }
    let Some(tree) = parse() else {
        return Vec::new();
    };

    // (line, byte offset of the line's start, identifier's start byte, end
    // byte). tree-sitter's `column` counts bytes, so the line's start is the
    // node's start minus its column.
    let mut found: Vec<(u32, usize, usize, usize)> = Vec::new();
    let mut cursor = tree.walk();
    // The ancestors of the cursor's node, root first.
    let mut parents: Vec<Node> = Vec::new();
    // Pre-order walk; a skipped node's subtree is not entered.
    'walk: loop {
        let node = cursor.node();
        let row_first = node.start_position().row as u32 + 1;
        let row_last = node.end_position().row as u32 + 1;
        let skip = node.is_error()
            || node.is_missing()
            || lines.range(row_first..=row_last).next().is_none();
        if !skip {
            if let Some(id) = pick(node, parents.last().copied()) {
                let pos = id.start_position();
                let line = pos.row as u32 + 1;
                if id.end_position().row == pos.row
                    && !id.is_missing()
                    && !id.is_error()
                    && lines.contains(&line)
                {
                    found.push((
                        line,
                        id.start_byte() - pos.column,
                        id.start_byte(),
                        id.end_byte(),
                    ));
                }
            }
            if cursor.goto_first_child() {
                parents.push(node);
                continue;
            }
        }
        loop {
            if cursor.goto_next_sibling() {
                continue 'walk;
            }
            if !cursor.goto_parent() {
                break 'walk;
            }
            parents.pop();
        }
    }
    found.sort_unstable();
    found.dedup();

    // Count scalar values incrementally: within a line only the bytes since
    // the previous identifier are read, so a long line costs one pass.
    let mut sites = Vec::with_capacity(found.len());
    let mut at = (0u32, 0usize, 0usize); // line, byte, scalar count there
    for (line, line_start, start, end) in found {
        if at.0 != line {
            at = (line, line_start, 0);
        }
        let (Some(gap), Some(body)) = (src.get(at.1..start), src.get(start..end)) else {
            continue;
        };
        // Both are slices of text `validate_text` accepted, cut at token
        // boundaries, so they are valid UTF-8.
        let (Ok(gap), Ok(body)) = (std::str::from_utf8(gap), std::str::from_utf8(body)) else {
            continue;
        };
        let begin = at.2 + gap.chars().count();
        let len = body.chars().count();
        sites.push(CallSite {
            line,
            start: begin,
            end: begin + len,
        });
        at = (line, end, begin + len);
    }
    sites
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use super::CallSite;

    /// The text of every call site on `lines` (all lines if empty) as
    /// `line:name`, read back through the reported columns.
    fn names(path: &str, src: &str, lines: &[u32]) -> Vec<String> {
        let set: BTreeSet<u32> = if lines.is_empty() {
            (1..=src.split('\n').count() as u32).collect()
        } else {
            lines.iter().copied().collect()
        };
        crate::call_sites(path, src.as_bytes(), &set)
            .into_iter()
            .map(|c| {
                let line = src.split('\n').nth(c.line as usize - 1).unwrap();
                let name: String = line.chars().skip(c.start).take(c.end - c.start).collect();
                format!("{}:{name}", c.line)
            })
            .collect()
    }

    #[test]
    fn go_plain_selector_and_chain() {
        let src = "package p\nfunc g() {\n\tf()\n\ta.b()\n\tpkg.F()\n\ta.b.c()\n}\n";
        assert_eq!(names("a.go", src, &[]), ["3:f", "4:b", "5:F", "6:c"]);
    }

    #[test]
    fn go_generic_instantiation() {
        let src =
            "package p\nfunc g() {\n\tF[T]()\n\tF[A, B]()\n\tpkg.F[A, B]()\n\tpkg.F[T]()\n}\n";
        assert_eq!(names("a.go", src, &[]), ["3:F", "4:F", "5:F", "6:F"]);
    }

    #[test]
    fn go_nested_calls_pick_both() {
        let src = "package p\nfunc g() {\n\tf(g())\n}\n";
        assert_eq!(names("a.go", src, &[]), ["3:f", "3:g"]);
    }

    #[test]
    fn go_other_callees_are_not_picked() {
        let src = "package p\nfunc g() {\n\t(f)()\n\tfunc() {}()\n\t[]byte(x)\n\tx[0]()\n}\n";
        // `x[0]()`: a literal index is not a type argument.
        assert_eq!(names("a.go", src, &[]), Vec::<String>::new());
    }

    #[test]
    fn only_wanted_lines_by_identifier_line() {
        let src = "package p\nfunc g() {\n\tf(\n\t\th(),\n\t)\n\ta.\n\t\tb()\n}\n";
        assert_eq!(names("a.go", src, &[4]), ["4:h"]);
        assert_eq!(names("a.go", src, &[3]), ["3:f"]);
        assert_eq!(names("a.go", src, &[7]), ["7:b"]);
        assert_eq!(names("a.go", src, &[5, 6]), Vec::<String>::new());
    }

    #[test]
    fn several_per_line_in_column_order() {
        let src = "package p\nfunc g() {\n\tf(a.b(), c())\n}\n";
        assert_eq!(names("a.go", src, &[3]), ["3:f", "3:b", "3:c"]);
        let set: BTreeSet<u32> = [3].into();
        let sites = crate::call_sites("a.go", src.as_bytes(), &set);
        assert_eq!(
            sites,
            [
                CallSite {
                    line: 3,
                    start: 1,
                    end: 2
                },
                CallSite {
                    line: 3,
                    start: 5,
                    end: 6
                },
                CallSite {
                    line: 3,
                    start: 10,
                    end: 11
                },
            ]
        );
    }

    #[test]
    fn columns_count_scalar_values_not_bytes() {
        let src = "package p\nfunc g() {\n\ts := \"日本😀\"; f()\n}\n";
        let set: BTreeSet<u32> = [3].into();
        let sites = crate::call_sites("a.go", src.as_bytes(), &set);
        // tab, `s := "日本😀"; ` is 1 + 5 + 5 + 2 = 13 scalars before `f`.
        assert_eq!(
            sites,
            [CallSite {
                line: 3,
                start: 13,
                end: 14
            }]
        );
    }

    #[test]
    fn crlf_does_not_shift_columns() {
        let src = "package p\r\nfunc g() {\r\n\tf()\r\n}\r\n";
        assert_eq!(names("a.go", src, &[]), ["3:f"]);
    }

    #[test]
    fn empty_lines_or_unreadable_source_give_nothing() {
        let none = BTreeSet::new();
        assert!(crate::call_sites("a.go", b"package p\nfunc g() { f() }\n", &none).is_empty());
        let all: BTreeSet<u32> = [1, 2].into();
        assert!(crate::call_sites("a.go", b"package p\nfunc g() { f() }\xff\n", &all).is_empty());
        assert!(crate::call_sites("a.go", b"package p\nfunc g() { f() }\0\n", &all).is_empty());
        assert!(crate::call_sites("a.md", b"f()\n", &all).is_empty());
        assert!(crate::call_sites("a.rs", b"fn g() { f() }\xff\n", &all).is_empty());
        assert!(crate::call_sites("README", b"f()\n", &all).is_empty());
    }

    #[test]
    fn syntax_error_elsewhere_keeps_the_good_calls() {
        let src = "package p\nfunc g() {\n\tf()\n}\nfunc h( {\n\tk()\n}\nfunc i() {\n\tm()\n}\n";
        let found = names("a.go", src, &[]);
        assert!(found.contains(&"3:f".to_string()), "{found:?}");
        assert!(found.contains(&"9:m".to_string()), "{found:?}");
        // The inside of an ERROR node is not read.
        let ts = "f();\nlet x = a b c d(e(;\nk();\n";
        assert_eq!(names("a.ts", ts, &[]), ["1:f", "3:k"]);
    }

    #[test]
    fn go_type_arguments_with_composite_types() {
        let src = "package p\nfunc g() {\n\tF[[]int]()\n\tpkg.F[map[K]V]()\n\tnew(T)\n\tmake([]int, 3)\n}\n";
        assert_eq!(names("a.go", src, &[]), ["3:F", "4:F", "5:new", "6:make"]);
    }

    #[test]
    fn go_generic_calls_read_as_conversions_to_a_generic_type() {
        let src = "package p\nfunc g() {\n\tb := Wrap[int](Fact(3))\n\tpkg.Wrap[int](x)\n\tWrap[[]int](x)\n\tWrap[int, string](x)\n\tWrap[map[K]V](x)\n\tWrap[pkg.T](x)\n\tWrap[*T](x)\n\t[]byte(x)\n}\n";
        assert_eq!(
            names("a.go", src, &[]),
            [
                "3:Wrap", "3:Fact", "4:Wrap", "5:Wrap", "6:Wrap", "7:Wrap", "8:Wrap", "9:Wrap"
            ]
        );
    }

    #[test]
    fn go_literal_index_is_not_a_type_argument() {
        let src = "package p\nfunc g() {\n\tx[0]()\n\thandlers[\"a\"]()\n\tm[k]()\n}\n";
        assert_eq!(names("a.go", src, &[]), ["5:m"]);
    }

    #[test]
    fn scattered_lines_skip_the_ones_between() {
        let src = "package p\nfunc g() {\n\tf()\n\th()\n\n\tj()\n\n\n\tk()\n}\n";
        assert_eq!(names("a.go", src, &[3, 9]), ["3:f", "9:k"]);
    }

    #[test]
    fn empty_source_and_lines_past_the_end() {
        let set: BTreeSet<u32> = [1, 5].into();
        assert!(crate::call_sites("a.go", b"", &set).is_empty());
        assert!(crate::call_sites("a.ts", b"", &set).is_empty());
        let past: BTreeSet<u32> = [50].into();
        assert!(crate::call_sites("a.go", b"package p\nfunc g() { f() }\n", &past).is_empty());
    }

    #[test]
    fn a_long_line_is_counted_in_one_pass_and_in_order() {
        let src = format!("{}\n", "é(); ".repeat(2000));
        let set: BTreeSet<u32> = [1].into();
        let sites = crate::call_sites("a.js", src.as_bytes(), &set);
        assert_eq!(sites.len(), 2000);
        for (i, c) in sites.iter().enumerate() {
            assert_eq!((c.start, c.end), (i * 5, i * 5 + 1));
        }
    }

    #[test]
    fn ts_method_chain_over_lines_goes_by_the_identifier_line() {
        let src = "foo\n  .bar()\n  .baz()\n";
        assert_eq!(names("a.ts", src, &[2]), ["2:bar"]);
        assert_eq!(names("a.ts", src, &[3]), ["3:baz"]);
        assert_eq!(names("a.ts", src, &[1]), Vec::<String>::new());
    }

    #[test]
    fn ts_optional_call_and_non_null_forms() {
        let src = "f?.();\na.b?.();\nnew Foo<T>();\na!.b();\na.b!();\n";
        assert_eq!(names("a.ts", src, &[]), ["1:f", "2:b", "3:Foo", "4:b"]);
    }

    #[test]
    fn ts_calls() {
        let src = "f();\na.b();\na?.b();\nnew Foo();\nnew a.Foo();\nf<T>();\na.b<T>();\nf()();\nnew Foo;\n";
        assert_eq!(
            names("a.ts", src, &[]),
            [
                "1:f", "2:b", "3:b", "4:Foo", "5:Foo", "6:f", "7:b", "8:f", "9:Foo"
            ]
        );
    }

    #[test]
    fn ts_keywords_and_odd_callees_are_not_picked() {
        let src = "class A extends B {\n  m() {\n    super();\n    super.m();\n    import('x');\n    a[0]();\n    (f)();\n  }\n}\n";
        assert_eq!(names("a.ts", src, &[]), ["4:m"]);
    }

    #[test]
    fn ts_private_member_and_tagged_template() {
        let src = "class A {\n  m() {\n    this.#b();\n    tag`x`;\n    a.tag`y`;\n  }\n}\n";
        assert_eq!(names("a.ts", src, &[]), ["3:#b", "4:tag", "5:tag"]);
    }

    #[test]
    fn tsx_and_js_use_the_same_rules() {
        let tsx = "const x = <div onClick={() => go(a.b())} />;\n";
        assert_eq!(names("a.tsx", tsx, &[]), ["1:go", "1:b"]);
        let js = "f();\nnew Foo();\na?.b();\n";
        for path in ["a.js", "a.jsx", "a.mjs", "a.cjs"] {
            assert_eq!(names(path, js, &[]), ["1:f", "2:Foo", "3:b"], "{path}");
        }
    }

    #[test]
    fn ts_columns_count_scalar_values() {
        let src = "const s = '日本😀'; f();\n";
        let set: BTreeSet<u32> = [1].into();
        let sites = crate::call_sites("a.ts", src.as_bytes(), &set);
        assert_eq!(
            sites,
            [CallSite {
                line: 1,
                start: 17,
                end: 18
            }]
        );
    }

    #[test]
    fn ts_calls_inside_strings_and_comments_are_not_picked() {
        let src = "// f()\nconst s = 'g()';\nconst t = `${h()}`;\n";
        assert_eq!(names("a.ts", src, &[]), ["3:h"]);
    }

    #[test]
    fn rust_picks_the_called_name() {
        let src = "\
fn g() {
    f();
    Foo(1);
    Self(1);
    a::b::c();
    Foo::new();
    crate::m::h();
    self::k();
    super::u();
    E::V(1);
    Vec::<T>::new();
    <T as Tr>::q();
    a.b();
    self.s();
    foo::<T>();
    a::b::<T>();
    a.d::<T>();
    f()();
    r#type();
    a()?.b();
    a().await?.c();
    async { f().await }.await;
    Some(x);
    Foo::<T>::bar::<U>();
    <T as Tr<U>>::f::<V>();
}
";
        assert_eq!(
            names("a.rs", src, &[]),
            [
                "2:f",
                "3:Foo",
                "4:Self",
                "5:c",
                "6:new",
                "7:h",
                "8:k",
                "9:u",
                "10:V",
                "11:new",
                "12:q",
                "13:b",
                "14:s",
                "15:foo",
                "16:b",
                "17:d",
                "18:f",
                "19:r#type",
                "20:a",
                "20:b",
                "21:a",
                "21:c",
                "22:f",
                "23:Some",
                "24:bar",
                "25:f"
            ]
        );
    }

    #[test]
    fn rust_does_not_pick_unnamed_callees() {
        let src = "\
fn g() {
    t.0();
    a::super();
    (self.cb)();
    (|| 1)();
    v[0]();
    Foo { a: 1 };
    let _ = a + b;
}
";
        assert_eq!(names("a.rs", src, &[]), Vec::<String>::new());
    }

    #[test]
    fn rust_macros_are_marked_on_the_name() {
        let src = "fn g() {\n    m!(1);\n    a::n![2];\n    s! { 3 }\n}\n";
        assert_eq!(names("a.rs", src, &[]), ["2:m", "3:n", "4:s"]);
        let set: BTreeSet<u32> = [2].into();
        assert_eq!(
            crate::call_sites("a.rs", src.as_bytes(), &set),
            [CallSite {
                line: 2,
                start: 4,
                end: 5
            }]
        );
    }

    #[test]
    fn rust_does_not_read_inside_macros_or_attributes() {
        let src = "\
#[derive(Debug)]
macro_rules! m { () => { f() } }
fn g() {
    assert_eq!(f(x), 1);
    format!(\"{}\", h());
}
";
        assert_eq!(names("a.rs", src, &[]), ["4:assert_eq", "5:format"]);
    }

    #[test]
    fn rust_method_chain_over_lines() {
        let src = "fn g() {\n    x\n        .a()\n        .b::<T>()\n        .c();\n}\n";
        assert_eq!(names("a.rs", src, &[]), ["3:a", "4:b", "5:c"]);
        assert_eq!(names("a.rs", src, &[4]), ["4:b"]);
    }

    #[test]
    fn rust_syntax_error_keeps_calls_outside_the_error() {
        let src = "fn g() {\n    f();\n}\nfn h( {\n    k();\n}\nfn i() {\n    m();\n}\n";
        let found = names("a.rs", src, &[]);
        assert!(found.contains(&"2:f".to_string()), "{found:?}");
        assert!(found.contains(&"8:m".to_string()), "{found:?}");
    }

    #[test]
    fn rust_does_not_read_inside_an_error_node() {
        // The broken `fn g` makes one ERROR node that swallows `e(` and the
        // later `k()`; only `f()` before it is read.
        let src = "fn a() { f(); }\nfn g() {\n    let x = a b c d(e(\n}\nfn h() { k(); }\n";
        assert_eq!(names("a.rs", src, &[]), ["1:f"]);
    }

    #[test]
    fn py_plain_instantiation_print_and_attribute_chain() {
        let src = "f()\nFoo(1)\nprint(x)\na.b()\na.b.c()\nsuper().m()\nexec(s)\n";
        assert_eq!(
            names("a.py", src, &[]),
            [
                "1:f", "2:Foo", "3:print", "4:b", "5:c", "6:super", "6:m", "7:exec"
            ]
        );
    }

    #[test]
    fn py_subscript_callee() {
        let src = "Box[int](x)\nm[k]()\na.b[T]()\nBox[int, str]()\n";
        assert_eq!(names("a.py", src, &[]), ["1:Box", "2:m", "3:b", "4:Box"]);
    }

    #[test]
    fn py_literal_index_is_not_a_call_of_a_name() {
        let src = "h[0]()\nh[\"k\"]()\nh[-1]()\nh[1:2]()\nh[None]()\nh[0, T]()\nh[1.5]()\nh[True]()\nh[...]()\nh[\"a\" \"b\"]()\n";
        assert_eq!(names("a.py", src, &[]), Vec::<String>::new());
    }

    #[test]
    fn py_index_that_is_not_a_bare_literal_is_named() {
        let src = "h[-x]()\nh[(0)]()\nh[(0, 1)]()\n";
        assert_eq!(names("a.py", src, &[]), ["1:h", "2:h", "3:h"]);
    }

    #[test]
    fn py_parenthesized_and_called_callee() {
        let src = "(f)()\n(lambda: 1)()\nf()()\n";
        assert_eq!(names("a.py", src, &[]), ["3:f"]);
    }

    #[test]
    fn py_decorators() {
        let src = "@app.route(\"/\")\n@property\ndef f(): pass\n";
        assert_eq!(names("a.py", src, &[]), ["1:route"]);
    }

    #[test]
    fn py_class_bases_and_match_patterns_are_not_calls() {
        let src = "class A(B):\n    pass\nmatch p:\n    case Point(x=0):\n        pass\n";
        assert_eq!(names("a.py", src, &[]), Vec::<String>::new());
    }

    #[test]
    fn py_fstring_calls_picked_strings_and_comments_not() {
        let src = "s = f\"{g(1)} {a.h()}\"\nt = \"k()\"\n# m()\n";
        assert_eq!(names("a.py", src, &[]), ["1:g", "1:h"]);
    }

    #[test]
    fn py_stub_file() {
        let src = "def f(x: int) -> int: ...\ng()\n";
        assert_eq!(names("a.pyi", src, &[]), ["2:g"]);
    }

    #[test]
    fn py_lines_filter() {
        let src = "f()\ng()\nh()\n";
        assert_eq!(names("a.py", src, &[2]), ["2:g"]);
    }

    #[test]
    fn py_columns_count_scalar_values() {
        let src = "s = \"日本😀\"; f()\n";
        let set: BTreeSet<u32> = [1].into();
        let sites = crate::call_sites("a.py", src.as_bytes(), &set);
        assert_eq!(
            sites,
            [CallSite {
                line: 1,
                start: 11,
                end: 12
            }]
        );
    }

    #[test]
    fn py_syntax_error_range_is_not_read() {
        let broken = "g()\nx = (k(1)\nh()\n";
        let got = names("a.py", broken, &[]);
        assert!(got.contains(&"1:g".to_string()), "{got:?}");
        assert!(!got.contains(&"2:k".to_string()), "{got:?}");
    }

    #[test]
    fn py_argument_and_expression_forms() {
        let src = "print(a, b)\nprint(*a)\nprint x\nasync def t():\n    await f()\nf(x for x in y)\nl = lambda: f()\n[f(x) for x in y]\nf(g())\ndef d(x: T = g()) -> h(): ...\nmatch(x)\ntype(x)\n";
        assert_eq!(
            names("a.py", src, &[]),
            [
                "1:print", "2:print", "5:f", "6:f", "7:f", "8:f", "9:f", "9:g", "10:g", "10:h",
                "11:match", "12:type"
            ]
        );
    }

    #[test]
    fn py_reads_calls_by_extension() {
        assert!(crate::reads_calls("a.py"));
        assert!(crate::reads_calls("x/a.pyi"));
        assert!(!crate::reads_calls("a.PY"));
        assert!(!crate::reads_calls("a.pyc"));
    }

    fn cs_body(stmts: &str) -> String {
        format!("class A {{\n{stmts}\n}}\n")
    }

    #[test]
    fn cs_calls() {
        let src = cs_body(
            "void M() {\n  F();\n  F<T>();\n  a.M();\n  this.M();\n  base.M();\n  p->M();\n  a.M<T>();\n  A.B.F<T>();\n  a?.M();\n  a?.b?.M();\n  a?.b.M();\n  a?.M<T>();\n  global::N.F();\n}",
        );
        assert_eq!(
            names("a.cs", &src, &[]),
            [
                "3:F", "4:F", "5:M", "6:M", "7:M", "8:M", "9:M", "10:F", "11:M", "12:M", "13:M",
                "14:M", "15:F"
            ]
        );
    }

    #[test]
    fn cs_object_creation() {
        let src = cs_body(
            "void M() {\n  var a = new Foo(1);\n  var b = new Foo { X = 1 };\n  var c = new A.Foo<T>();\n  var d = new Foo<T>();\n  var e = new global::Foo();\n}",
        );
        assert_eq!(
            names("a.cs", &src, &[]),
            ["3:Foo", "4:Foo", "5:Foo", "6:Foo", "7:Foo"]
        );
    }

    #[test]
    fn cs_nameof_is_an_ordinary_call() {
        assert_eq!(
            names("a.cs", &cs_body("string s = nameof(x);"), &[]),
            ["2:nameof"]
        );
    }

    #[test]
    fn cs_odd_callees_and_types_are_not_picked() {
        let src = "class A : B {\n  A() : base(1) { }\n  A(int a) : this() { }\n  void M() {\n    a[0]();\n    a?[0]();\n    a?.b?[0]();\n    (f)();\n    F()();\n    ((Action)f)();\n    var a = new();\n    var b = new { X = 1 };\n    var c = new int[3];\n    var d = new int();\n    var e = new Foo?();\n    var f = new (int, int)();\n    var g = new Foo[2];\n  }\n  [Attr(1)] void N() { }\n}\nclass C(int x) : B(x) { }\n";
        assert_eq!(names("a.cs", src, &[]), ["9:F"]);
    }

    #[test]
    fn cs_multiline_chain_marks_the_identifier_line() {
        let src = cs_body("void M() {\n  a\n    .B()\n    .C<T>(\n      1);\n  x\n    ?.D();\n}");
        assert_eq!(names("a.cs", &src, &[]), ["4:B", "5:C", "8:D"]);
        assert_eq!(names("a.cs", &src, &[5]), ["5:C"]);
    }

    #[test]
    fn cs_lambdas_local_functions_and_interpolation() {
        let src = cs_body(
            "void M() {\n  Action f = () => H();\n  void L() { K(); }\n  var s = $\"{F()} {a.G()}\";\n}",
        );
        assert_eq!(names("a.cs", &src, &[]), ["3:H", "4:K", "5:F", "5:G"]);
    }

    #[test]
    fn cs_lines_filter_and_error_regions() {
        let src = cs_body("void M() {\n  F();\n  G();\n  H();\n}");
        assert_eq!(names("a.cs", &src, &[4]), ["4:G"]);
        assert_eq!(names("a.cs", &src, &[3, 5]), ["3:F", "5:H"]);
        // a statement the grammar cannot read is an ERROR: its calls are not picked
        let broken = cs_body("void M() {\n  F();\n  global::G();\n  H();\n}");
        // (`global::G()` is not C#: `global::` names a namespace or type. 0.23.5
        // reads it as an ERROR that also covers `H()`)
        assert_eq!(names("a.cs", &broken, &[]), ["3:F"]);
    }

    #[test]
    fn cs_strings_comments_and_columns() {
        let src = "class A { void M() { var s = \"日本😀\"; /* f() */ F(); } }\n// G()\n";
        let set: BTreeSet<u32> = [1].into();
        let sites = crate::call_sites("a.cs", src.as_bytes(), &set);
        assert_eq!(
            sites,
            [CallSite {
                line: 1,
                start: 46,
                end: 47
            }]
        );
    }

    #[test]
    fn cs_more_picked_forms() {
        let src = cs_body(
            "async Task M() {\n  var a = new Foo.Bar();\n  var b = new A::B();\n  await a.FAsync();\n  @F();\n  a!.M();\n  checked(F());\n}",
        );
        assert_eq!(
            names("a.cs", &src, &[]),
            ["3:Bar", "4:B", "5:FAsync", "6:@F", "7:M", "8:F"]
        );
    }

    #[test]
    fn cs_more_not_picked_forms() {
        let src = "class A {\n  unsafe void M() {\n    F!();\n    a.M!();\n    a?.M!();\n    var a = stackalloc int[3];\n    var b = new Foo*();\n    var c = typeof(T);\n    var d = default(T);\n    var e = sizeof(int);\n  }\n}\n";
        assert_eq!(names("a.cs", src, &[]), Vec::<String>::new());
    }

    #[test]
    fn cs_positional_patterns_read_as_invocations_are_picked() {
        let src = cs_body(
            "void M(object o) {\n  var a = o is Point(1, 2);\n  var b = o is global::P(1);\n  switch (o) {\n    case N.Foo(1):\n      break;\n  }\n  var c = o switch { Bar(1) => 0, _ => 1 };\n}",
        );
        assert_eq!(
            names("a.cs", &src, &[]),
            ["3:Point", "4:P", "6:Foo", "9:Bar"]
        );
    }

    #[test]
    fn cs_patterns_that_are_not_invocations_are_not_picked() {
        let src = cs_body(
            "void M(object o) {\n  switch (o) {\n    case Foo():\n      break;\n  }\n  var a = o is Foo(1) p;\n  var b = o is Foo(var x, _);\n}",
        );
        assert_eq!(names("a.cs", &src, &[]), Vec::<String>::new());
    }

    #[test]
    fn cs_expression_contexts_are_picked() {
        let src = "class A {\n  void M(object o) {\n    var a = x with { Y = F() };\n    var b = [G()];\n    var c = from i in xs select H(i);\n    var d = o switch { _ => J() };\n#if DEBUG\n    K();\n#endif\n    __arglist(1);\n  }\n}\n";
        assert_eq!(
            names("a.cs", src, &[]),
            ["3:F", "4:G", "5:H", "6:J", "8:K", "10:__arglist"]
        );
    }

    #[test]
    fn cs_conditional_access_then_index_is_not_picked() {
        assert_eq!(
            names("a.cs", &cs_body("void M() {\n  a?.b[0]();\n}"), &[]),
            Vec::<String>::new()
        );
    }

    /// `names` of a C++ body's statements, wrapped in a function.
    fn cpp_body(path: &str, body: &str) -> Vec<String> {
        let src = format!("void t() {{\n{body}\n}}\n");
        names(path, &src, &[])
            .into_iter()
            .map(|n| {
                let (line, name) = n.split_once(':').unwrap();
                format!("{}:{name}", line.parse::<u32>().unwrap() - 1)
            })
            .collect()
    }

    #[test]
    fn cpp_calls_are_picked() {
        let cases: &[(&str, &str)] = &[
            ("f(x);", "f"),
            ("MAX(a, b);", "MAX"),
            ("Foo(1);", "Foo"),
            ("a.f();", "f"),
            ("p->f();", "f"),
            ("this->f();", "f"),
            ("a.get<0>();", "get"),
            ("a.template get<0>();", "get"),
            ("ns::f();", "f"),
            ("A::B::f();", "f"),
            ("::f();", "f"),
            ("std::make_unique<Foo>(1);", "make_unique"),
            ("A::template f<T>();", "f"),
            ("f<int>(x);", "f"),
            ("new Foo(1);", "Foo"),
            ("new ns::Foo;", "Foo"),
            ("new Foo<T>();", "Foo"),
            ("auto x = Foo{1};", "Foo"),
            ("auto x = ns::Foo{1};", "Foo"),
            ("p->ns::f();", "f"),
        ];
        for (body, want) in cases {
            assert_eq!(cpp_body("a.cpp", body), [format!("1:{want}")], "{body}");
        }
        assert_eq!(cpp_body("a.cpp", "f(g());"), ["1:f", "1:g"]);
        assert_eq!(cpp_body("a.cpp", "f()();"), ["1:f"]);
    }

    #[test]
    fn cpp_non_calls_are_not_picked() {
        let cases = [
            "auto x = static_cast<int>(y);",
            "auto x = dynamic_cast<B*>(y);",
            "auto x = const_cast<int&>(y);",
            "auto x = reinterpret_cast<char*>(y);",
            "auto x = typeid(y);",
            "auto x = int(y);",
            "A::operator+();",
            "a.operator+(b);",
            "p->~Foo();",
            "(f)();",
            "[]{}();",
            "a[0]();",
            "Foo f(1);",
            "Foo f{1};",
            "delete p;",
            "co_await x;",
            "auto x = 1_km;",
            "auto s = \"f(x)\"; // g(y)",
            "/* h(z) */",
        ];
        for body in cases {
            assert_eq!(cpp_body("a.cpp", body), Vec::<String>::new(), "{body}");
        }
        assert_eq!(cpp_body("a.cpp", "throw Err(f());"), ["1:Err", "1:f"]);
        assert_eq!(cpp_body("a.cpp", "Foo x(g(1));"), ["1:g"]);
        assert_eq!(cpp_body("a.cpp", "Foo y{g(1)};"), ["1:g"]);
        // `Foo x(g());` is read as the declaration of a function taking a
        // function: `g()` is a parameter there, not a call (accepted limit).
        assert_eq!(cpp_body("a.cpp", "Foo x(g());"), Vec::<String>::new());
    }

    #[test]
    fn cpp_preprocessor_conditions_are_not_picked() {
        let src = "#include <a>\n#if FOO(1) && defined(X)\nint a;\n#elif defined(Y) || BAR(2)\nint b;\n#endif\n#if __has_include(<x>)\n#endif\n#include INC(a)\nvoid g() { h(); }\n";
        assert_eq!(names("a.cpp", src, &[]), ["10:h"]);
    }

    #[test]
    fn cpp_member_initializers_are_not_picked() {
        let src = "struct S : B {\n  S() : a(1), B(2) { f(); }\n  int a;\n};\n";
        assert_eq!(names("a.cpp", src, &[]), ["2:f"]);
    }

    #[test]
    fn c_calls() {
        let src = "void t(void) {\n  f(x);\n  s.f();\n  p->ops->read(p);\n  MAX(a,b);\n  struct p v = (struct p){1};\n}\n";
        assert_eq!(names("a.c", src, &[]), ["2:f", "3:f", "4:read", "5:MAX"]);
        assert_eq!(names("a.h", src, &[]), ["2:f", "3:f", "4:read", "5:MAX"]);
    }

    #[test]
    fn cpp_extensions_use_the_same_rules() {
        let src = "void t() { a.f(); new Foo(1); ns::g<int>(); }\n";
        for path in [
            "a.cpp", "a.cc", "a.cxx", "a.c++", "a.hpp", "a.hh", "a.hxx", "a.h++", "a.ipp", "a.inl",
            "a.tpp", "a.cppm", "a.h",
        ] {
            assert_eq!(names(path, src, &[]), ["1:f", "1:Foo", "1:g"], "{path}");
        }
        assert!(names("a.C", src, &[]).is_empty());
        // `.c` reads with the C grammar first and gives the same answer for
        // text both grammars read.
        assert_eq!(names("a.c", "void t(void) { a.f(); }\n", &[]), ["1:f"]);
    }

    #[test]
    fn cpp_columns_survive_the_preprocessor() {
        // Attribute macros and a lone `FOO(x)` line are blanked before the
        // parse; a multibyte letter inside them must not shift later columns.
        let src = "class DLL_API(日本語) Foo {\n  Q_OBJECT\n  void m() { 日本語_f(1); 😀(); g(); }\n};\n\
                   void t() {\n  MACRO(日本語)\n  int 日 = 1; f(日);\n}\n";
        assert_eq!(names("a.cpp", src, &[]), ["3:日本語_f", "3:g", "7:f"]);
    }

    #[test]
    fn cpp_multiline_call_marks_the_identifier_line() {
        let src = "void t() {\n  obj\n    .method(\n      1,\n      2);\n}\n";
        assert_eq!(names("a.cpp", src, &[]), ["3:method"]);
        assert_eq!(names("a.cpp", src, &[2]), Vec::<String>::new());
    }

    #[test]
    fn cpp_calls_outside_a_syntax_error_are_picked() {
        let src = "void a() { f(1); }\nint b = ;;; )))\nvoid c() { g(2); }\n";
        let got = names("a.cpp", src, &[]);
        assert!(got.contains(&"1:f".to_string()), "{got:?}");
        assert!(got.contains(&"3:g".to_string()), "{got:?}");
    }

    #[test]
    fn cpp_templated_operators_are_not_names() {
        let none = Vec::<String>::new();
        assert_eq!(cpp_body("a.cpp", "a.operator()<T>();"), none);
        assert_eq!(cpp_body("a.cpp", "p->template operator+<T>(b);"), none);
        assert_eq!(cpp_body("a.cpp", "operator+<T>(a, b);"), none);
    }

    #[test]
    fn cpp_keyword_like_calls_are_not_picked() {
        let none = Vec::<String>::new();
        assert_eq!(cpp_body("a.cpp", "bool b = noexcept(f());"), ["1:f"]);
        assert_eq!(
            cpp_body("a.cpp", "static_assert(sizeof(int) == 4, \"x\");"),
            none
        );
        assert_eq!(cpp_body("a.c", "_Static_assert(1, \"x\");"), none);
    }

    #[test]
    fn cpp_qualified_destructor_calls_are_not_picked() {
        let none = Vec::<String>::new();
        assert_eq!(cpp_body("a.cpp", "a.Foo::~Foo();"), none);
        assert_eq!(cpp_body("a.cpp", "a.B::~B();"), none);
    }

    #[test]
    fn cpp_dependent_member_templates_are_picked() {
        assert_eq!(cpp_body("a.cpp", "a.B::template f<int>();"), ["1:f"]);
    }

    #[test]
    fn cpp_trailing_declarator_macro_is_not_picked() {
        let src = "void f(void) MACRO(1);\nvoid g() { h(); }\n";
        assert_eq!(names("a.c", src, &[]), ["2:h"]);
    }

    #[test]
    fn cpp_qt_signal_emits_are_not_picked() {
        // tree-sitter-cpp reads them as declarations: an accepted limit.
        let src = "void S::m() {\n  Q_EMIT changed(1);\n  emit changed(2);\n}\n";
        assert_eq!(names("a.cpp", src, &[]), Vec::<String>::new());
    }

    #[test]
    fn cpp_chain_after_a_broken_link_is_still_picked() {
        // The ERROR belongs to the inner call `add(x y)`; `build` is read.
        let got = cpp_body("a.cpp", "b.add(x y).build();");
        assert!(got.contains(&"1:build".to_string()), "{got:?}");
    }

    #[test]
    fn cpp_attribute_arguments_are_not_calls() {
        let src = "void f(int, ...) __attribute__((format(printf, 1, 2)));\n\
                   struct S { int a __attribute__((aligned(16))); };\n\
                   [[deprecated(msg(1))]] void g();\n\
                   void t() { h(); }\n";
        assert_eq!(names("a.cpp", src, &[]), ["4:h"]);
        assert_eq!(names("a.c", src, &[]), ["4:h"]);
    }

    #[test]
    fn cpp_preprocessor_corner_cases_are_not_picked() {
        let none = Vec::<String>::new();
        let src = "void t() {\n#if A(1)\n  x();\n#elif defined(B) || C(2)\n  y();\n#endif\n}\n";
        assert_eq!(names("a.cpp", src, &[]), ["3:x", "5:y"]);
        let src = "struct S {\n#if A(1)\n  int a;\n#elif B(2)\n  int b;\n#endif\n};\n";
        assert_eq!(names("a.cpp", src, &[]), none);
        let src = "#if A && \\\n    F(1)\nint a;\n#endif\n";
        assert_eq!(names("a.cpp", src, &[]), none);
        let src = "#define M(x) f(x)\n#define N g(1)\nvoid t() { h(); }\n";
        assert_eq!(names("a.cpp", src, &[]), ["3:h"]);
    }

    #[test]
    fn swift_reads_calls_by_extension() {
        assert!(crate::reads_calls("a.swift"));
        assert!(crate::reads_calls("x/Sources/a.swift"));
        assert!(!crate::reads_calls("a.SWIFT"));
        assert!(!crate::reads_calls("a.swiftmodule"));
    }

    #[test]
    fn swift_picked_forms() {
        let src = "func g() {\n  f()\n  Foo(1)\n  foo { }\n  foo(1) { _ in }\n  foo?()\n  a.b()\n  a?.b()\n  a?.b?.c()\n  self.f()\n  super.f()\n  Foo.make()\n  Foo.init(x)\n  super.init(x)\n  a.b { }\n  a.b.c(1)\n}\n";
        assert_eq!(
            names("a.swift", src, &[]),
            [
                "2:f", "3:Foo", "4:foo", "5:foo", "6:foo", "7:b", "8:b", "9:c", "10:f", "11:f",
                "12:make", "13:init", "14:init", "15:b", "16:c"
            ]
        );
    }

    #[test]
    fn swift_implicit_member_constructor_and_macro() {
        let src = "func g() {\n  let a: T = .init(x)\n  let b: T = .make()\n  r = .success(v)\n  let c = Foo<Int>(x)\n  let d = A.B<T>()\n  let e = #stringify(x)\n  #warning(\"x\")\n  #stringify(1)\n}\n";
        assert_eq!(
            names("a.swift", src, &[]),
            [
                "2:init",
                "3:make",
                "4:success",
                "5:Foo",
                "6:B",
                "7:stringify",
                "9:stringify"
            ]
        );
    }

    #[test]
    fn swift_subscripts_and_odd_callees_are_not_picked() {
        let src = "func g() {\n  a[0]\n  a[k]\n  a.b[0]\n  t.0()\n  let q = [Int]()\n  let r = [K: V]()\n  (f)()\n  { x in x }()\n  self()\n  a <+> b\n  #selector(foo)\n  let k = \\Foo.bar\n}\n@Foo(x) struct S {}\n";
        assert_eq!(names("a.swift", src, &[]), Vec::<String>::new());
    }

    #[test]
    fn swift_called_call_and_subscript_call() {
        // The outer call of `make()()` and of `a[k]()` has no name; the inner
        // `make` is picked, the subscript `a[k]` is not.
        let src = "func g() {\n  make()()\n  a[k]()\n  a[make()]\n}\n";
        assert_eq!(names("a.swift", src, &[]), ["2:make", "4:make"]);
    }

    #[test]
    fn swift_expression_contexts() {
        let src = "func g() throws {\n  try f()\n  await h()\n  let s = \"\\(k())\"\n  if let x = m() {}\n  guard let y = n() else { return }\n  let c = { p() }\n  list.map { q($0) }\n}\nfunc d(x: Int = e()) {}\nlet v = w()\nvar z: Int { u() }\n";
        assert_eq!(
            names("a.swift", src, &[]),
            [
                "2:f", "3:h", "4:k", "5:m", "6:n", "7:p", "8:map", "8:q", "10:e", "11:w", "12:u"
            ]
        );
    }

    #[test]
    fn swift_lines_filter() {
        let src = "func g() {\n  f()\n  g()\n  h()\n}\n";
        assert_eq!(names("a.swift", src, &[3]), ["3:g"]);
        assert_eq!(names("a.swift", src, &[2, 4]), ["2:f", "4:h"]);
        assert_eq!(names("a.swift", src, &[1, 5]), Vec::<String>::new());
    }

    #[test]
    fn swift_strings_comments_and_columns() {
        let src = "func g() {\n  let s = \"f() a.b()\" // c()\n  /* d() */\n  let t = \"日本\"; é.日本(1); ü()\n}\n";
        assert_eq!(names("a.swift", src, &[]), ["4:日本", "4:ü"]);
        let sites = crate::call_sites("a.swift", src.as_bytes(), &BTreeSet::from([4]));
        assert_eq!((sites[0].start, sites[0].end), (18, 20));
    }

    #[test]
    fn swift_multiline_chain_marks_the_identifier_line() {
        let src = "func g() {\n  x\n    .a()\n    .b(\n      1)\n    .c()\n}\n";
        assert_eq!(names("a.swift", src, &[]), ["3:a", "4:b", "6:c"]);
        assert_eq!(names("a.swift", src, &[4]), ["4:b"]);
        // tree-sitter-swift 0.7.3 makes an ERROR of a line that opens with
        // `?.`, so that call is not read (the rest of the chain is).
        let src = "func g() {\n  x.a()\n    ?.c()\n}\n";
        assert_eq!(names("a.swift", src, &[]), ["2:a"]);
    }

    #[test]
    fn swift_syntax_error_is_not_read() {
        let src = "func a() { f() }\nfunc g( {\n  h(\n}\nfunc i() { k() }\n";
        let got = names("a.swift", src, &[]);
        assert!(got.contains(&"1:f".to_string()), "{got:?}");
        assert!(
            !got.iter()
                .any(|n| n.starts_with("2:") || n.starts_with("3:")),
            "{got:?}"
        );
    }

    #[test]
    fn swift_calls_to_the_right_of_operators_are_picked() {
        let src = "func g() {\n  a() + b() + c()\n  n * fact(n - 1)\n  a + b * f()\n  a as Int + f()\n  a + .make()\n  try a + f()\n  -f()\n  !f()\n  guard !isEmpty() else { return }\n  !a.b()\n  foo!()\n  a.b!()\n  a + b.c()\n  a == f()\n  x && f()\n  y ?? f()\n  await a + f()\n  c ? a : f()\n  a ..< f()\n  -a.b()\n  !a.b!()\n  a + foo?()\n  a + .init()\n  a + Foo<Int>()\n  a + #f(1)\n  x = f()\n}\n";
        assert_eq!(
            names("a.swift", src, &[]),
            [
                "2:a",
                "2:b",
                "2:c",
                "3:fact",
                "4:f",
                "5:f",
                "6:make",
                "7:f",
                "8:f",
                "9:f",
                "10:isEmpty",
                "11:b",
                "12:foo",
                "13:b",
                "14:c",
                "15:f",
                "16:f",
                "17:f",
                "18:f",
                "19:f",
                "20:f",
                "21:b",
                "22:b",
                "23:foo",
                "24:init",
                "25:Foo",
                "26:f",
                "27:f"
            ]
        );
    }

    #[test]
    fn swift_operator_forms_that_are_not_calls_are_not_picked() {
        let src = "func g() {\n  a + { 1 }()\n  a + (f)()\n  a + b[0]\n  a++\n  x = b\n  c ? a : b\n  y ?? b\n  a + b.c\n  a + b!\n  a + b\n  (c)\n  if a == b { }\n}\n";
        assert_eq!(names("a.swift", src, &[]), Vec::<String>::new());
        assert_eq!(
            names("a.swift", "func g() {\n  a + f()()\n}\n", &[]),
            ["2:f"]
        );
    }

    #[test]
    fn swift_deeply_nested_prefix_operators_do_not_overflow_the_stack() {
        // #414: the callee walk must not recurse.
        let src = format!("func g() {{\n  {}f()\n}}\n", "!".repeat(50_000));
        let sites = std::thread::Builder::new()
            .stack_size(256 * 1024)
            .spawn(move || names("a.swift", &src, &[]))
            .unwrap()
            .join()
            .unwrap();
        assert_eq!(sites, ["2:f"]);
    }

    #[test]
    fn perl_reads_calls_by_extension() {
        for p in ["a.pl", "a.pm", "a.t", "Makefile.PL", "app.psgi", "x/y.pm"] {
            assert!(crate::reads_calls(p), "{p}");
        }
        for p in ["a.PM", "a.pod", "a.pyc", "pl", "a.PSGI", "a.pl.bak"] {
            assert!(!crate::reads_calls(p), "{p}");
        }
    }

    #[test]
    fn perl_function_calls() {
        let src = "foo(1);\nfoo $x;\nFoo::bar(1);\nsubtest 'x' => sub { 1 };\nmy $r = foo(bar(2));\nreturn baz();\n";
        assert_eq!(
            names("a.pl", src, &[]),
            [
                "1:foo",
                "2:foo",
                "3:Foo::bar",
                "4:subtest",
                "5:foo",
                "5:bar",
                "6:baz"
            ]
        );
    }

    #[test]
    fn perl_ampersand_calls() {
        let src = "&foo(1);\n&foo;\n&Foo::bar(1);\n&$code(1);\n&{$c}(1);\nreturn &baz;\nlc &qux;\n";
        assert_eq!(
            names("a.pl", src, &[]),
            ["1:foo", "2:foo", "3:Foo::bar", "6:baz", "7:qux"]
        );
    }

    #[test]
    fn perl_method_calls() {
        let src = "$o->meth();\nFoo::Bar->new;\n__PACKAGE__->meta;\n$self->SUPER::new(@_);\n$o->$m();\n$o->meth->other(1);\n";
        assert_eq!(
            names("a.pm", src, &[]),
            [
                "1:meth",
                "2:new",
                "3:meta",
                "4:SUPER::new",
                "6:meth",
                "6:other"
            ]
        );
    }

    #[test]
    fn perl_list_operator_builtins_are_not_picked() {
        let src = "print \"a\";\nprint STDERR \"a\";\nprintf(\"%d\", 1);\ndie \"x\";\npush @a, 1;\nmy $s = join(',', @a);\nsprintf('%s', 1);\nbless {}, $c;\nopen(my $fh, '<', $f);\nsay for @a;\nsystem('ls');\nwarn 'w';\nsplit /,/, $s;\n";
        assert_eq!(names("a.pl", src, &[]), Vec::<String>::new());
        // A user sub called inside one is still picked.
        assert_eq!(
            names(
                "a.pl",
                "print foo(1);\nmy $s = join(',', map { bar($_) } @a);\n",
                &[]
            ),
            ["1:foo", "2:bar"]
        );
    }

    #[test]
    fn perl_non_calls_are_not_picked() {
        let src = "foo;\n$code->();\nmy $r = \\&foo;\ndefined &foo;\ndefined(&foo);\nexists &foo;\ngoto &foo;\nsort by_name @x;\nmy $n = shift;\nmy $t = time;\nrequire Foo::Bar;\nmy @s = sort { $a <=> $b } @x;\nmy @m = map { $_ } grep { $_ } @x;\nreturn 1;\ndo { 1 };\neval { 1 };\nuse strict;\n";
        assert_eq!(names("a.pl", src, &[]), Vec::<String>::new());
    }

    #[test]
    fn perl_comments_pod_and_strings_are_not_read() {
        let src = "# foo(1)\n=pod\n\nbar(2)\n\n=cut\nmy $s = \"baz(3) $x->qux\";\nmy $t = 'quux(4)';\nmy $u = <<\"EOT\";\ncorge(5)\nEOT\nreal(6);\n__END__\nafter(7);\n";
        assert_eq!(names("a.pl", src, &[]), ["12:real"]);
    }

    #[test]
    fn perl_interpolated_call_in_a_string() {
        let src = "my $s = \"a @{[ f() ]}\";\n";
        assert_eq!(names("a.pl", src, &[]), ["1:f"]);
    }

    #[test]
    fn perl_multiline_method_chain_and_line_filter() {
        let src = "my $r = $obj\n  ->first(1)\n  ->second\n  ->third(\n    inner(2),\n  );\n";
        assert_eq!(
            names("a.pl", src, &[]),
            ["2:first", "3:second", "4:third", "5:inner"]
        );
        assert_eq!(names("a.pl", src, &[3]), ["3:second"]);
        assert_eq!(names("a.pl", src, &[2, 5]), ["2:first", "5:inner"]);
        assert_eq!(names("a.pl", src, &[1]), Vec::<String>::new());
    }

    #[test]
    fn perl_columns_count_unicode_scalar_values() {
        let src = "my $s = \"日本語😀\"; foo(1);\nmy $t = \"é\" . bar(2) . $o->baz;\n";
        let set: BTreeSet<u32> = [1, 2].into_iter().collect();
        let sites = crate::call_sites("a.pl", src.as_bytes(), &set);
        let cols: Vec<(u32, usize, usize)> =
            sites.iter().map(|c| (c.line, c.start, c.end)).collect();
        assert_eq!(cols, [(1, 16, 19), (2, 14, 17), (2, 27, 30)]);
        assert_eq!(names("a.pl", src, &[]), ["1:foo", "2:bar", "2:baz"]);
    }

    #[test]
    fn perl_error_region_is_not_read() {
        // Everything after the first broken line is inside an ERROR node.
        let src = "good(1);\nif ( { foo(2) }}} ;\nsub { ) bad(3) ];\nfine(4);\n";
        assert_eq!(names("a.pl", src, &[]), ["1:good"]);
    }

    #[test]
    fn perl_filehandle_and_block_indirect_object_calls() {
        let src = "print STDERR foo();\nprint {$fh} foo();\nprint FH \"x\";\nprintf FH \"%s\", 1;\nsay FH 1;\nprint(OUT \"x\");\nprint foo 1, 2;\nprint Dumper $x;\nsay foo $x;\n";
        assert_eq!(
            names("a.pl", src, &[]),
            ["1:foo", "2:foo", "7:foo", "8:Dumper", "9:foo"]
        );
    }

    #[test]
    fn perl_call_after_an_existing_filehandle_is_picked() {
        let src = "printf STDOUT foo 1;\nprint STDERR Dumper $x;\nprint $fh encode_json $d;\nprint {$fh} Dumper $x;\n";
        assert_eq!(
            names("a.pl", src, &[]),
            ["1:foo", "2:Dumper", "3:encode_json", "4:Dumper"]
        );
    }

    #[test]
    fn perl_parenthesized_filehandle_and_parenless_new() {
        let src = "print(FH \"x\");\nprint(STDERR foo 1);\nnew Foo 1, 2;\nnew Foo(1);\n";
        assert_eq!(names("a.pl", src, &[]), ["2:foo", "3:new", "4:new"]);
    }

    #[test]
    fn perl_builtin_names_are_picked_only_as_calls_of_a_sub() {
        let src = "&print(1);\n$obj->print(1);\n$o->&meth(1);\nCORE::print(\"x\");\nCORE::GLOBAL::die(\"x\");\n";
        assert_eq!(names("a.pl", src, &[]), ["1:print", "2:print", "3:meth"]);
    }

    #[test]
    fn perl_more_shapes() {
        let src = "Foo::->bar;\n&{foo}(1);\n\\&foo(1);\n__PACKAGE__->can(\"x\")->();\nundef &foo;\nnew Foo(1);\n$x->SUPER::m(1);\n";
        assert_eq!(
            names("a.pl", src, &[]),
            ["1:bar", "2:foo", "3:foo", "4:can", "6:new", "7:SUPER::m"]
        );
    }

    #[test]
    fn query_is_after_the_last_double_colon() {
        let src =
            "Foo::bar(1);\nfoo(2);\n&A::B::c;\n$x->SUPER::m(1);\nmy $s = \"日本\"; X::y(1);\n";
        let set: BTreeSet<u32> = (1..=5).collect();
        let sites = crate::call_sites("a.pl", src.as_bytes(), &set);
        let got: Vec<(u32, usize, usize, usize)> = sites
            .iter()
            .map(|c| {
                let line = src.split('\n').nth(c.line as usize - 1).unwrap();
                (c.line, c.start, c.end, c.query_char(line))
            })
            .collect();
        assert_eq!(
            got,
            [
                (1, 0, 8, 5),
                (2, 0, 3, 0),
                (3, 1, 8, 7),
                (4, 4, 12, 11),
                (5, 14, 18, 17)
            ]
        );
        // A name ending in `::` has nothing after it to ask at.
        let site = CallSite {
            line: 1,
            start: 0,
            end: 5,
        };
        assert_eq!(site.query_char("Foo::"), 0);
        // A range that does not fit the line asks at `start`.
        let site = CallSite {
            line: 1,
            start: 3,
            end: 9,
        };
        assert_eq!(site.query_char("a::b"), 3);
    }
}
