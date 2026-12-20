//! Locating the declaration of a nested member by the position of its name
//! (docs/design.md §12, "言語サーバーが全体範囲を返さないときの補い", #319).
//!
//! jdtls, gopls, Roslyn, kotlin-lsp and sourcekit-lsp answer `definition` with a bare
//! name `Location`, so a peek at a nested member (a struct field, a method of
//! a nested type, ...) would otherwise show the whole enclosing declaration
//! unit. [`member_span`] recovers the member's own line range with
//! tree-sitter: from the node at the name's position it walks up through the
//! ancestors to the first (= smallest) node whose kind a language lists as a
//! "member declaration", then widens the start over comments that sit
//! directly above it (no blank line in between — the same idea as a
//! declaration unit owning its leading comments).
//!
//! Each language supplies its own parser and kind table (see
//! [`Language::member_span`](crate::Language::member_span)); the walk itself
//! lives here, shared by Go, Java, C#, Kotlin and Swift.

use std::cell::RefCell;
use std::thread::LocalKey;

use tree_sitter::{Node, Parser, Point};

use crate::partition;

/// Node kinds that are comments in at least one of the supported grammars
/// (`comment`: Go / C# / Swift, `line_comment` / `block_comment`: Java,
/// `line_comment` / `multiline_comment`: Kotlin, `multiline_comment`: Swift). Kinds a grammar never produces are harmless.
const COMMENT_KINDS: &[&str] = &[
    "comment",
    "line_comment",
    "block_comment",
    "multiline_comment",
];

/// One language's rules for [`find`].
pub(crate) struct MemberTable {
    /// Node kinds that count as a member declaration.
    pub kinds: &'static [&'static str],
    /// Node kinds the ancestor walk must not climb out of: parameter lists,
    /// function bodies, lambdas and type-parameter lists. A name inside one
    /// (a parameter, a Java local variable, a type parameter) that is not
    /// itself in a member declaration inside it would otherwise resolve to
    /// the *enclosing* method or type, whose range is wider than the name's
    /// own — so the walk gives up (`None`) instead.
    pub stops: &'static [&'static str],
    /// Syntax-error policy. `None` rejects any error in the file; `Some(f)`
    /// lets `f(root, src)` decide whether the file's errors are tolerable
    /// (Swift tolerates errors confined to bodies, like its `decls`), in
    /// which case the member found must additionally contain no error.
    pub tolerate_errors: Option<fn(Node, &[u8]) -> bool>,
    /// Maps the member node to the node whose range and preceding comments
    /// are used (Go: an unparenthesized `type X ...` owns its doc comment on
    /// the enclosing `type_declaration`, not on the spec).
    pub anchor: fn(Node) -> Node,
    /// Node kinds whose first child may be preceded, outside the node, by a
    /// comment that belongs to that child: Go hoists a block's first comment
    /// out of the `statement_list` after it, Kotlin out of `statements`.
    pub hoisted_comment_lists: &'static [&'static str],
    /// The last line of the member (given the node [`anchor`](Self::anchor)
    /// returned): [`partition::end_line`] unless a grammar puts part of the
    /// member outside its node (Kotlin's getter / setter after a newline).
    pub end_line: fn(Node) -> u32,
    /// Whether the walk must not climb from `child` into its `parent`: for
    /// the places a kind alone cannot tell apart (C#'s field and property
    /// initializers have no wrapper node, so a name inside one must be told
    /// from the declarator's own name by the edge). Checked before the
    /// parent's own kind is looked at.
    pub stop_edge: fn(parent: Node, child: Node) -> bool,
}

/// [`MemberTable::end_line`] for languages whose members are one node.
pub(crate) fn node_end_line(node: Node) -> u32 {
    partition::end_line(node)
}

/// [`MemberTable::stop_edge`] for languages that need none.
pub(crate) fn no_stop_edge(_parent: Node, _child: Node) -> bool {
    false
}

/// [`MemberTable::anchor`] for languages that need no adjustment.
pub(crate) fn same_node(node: Node) -> Node {
    node
}

/// The position-to-node part shared by [`find`] and
/// [`type_decl`](crate::type_decl): checks `src` is clean text, turns
/// (`line`, `character`) into a byte range, parses with `parse`, rejects the
/// tree unless `tolerated(root)` says its syntax errors are acceptable, and
/// hands `f` the smallest node covering the character at that position.
///
/// `line` is 1-based, `character` is a 0-based count of Unicode scalar
/// values within that line. Returns `None` if `src` isn't clean UTF-8 text
/// (no NUL), the position is out of range, `parse` fails, the tree isn't
/// tolerated, or `f` returns `None`.
pub(crate) fn with_node_at<T>(
    src: &[u8],
    line: u32,
    character: usize,
    parse: impl FnOnce() -> Option<tree_sitter::Tree>,
    tolerated: impl FnOnce(Node) -> bool,
    f: impl FnOnce(Node) -> Option<T>,
) -> Option<T> {
    let text = partition::validate_text(src).ok()?;
    let row = (line as usize).checked_sub(1)?;
    // `split('\n')` (not `lines()`) so row numbering matches tree-sitter's,
    // which counts only `\n`. A CRLF file's `\r` is not part of the line's
    // content: dropping it makes "right after the last character" mean the
    // end of the text, not a position on the `\r`.
    let line_text = text.split('\n').nth(row)?;
    let line_text = line_text.strip_suffix('\r').unwrap_or(line_text);
    // tree-sitter's `Point::column` counts bytes, the caller's `character`
    // counts scalar values.
    // The queried byte range within the line: the character itself, or, for a
    // position right after the last character, that last character (the
    // token that ends there).
    let (column, width) = match line_text.char_indices().nth(character) {
        Some((byte, ch)) => (byte, ch.len_utf8()),
        None if line_text.chars().count() == character => match line_text.chars().next_back() {
            Some(last) => (line_text.len() - last.len_utf8(), last.len_utf8()),
            None => (0, 0),
        },
        None => return None,
    };

    let tree = parse()?;
    let root = tree.root_node();
    if !tolerated(root) {
        return None;
    }
    // Query the span of the name's first character, not the zero-width point
    // before it: at a token's very start, `descendant_for_point_range` of an
    // empty range can resolve to the enclosing node instead of the token
    // (seen with Swift's `init` keyword).
    let start = Point { row, column };
    let end = Point {
        row,
        column: column + width,
    };
    f(root.descendant_for_point_range(start, end)?)
}

/// Shared implementation of [`Language::member_span`](crate::Language::member_span).
///
/// `parser` is the language's thread-local parser. `line` is 1-based,
/// `character` is a 0-based count of Unicode scalar values within that line.
/// Returns the 1-based inclusive line range, or `None` if `src` isn't clean
/// UTF-8 text (no NUL), has a syntax error the table doesn't tolerate, the
/// position is out of range, or no ancestor of the name is a member
/// declaration before a stop kind.
pub(crate) fn find(
    parser: &'static LocalKey<RefCell<Parser>>,
    table: &MemberTable,
    src: &[u8],
    line: u32,
    character: usize,
) -> Option<(u32, u32)> {
    with_node_at(
        src,
        line,
        character,
        || parser.with(|p| p.borrow_mut().parse(src, None)),
        |root| match table.tolerate_errors {
            None => !root.has_error(),
            Some(ok) => ok(root, src),
        },
        |mut node| loop {
            if table.kinds.contains(&node.kind()) {
                // With a tolerant error policy the member itself must be clean.
                if table.tolerate_errors.is_some() && node.has_error() {
                    return None;
                }
                return Some(span_with_comments((table.anchor)(node), table));
            }
            if table.stops.contains(&node.kind()) {
                return None;
            }
            let parent = node.parent()?;
            if (table.stop_edge)(parent, node) {
                return None;
            }
            node = parent;
        },
    )
}

/// The sibling before `node`. Go's grammar (`statement_list`) and Kotlin's
/// (`statements`) hoist a block's first comment out of the list that holds
/// the statements after it (`lists` names the kinds), so for the first
/// statement the piece before it is the one before the list.
fn previous_piece<'a>(node: Node<'a>, lists: &[&str]) -> Option<Node<'a>> {
    node.prev_sibling().or_else(|| {
        let list = node.parent().filter(|p| lists.contains(&p.kind()))?;
        list.prev_sibling()
    })
}

/// `node`'s 1-based inclusive line range, with the start widened over the
/// run of comment siblings directly above it. A comment counts only when it
/// ends on the line right before the next piece (no blank line between) and
/// starts on a line of its own — a trailing comment of the previous
/// declaration (`int x; // note`) belongs to that declaration.
fn span_with_comments(node: Node, table: &MemberTable) -> (u32, u32) {
    let end = (table.end_line)(node);
    let mut start = node.start_position().row;
    let mut cur = node;
    while let Some(prev) = previous_piece(cur, table.hoisted_comment_lists) {
        if !COMMENT_KINDS.contains(&prev.kind()) || prev.end_position().row + 1 < start {
            break;
        }
        let own_line = match prev.prev_sibling() {
            Some(before) => before.end_position().row < prev.start_position().row,
            None => true,
        };
        if !own_line {
            break;
        }
        start = prev.start_position().row;
        cur = prev;
    }
    (start as u32 + 1, end)
}

#[cfg(test)]
mod tests {
    use crate::member_span;

    /// Calls [`member_span`] at the first occurrence of `needle` in `src`,
    /// converting the byte offset into the (1-based line, 0-based char)
    /// pair the API takes.
    fn at(path: &str, src: &str, needle: &str) -> Option<(u32, u32)> {
        let off = src.find(needle).unwrap_or_else(|| panic!("no {needle:?}"));
        let before = &src[..off];
        let line = before.matches('\n').count() as u32 + 1;
        let line_start = before.rfind('\n').map_or(0, |i| i + 1);
        let character = src[line_start..off].chars().count();
        member_span(path, src.as_bytes(), line, character)
    }

    #[test]
    fn go_fields_methods_and_specs() {
        let src = "package p\n\ntype S struct {\n\tA, B string\n\tC int\n}\n\ntype I interface {\n\tM() int\n}\n\nconst (\n\tK1 = 1\n\tK2 = 2\n)\n\nvar (\n\tV1 int\n)\n\ntype (\n\tT1 int\n)\n\ntype Top struct{}\n\nfunc F() {\n\tx := 1\n\t_ = x\n}\n";
        assert_eq!(at("a.go", src, "B string"), Some((4, 4)));
        assert_eq!(at("a.go", src, "C int"), Some((5, 5)));
        assert_eq!(at("a.go", src, "M()"), Some((9, 9)));
        assert_eq!(at("a.go", src, "K2"), Some((14, 14)));
        assert_eq!(at("a.go", src, "V1"), Some((18, 18)));
        assert_eq!(at("a.go", src, "T1"), Some((22, 22)));
        assert_eq!(at("a.go", src, "Top"), Some((25, 25)));
        // A local `x := 1` is a `short_var_declaration`, not listed; the
        // enclosing function is a declaration unit, deliberately not listed.
        assert_eq!(at("a.go", src, "x := 1"), None);
        assert_eq!(at("a.go", src, "F()"), None);
    }

    #[test]
    fn go_comments_directly_above_are_included() {
        let src = "package p\n\ntype S struct {\n\tX int\n\n\t// gap\n\n\t// doc 1\n\t// doc 2\n\tY int\n\tZ int // trailing\n\tW int\n}\n";
        assert_eq!(at("a.go", src, "Y int"), Some((8, 10)));
        // The blank line before `// doc 1` cuts it off from `// gap`.
        assert_eq!(at("a.go", src, "W int"), Some((12, 12)));
        // `Z`'s trailing comment is not W's leading comment.
        assert_eq!(at("a.go", src, "Z int"), Some((11, 11)));
    }

    #[test]
    fn go_comment_separated_by_blank_line_is_excluded() {
        let src = "package p\n\ntype S struct {\n\t// orphan\n\n\tA int\n}\n";
        assert_eq!(at("a.go", src, "A int"), Some((6, 6)));
    }

    const JAVA: &str = "package p;\n\npublic class C {\n    int a, b;\n\n    /** doc */\n    @Deprecated\n    private String name;\n\n    enum E {\n        X, Y;\n    }\n\n    // ctor\n    C(int arg) {\n        int local = 0;\n    }\n\n    void m(int p) {}\n\n    static class Inner {\n        int z;\n    }\n\n    record R(int q) {\n        R {}\n    }\n\n    @interface A {\n        int v();\n    }\n    interface J { int K = 1; }\n}\n";

    #[test]
    fn java_members() {
        // Every declarator of `int a, b;` maps to the whole declaration.
        assert_eq!(at("C.java", JAVA, "b;"), Some((4, 4)));
        assert_eq!(at("C.java", JAVA, "a,"), Some((4, 4)));
        // Annotation line and doc comment are included.
        assert_eq!(at("C.java", JAVA, "name;"), Some((6, 8)));
        assert_eq!(at("C.java", JAVA, "X,"), Some((11, 11)));
        assert_eq!(at("C.java", JAVA, "E {"), Some((10, 12)));
        assert_eq!(at("C.java", JAVA, "C(int"), Some((14, 17)));
        assert_eq!(at("C.java", JAVA, "m(int"), Some((19, 19)));
        // Parameters and locals are not members and must not resolve to the
        // enclosing method (see `parameters_locals_and_type_params_are_none`).
        assert_eq!(at("C.java", JAVA, "p)"), None);
        assert_eq!(at("C.java", JAVA, "local"), None);
        assert_eq!(at("C.java", JAVA, "Inner"), Some((21, 23)));
        assert_eq!(at("C.java", JAVA, "z;"), Some((22, 22)));
        assert_eq!(at("C.java", JAVA, "R(int"), Some((25, 27)));
        assert_eq!(at("C.java", JAVA, "R {}"), Some((26, 26)));
        assert_eq!(at("C.java", JAVA, "A {"), Some((29, 31)));
        assert_eq!(at("C.java", JAVA, "v()"), Some((30, 30)));
        assert_eq!(at("C.java", JAVA, "K = 1"), Some((32, 32)));
    }

    #[test]
    fn java_block_comment_and_trailing_comment() {
        let src = "class C {\n    int a; // about a\n    int b;\n    /* c */\n    int c;\n}\n";
        assert_eq!(at("C.java", src, "b;"), Some((3, 3)));
        assert_eq!(at("C.java", src, "c;"), Some((4, 5)));
    }

    const CSHARP: &str = "using System;\n\nnamespace N;\n\npublic interface IShape\n{\n    /// <summary>Area.</summary>\n    double Area();\n\n    // gap\n\n    string Name { get; }\n    int this[int i] { get; }\n    event EventHandler Changed;\n}\n\npublic class C<T> : IShape\n{\n    private int a, b;\n\n    [Obsolete]\n    public double Area() { var local = 1; return local; }\n\n    public C(int arg) {}\n    ~C() {}\n    public string Name => \"n\";\n    public event EventHandler Evt;\n    public static C<T> operator +(C<T> l, C<T> r) => l;\n    public static implicit operator int(C<T> c) => 0;\n    public Func<int, int> F = x => x + 1;\n\n    void Outer()\n    {\n        int Local(int q) => q;\n    }\n\n    class Inner { int z; }\n    delegate void D(int dp);\n    enum E { X, Y }\n}\n\npublic struct S { public int Sf; }\n\npublic record R(int Rq)\n{\n    public int Rm() => 1;\n}\n";

    #[test]
    fn csharp_members() {
        let at = |needle| at("C.cs", CSHARP, needle);
        // interface members: doc comment included, blank line cuts `// gap`
        assert_eq!(at("Area();"), Some((7, 8)));
        assert_eq!(at("Name { get"), Some((12, 12)));
        assert_eq!(at("get; }\n    int"), Some((12, 12)));
        assert_eq!(at("this["), Some((13, 13)));
        assert_eq!(at("Changed"), Some((14, 14)));
        assert_eq!(at("IShape"), Some((5, 15)));
        // class members; attribute line is part of the declaration
        assert_eq!(at("b;"), Some((19, 19)));
        assert_eq!(at("a,"), Some((19, 19)));
        assert_eq!(at("Area() {"), Some((21, 22)));
        assert_eq!(at("C(int"), Some((24, 24)));
        assert_eq!(at("C() {}"), Some((25, 25)));
        assert_eq!(at("Name =>"), Some((26, 26)));
        assert_eq!(at("Evt"), Some((27, 27)));
        assert_eq!(at("operator +"), Some((28, 28)));
        assert_eq!(at("operator int"), Some((29, 29)));
        assert_eq!(at("F ="), Some((30, 30)));
        // nested types and enum members
        assert_eq!(at("Inner"), Some((37, 37)));
        assert_eq!(at("z;"), Some((37, 37)));
        assert_eq!(at("D(int"), Some((38, 38)));
        assert_eq!(at("E {"), Some((39, 39)));
        assert_eq!(at("X,"), Some((39, 39)));
        // struct and record
        assert_eq!(at("Sf"), Some((42, 42)));
        assert_eq!(at("R(int"), Some((44, 47)));
        assert_eq!(at("Rm()"), Some((46, 46)));
    }

    #[test]
    fn csharp_parameters_locals_type_params_and_lambdas_are_none() {
        let at = |needle| at("C.cs", CSHARP, needle);
        assert_eq!(at("arg"), None);
        assert_eq!(at("local ="), None);
        assert_eq!(at("T> :"), None);
        assert_eq!(at("x =>"), None);
        assert_eq!(at("Local("), None);
        assert_eq!(at("q)"), None);
        assert_eq!(at("dp"), None);
        assert_eq!(at("Rq"), None);
        assert_eq!(at("i]"), None);
    }

    #[test]
    fn csharp_stops_in_initializers_arrows_and_tuples() {
        let src = "class C\n{\n    int a = Foo(out var iv);\n    int P { get; } = Bar(out var pv);\n    int M() => Foo(out var ov);\n    (int ta, int tb) tup;\n    Func<int> g = delegate { int dl = 1; return dl; };\n    enum E { A = 1, B }\n}\ninterface I { (int ea, int eb) N(); }\n";
        let at = |needle| at("C.cs", src, needle);
        assert_eq!(at("iv"), None);
        assert_eq!(at("pv"), None);
        assert_eq!(at("ov"), None);
        assert_eq!(at("ta"), None);
        assert_eq!(at("dl ="), None);
        assert_eq!(at("ea"), None);
        // The names of declarators and properties that have an initializer
        // still resolve to their own line.
        assert_eq!(at("a ="), Some((3, 3)));
        assert_eq!(at("P {"), Some((4, 4)));
        assert_eq!(at("A ="), Some((8, 8)));
        assert_eq!(at("N()"), Some((10, 10)));
        assert_eq!(at("tup"), Some((6, 6)));
    }

    #[test]
    fn csharp_stops_in_constructor_and_primary_base_arguments() {
        let src = "class C : B\n{\n    public C() : base(out var cx) {}\n}\nrecord R(int p) : Base(out var bx);\n";
        let at = |needle| at("C.cs", src, needle);
        assert_eq!(at("cx"), None);
        assert_eq!(at("bx"), None);
        assert_eq!(at("C()"), Some((3, 3)));
    }

    #[test]
    fn csharp_namespace_block_members() {
        let src = "namespace N\n{\n    interface I { void G(); }\n}\n";
        assert_eq!(at("I.cs", src, "G()"), Some((3, 3)));
    }

    #[test]
    fn csharp_errors_in_bodies_are_tolerated() {
        let src = "class K\n{\n    void F()\n    {\n        var q = from a in b join ;\n    }\n}\ninterface I2 { void G(); }\n";
        assert_eq!(at("K.cs", src, "G()"), Some((8, 8)));
        // The member with the error in it, and an error outside any body.
        assert_eq!(at("K.cs", src, "F()"), None);
        let outside = "class K { int x; }\nint\ninterface I2 { void G(); }\n";
        assert_eq!(at("K.cs", outside, "G()"), None);
        let broken = "interface I\n{\n    void M();\n    int\n}\n";
        assert_eq!(at("I.cs", broken, "M()"), None);
    }

    const KOTLIN: &str = "class C(val q: Int) {\n    val a = 1\n\n    // doc\n    fun m(p: Int) {\n        val local = 2\n    }\n\n    constructor(s: String) : this(1)\n\n    enum class E { X, Y }\n\n    object O {\n        var o = 0\n    }\n}\n";

    #[test]
    fn kotlin_members() {
        for path in ["C.kt", "C.kts"] {
            assert_eq!(at(path, KOTLIN, "q:"), Some((1, 1)));
            assert_eq!(at(path, KOTLIN, "a ="), Some((2, 2)));
            assert_eq!(at(path, KOTLIN, "m("), Some((4, 7)));
            assert_eq!(at(path, KOTLIN, "local"), Some((6, 6)));
            assert_eq!(at(path, KOTLIN, "constructor"), Some((9, 9)));
            assert_eq!(at(path, KOTLIN, "E {"), Some((11, 11)));
            assert_eq!(at(path, KOTLIN, "X,"), Some((11, 11)));
            assert_eq!(at(path, KOTLIN, "O {"), Some((13, 15)));
            assert_eq!(at(path, KOTLIN, "o ="), Some((14, 14)));
        }
    }

    #[test]
    fn kotlin_property_includes_a_getter_or_setter_on_the_following_lines() {
        let src = "class C {\n    val x: Int\n        get() = 1\n\n    var p = 0\n        // note\n        private set\n\n    val y: Int get() = 2\n    val z = 3\n}\nval top: Int\n    get() = 4\n";
        for path in ["C.kt", "C.kts"] {
            assert_eq!(at(path, src, "x:"), Some((2, 3)));
            assert_eq!(at(path, src, "p ="), Some((5, 7)));
            assert_eq!(at(path, src, "y:"), Some((9, 9)));
            assert_eq!(at(path, src, "z ="), Some((10, 10)));
            assert_eq!(at(path, src, "top:"), Some((12, 13)));
        }
    }

    #[test]
    fn kotlin_first_comment_in_a_body_is_included_for_the_first_statement() {
        let src = "fun f() {\n    // first\n    val a = 1\n    // second\n    val b = 2\n}\nval g = {\n    // in lambda\n    val c = 3\n    c\n}\n";
        assert_eq!(at("a.kt", src, "a ="), Some((2, 3)));
        assert_eq!(at("a.kt", src, "b ="), Some((4, 5)));
        assert_eq!(at("a.kt", src, "c ="), Some((8, 9)));
    }

    #[test]
    fn swift_first_comment_in_a_body_is_not_hoisted() {
        // Only Go and Kotlin move a block's first comment out of the list
        // that holds the statements; Swift keeps the old (no comment) range.
        let src = "func f() {\n    // first\n    let a = 1\n}\nlet g = {\n    // in closure\n    let b = 1\n    b\n}\n";
        assert_eq!(at("a.swift", src, "a ="), Some((3, 3)));
        assert_eq!(at("a.swift", src, "b ="), Some((7, 7)));
    }

    const SWIFT: &str = "struct S {\n    var a: Int = 0\n\n    // doc\n    func f(x: Int) {\n        let local = 1\n    }\n\n    init(v: Int) {}\n\n    subscript(i: Int) -> Int { 0 }\n\n    enum E {\n        case one, two\n    }\n\n    typealias T = Int\n}\n\nprotocol P {\n    var pp: Int { get }\n    func pf()\n}\n";

    #[test]
    fn swift_members() {
        assert_eq!(at("a.swift", SWIFT, "a:"), Some((2, 2)));
        assert_eq!(at("a.swift", SWIFT, "f("), Some((4, 7)));
        assert_eq!(at("a.swift", SWIFT, "local"), Some((6, 6)));
        assert_eq!(at("a.swift", SWIFT, "init"), Some((9, 9)));
        assert_eq!(at("a.swift", SWIFT, "subscript"), Some((11, 11)));
        assert_eq!(at("a.swift", SWIFT, "E {"), Some((13, 15)));
        assert_eq!(at("a.swift", SWIFT, "one"), Some((14, 14)));
        assert_eq!(at("a.swift", SWIFT, "T ="), Some((17, 17)));
        assert_eq!(at("a.swift", SWIFT, "pp:"), Some((21, 21)));
        assert_eq!(at("a.swift", SWIFT, "pf"), Some((22, 22)));
        assert_eq!(at("a.swift", SWIFT, "P {"), Some((20, 23)));
    }

    #[test]
    fn swift_other_type_kinds() {
        let src =
            "extension S {\n    var x: Int { 1 }\n}\nclass K {}\nactor Ac {\n    var n = 0\n}\n";
        assert_eq!(at("a.swift", src, "x:"), Some((2, 2)));
        assert_eq!(at("a.swift", src, "n ="), Some((6, 6)));
        assert_eq!(at("a.swift", src, "K {"), Some((4, 4)));
    }

    #[test]
    fn syntax_error_is_none() {
        assert_eq!(
            at("a.go", "package p\n\ntype S struct {\n\tA int\n", "A int"),
            None
        );
        assert_eq!(at("C.java", "class C { int a; ", "a;"), None);
        assert_eq!(at("C.kt", "class C { val a = ", "a ="), None);
    }

    #[test]
    fn unsupported_or_bad_input_is_none() {
        assert_eq!(member_span("a.rs", b"struct S { a: i32 }\n", 1, 11), None);
        assert_eq!(member_span("a.txt", b"x", 1, 0), None);
        // Non-UTF-8 and NUL.
        assert_eq!(
            member_span("C.java", b"class C { int a; }\xff", 1, 15),
            None
        );
        assert_eq!(member_span("C.java", b"class C { int a; }\0", 1, 15), None);
        // Out of range line / character; line 0 is not a line.
        let src = b"class C { int a; }\n";
        assert!(member_span("C.java", src, 1, 15).is_some());
        assert_eq!(member_span("C.java", src, 0, 15), None);
        assert_eq!(member_span("C.java", src, 5, 0), None);
        assert_eq!(member_span("C.java", src, 1, 500), None);
    }

    #[test]
    fn character_counts_scalar_values_not_bytes() {
        // Multi-byte characters before the name on the same line: the
        // snowman and the emoji are 3 and 4 bytes but one char each, and
        // the emoji would be two UTF-16 units.
        let src = "class C {\n    int s = 0; /* ☃ 😀 */ int b;\n}\n";
        let line_text = src.lines().nth(1).unwrap();
        let chars_before_b = line_text[..line_text.find("b;").unwrap()].chars().count();
        assert_eq!(
            member_span("C.java", src.as_bytes(), 2, chars_before_b),
            Some((2, 2))
        );
        // One char too far (past `b`, onto `;`) is still the same member;
        // treating it as a byte offset would land far beyond the line.
        let src2 = "class C {\n    String s = \"日本語\"; int b;\n    int c;\n}\n";
        assert_eq!(at("C.java", src2, "c;"), Some((3, 3)));
        assert_eq!(at("C.java", src2, "b;"), Some((2, 2)));
    }

    #[test]
    fn parameters_locals_and_type_params_are_none() {
        // The last method's unit would be wider than the method, so a
        // parameter / local must not resolve to the method.
        let java = "class C { void a(){} int f; void m(int p){ int local=0; } }";
        assert_eq!(at("C.java", java, "local"), None);
        assert_eq!(at("C.java", java, "p)"), None);
        let java_generic = "class C<T> {\n    <U> void m(U u) {}\n}\n";
        assert_eq!(at("C.java", java_generic, "T>"), None);
        assert_eq!(at("C.java", java_generic, "U>"), None);
        assert_eq!(at("C.java", java_generic, "u)"), None);
        let java_lambda = "class C {\n    Runnable r = () -> { int w = 0; };\n}\n";
        assert_eq!(at("C.java", java_lambda, "w ="), None);

        let go = "package p\n\n// doc\ntype S[T any] struct {\n\tA int\n}\n\nfunc F(a int) {\n\tx := 1\n}\n";
        assert_eq!(at("a.go", go, "T any"), None);
        assert_eq!(at("a.go", go, "a int"), None);
        // The field is still a member.
        assert_eq!(at("a.go", go, "A int"), Some((5, 5)));

        let kt = "class C {\n    fun m(p: Int) {\n        for (i in 0..p) {}\n    }\n}\n";
        assert_eq!(at("C.kt", kt, "p:"), None);
        assert_eq!(at("C.kt", kt, "i in"), None);
        let kt_generic = "class C<T> {\n    fun <U> m(p: U) {}\n}\n";
        assert_eq!(at("C.kt", kt_generic, "T>"), None);
        assert_eq!(at("C.kt", kt_generic, "U>"), None);
        let kt_lambda = "class C {\n    val l = { q: Int -> q }\n}\n";
        assert_eq!(at("C.kt", kt_lambda, "q:"), None);

        let sw = "struct S {\n    func f(x: Int) {\n        for i in 0..<x {}\n    }\n}\n";
        assert_eq!(at("a.swift", sw, "x:"), None);
        assert_eq!(at("a.swift", sw, "i in"), None);
        let sw_generic = "struct S {\n    func f<T>(x: T) {}\n}\n";
        assert_eq!(at("a.swift", sw_generic, "T>"), None);
        let sw_lambda = "struct S {\n    let l = { (q: Int) in q }\n}\n";
        assert_eq!(at("a.swift", sw_lambda, "q:"), None);
        // Kotlin / Swift locals declared with val / let are members of
        // their own and narrow to their line.
        assert_eq!(at("C.kt", KOTLIN, "local"), Some((6, 6)));
        assert_eq!(at("a.swift", SWIFT, "local"), Some((6, 6)));
    }

    #[test]
    fn kotlin_companion_and_type_alias_and_swift_associatedtype() {
        let kt = "typealias X = Int\n\nclass C {\n    companion object Named {\n        val a = 1\n    }\n}\n";
        assert_eq!(at("C.kt", kt, "X ="), Some((1, 1)));
        assert_eq!(at("C.kt", kt, "Named"), Some((4, 6)));
        assert_eq!(at("C.kt", kt, "a ="), Some((5, 5)));
        let sw = "protocol P {\n    associatedtype A\n}\n";
        assert_eq!(at("a.swift", sw, "A\n"), Some((2, 2)));
    }

    #[test]
    fn go_grouped_aliases_and_ungrouped_doc_comments() {
        let src = "package p\n\ntype (\n\tA = int\n)\n\n// doc of Solo\ntype Solo int\n\nfunc F() {\n\t// doc of L\n\ttype L int\n\t// doc of v\n\tvar v = 1\n\t_ = v\n}\n";
        // Grouped: just the spec's own line.
        assert_eq!(at("a.go", src, "A ="), Some((4, 4)));
        // Ungrouped: the comment sits above the `type` keyword line.
        assert_eq!(at("a.go", src, "Solo int"), Some((7, 8)));
        assert_eq!(at("a.go", src, "L int"), Some((11, 12)));
        assert_eq!(at("a.go", src, "v = 1"), Some((13, 14)));
    }

    #[test]
    fn swift_tolerates_errors_confined_to_bodies() {
        // An error inside a function body (as `decls` tolerates) does not
        // stop members elsewhere from being narrowed ...
        let src = "struct S {\n    var a = 0\n\n    func f() {\n        send(())\n        foo(\n    }\n\n    var b = 1\n}\n";
        assert!(matches!(
            crate::outline("a.swift", src.as_bytes()),
            crate::Outline::Decls(_)
        ));
        assert_eq!(at("a.swift", src, "a ="), Some((2, 2)));
        assert_eq!(at("a.swift", src, "b ="), Some((9, 9)));
        // ... but the member that contains the error is not narrowed.
        assert_eq!(at("a.swift", src, "f()"), None);
        // An error outside any body rejects the file, as for other languages.
        assert_eq!(at("a.swift", "struct S {\n    var a = \n}\n", "a ="), None);
    }

    #[test]
    fn crlf_and_end_of_line_character() {
        let src = "class C {\r\n    int a;\r\n    int b;\r\n}\r\n";
        assert_eq!(at("C.java", src, "b;"), Some((3, 3)));
        // `character` equal to the line's char count is accepted (right
        // after the last token), one more is out of range.
        let go = b"package p\n\ntype S struct {\n\tA int\n}\n";
        assert_eq!(member_span("a.go", go, 4, 6), Some((4, 4)));
        assert_eq!(member_span("a.go", go, 4, 7), None);
    }

    #[test]
    fn kotlin_and_swift_count_characters() {
        let kt = "class C {\n    val s = \"日本語😀\"; val b = 1\n}\n";
        assert_eq!(at("C.kt", kt, "b ="), Some((2, 2)));
        let sw = "struct S {\n    var s = \"日本語😀\"; var b = 1\n    var c = 2\n}\n";
        assert_eq!(at("a.swift", sw, "b ="), Some((2, 2)));
        assert_eq!(at("a.swift", sw, "c ="), Some((3, 3)));
    }

    #[test]
    fn initializers_setters_and_observers_are_stops() {
        let kt = "class C {\n    init {\n        for (i in 0..2) {}\n        try {} catch (e: Exception) {}\n    }\n    var p = 0\n        set(value) { field = value }\n}\n";
        assert_eq!(at("C.kt", kt, "i in"), None);
        assert_eq!(at("C.kt", kt, "e:"), None);
        assert_eq!(at("C.kt", kt, "value)"), None);
        let sw = "struct S {\n    var x = 0 {\n        didSet { for k in 0..<1 {} }\n    }\n}\n";
        assert_eq!(at("a.swift", sw, "k in"), None);
    }

    #[test]
    fn crlf_end_of_line_position() {
        // A position on the `\r` itself resolves like the end of the text.
        let go = b"package p\r\n\r\ntype S struct {\r\n\tA int\r\n}\r\n";
        assert_eq!(member_span("a.go", go, 4, 6), Some((4, 4)));
        assert_eq!(member_span("a.go", go, 4, 7), None);
    }
}
