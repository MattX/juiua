use notebook_core::{CellInput, CellResult, Engine, Output};

use super::*;

fn engine() -> Engine<UiuaKernel> {
    let mut e = Engine::new(UiuaKernel, || 0.0);
    e.set_file("input.txt".into(), b"1 2 3\n4 5 6\n".to_vec());
    e
}

fn run(e: &mut Engine<UiuaKernel>, srcs: &[&str]) -> Vec<CellResult> {
    let cells = srcs
        .iter()
        .enumerate()
        .map(|(i, src)| CellInput { id: format!("c{i}"), src: src.to_string() })
        .collect();
    e.plan(cells);
    e.run_all()
}

fn texts(r: &CellResult) -> Vec<String> {
    r.outputs
        .iter()
        .map(|o| match o {
            Output::Value { text } => text.clone(),
            Output::Stdout { text } => format!("stdout:{text}"),
            Output::Media { mime, .. } => format!("media:{mime}"),
            Output::Svg { .. } => "svg".into(),
        })
        .collect()
}

#[test]
fn bindings_flow_between_cells() {
    let mut e = engine();
    let r = run(&mut e, &["X ← 5\nF ← +1", "F X", "×2 X"]);
    assert!(r.iter().all(|r| r.ok), "{r:#?}");
    assert!(r[0].outputs.is_empty());
    assert_eq!(texts(&r[1]), ["6"]);
    assert_eq!(texts(&r[2]), ["10"]);
}

#[test]
fn stack_does_not_leak_between_cells() {
    let mut e = engine();
    let r = run(&mut e, &["1 2", "3"]);
    // Bottom of the stack first. `1 2` pushes 2 then 1.
    assert_eq!(texts(&r[0]), ["2", "1"]);
    assert_eq!(texts(&r[1]), ["3"]);
}

#[test]
fn rerun_uses_cached_state() {
    let mut e = engine();
    run(&mut e, &["X ← 5", "X"]);
    // Only the second cell changes: it must still see X.
    let r = run(&mut e, &["X ← 5", "+1 X"]);
    assert_eq!(r.len(), 1);
    assert_eq!(texts(&r[0]), ["6"]);
    // Change the first: the second re-runs with the new value.
    let r = run(&mut e, &["X ← 10", "+1 X"]);
    assert_eq!(r.len(), 2);
    assert_eq!(texts(&r[1]), ["11"]);
}

#[test]
fn redefinition_in_later_cell() {
    let mut e = engine();
    let r = run(&mut e, &["X ← 1", "X ← 2", "X"]);
    assert_eq!(texts(&r[2]), ["2"]);
    // Re-running from the middle doesn't see the old later definition.
    let r = run(&mut e, &["X ← 1", "Y ← 2", "X"]);
    assert_eq!(r.len(), 2);
    assert_eq!(texts(&r[1]), ["1"]);
}

#[test]
fn errors_roll_back_and_point_into_cell() {
    let mut e = engine();
    let r = run(&mut e, &["X ← 5", "Y ← 1\n+ [1 2] [1 2 3]", "X", "Y"]);
    assert!(!r[1].ok);
    let err = &r[1].diagnostics[0];
    assert_eq!(err.severity, Severity::Error);
    let range = err.range.expect("error range");
    assert_eq!(range.from, 6, "{range:?}: {}", err.message);
    assert!(r[2].ok);
    assert_eq!(texts(&r[2]), ["5"]);
    // Y was rolled back with the failed cell.
    assert!(!r[3].ok);
}

#[test]
fn parse_error_has_range() {
    let mut e = engine();
    let r = run(&mut e, &["1 2\n(+"]);
    assert!(!r[0].ok);
    assert!(r[0].diagnostics[0].range.is_some(), "{:#?}", r[0].diagnostics);
}

#[test]
fn error_in_function_from_other_cell_points_at_call() {
    let mut e = engine();
    let r = run(&mut e, &["F ← +[1 2]", "1\nF [1 2 3]"]);
    assert!(r[0].ok);
    assert!(!r[1].ok);
    let range = r[1].diagnostics[0].range.expect("range at the call site");
    assert_eq!(range.from, 2, "{range:?}");
}

#[test]
fn reads_virtual_files() {
    let mut e = engine();
    let r = run(&mut e, &["I ← &fras \"input.txt\"", "⧻ I", "&fras \"nope.txt\""]);
    assert!(r[0].ok, "{:#?}", r[0]);
    assert_eq!(texts(&r[1]), ["12"]);
    assert!(!r[2].ok);
    assert!(r[2].diagnostics[0].message.contains("input.txt"));
}

#[test]
fn file_change_invalidates() {
    let mut e = engine();
    run(&mut e, &["⧻ &fras \"input.txt\""]);
    e.set_file("input.txt".into(), b"abc".to_vec());
    let r = run(&mut e, &["⧻ &fras \"input.txt\""]);
    assert_eq!(texts(&r[0]), ["3"]);
}

#[test]
fn captures_stdout_and_media() {
    let mut e = engine();
    let r = run(&mut e, &["&p \"hi\"\n&p 1\n÷⟜(⇡⊟.)100"]);
    assert!(r[0].ok, "{:#?}", r[0]);
    let t = texts(&r[0]);
    assert_eq!(t[0], "stdout:hi\n1\n");
    assert_eq!(t[1], "media:image/png");
}

#[test]
fn format_turns_names_into_glyphs() {
    assert_eq!(UiuaKernel.format("rev range 3").unwrap(), "⇌ ⇡ 3");
    assert!(UiuaKernel.format("(").is_err());
}

#[test]
fn highlight_tokens() {
    let src = "F ← +1\n⇌⇡3 # hi";
    let toks = UiuaKernel.highlight(src);
    let kinds: Vec<_> = toks.iter().map(|t| t.kind).collect();
    assert!(kinds.contains(&"prim-dyadic"), "{toks:?}");
    assert!(kinds.contains(&"prim-monadic"), "{toks:?}");
    assert!(kinds.contains(&"number"), "{toks:?}");
    assert!(kinds.contains(&"comment"), "{toks:?}");
    let utf16: Vec<u16> = src.encode_utf16().collect();
    for t in &toks {
        assert!(t.from <= t.to && t.to <= utf16.len(), "{t:?}");
    }
}
