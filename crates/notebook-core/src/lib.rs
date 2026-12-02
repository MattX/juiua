//! Language-agnostic core of the notebook.
//!
//! A language plugs in by implementing [`Kernel`]. The [`Engine`] owns a kernel
//! and gives the notebook its reactive behaviour: it remembers the kernel state
//! after every cell, so when the notebook changes only the first changed cell
//! and the cells below it are re-run.
//!
//! All types here serialize to the JSON shapes described in `web/src/protocol.ts`.

use std::collections::{BTreeMap, VecDeque};

use base64::Engine as _;
use serde::{Deserialize, Serialize};

/// Virtual files visible to programs, by path.
pub type Files = BTreeMap<String, Vec<u8>>;

/// Static description of a kernel.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KernelInfo {
    pub name: String,
    pub version: String,
    /// Extension of exported notebook files, without the dot.
    pub file_extension: String,
    /// Line comment prefix, used for cell separators in exported files.
    pub line_comment: String,
}

/// A range in a cell's source, in UTF-16 code units (JS string indices).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Range {
    pub from: usize,
    pub to: usize,
}

impl Range {
    /// Build a range from Unicode scalar (char) offsets into `src`.
    pub fn from_char_offsets(src: &str, from: usize, to: usize) -> Range {
        let mut utf16 = 0;
        let (mut a, mut b) = (None, None);
        for (i, c) in src.chars().enumerate() {
            if i == from {
                a = Some(utf16);
            }
            if i == to {
                b = Some(utf16);
            }
            utf16 += c.len_utf16();
        }
        let a = a.unwrap_or(utf16);
        let b = b.unwrap_or(utf16).max(a);
        Range { from: a, to: b }
    }
}

/// Something a cell produced.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Output {
    /// Text written by the program.
    Stdout { text: String },
    /// A resulting value, pretty-printed.
    Value { text: String },
    /// Binary media, base64-encoded.
    Media {
        mime: String,
        data: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        label: Option<String>,
    },
    /// Raw SVG markup.
    Svg { svg: String },
}

impl Output {
    pub fn media(mime: &str, bytes: &[u8], label: Option<String>) -> Output {
        Output::Media {
            mime: mime.into(),
            data: base64::engine::general_purpose::STANDARD.encode(bytes),
            label,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Severity {
    Error,
    Warning,
    Info,
}

#[derive(Debug, Clone, Serialize)]
pub struct Diagnostic {
    pub severity: Severity,
    /// Full plain-text report.
    pub message: String,
    /// Location in the cell's source, when the problem is located in this cell.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub range: Option<Range>,
}

/// What a kernel returns from evaluating a cell.
#[derive(Debug, Clone, Default)]
pub struct Evaluation {
    pub ok: bool,
    pub outputs: Vec<Output>,
    pub diagnostics: Vec<Diagnostic>,
}

/// Result of a cell, as sent to the UI.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CellResult {
    pub id: String,
    pub ok: bool,
    pub outputs: Vec<Output>,
    pub diagnostics: Vec<Diagnostic>,
    pub time_ms: f64,
}

/// A syntax-highlighting token, in UTF-16 offsets.
#[derive(Debug, Clone, Serialize)]
pub struct Token {
    pub from: usize,
    pub to: usize,
    pub kind: &'static str,
}

#[derive(Debug, Clone, Serialize)]
#[serde(untagged)]
pub enum FormatResult {
    Ok { ok: True, src: String },
    Err { ok: False, message: String },
}

/// Serializes as `true`.
#[derive(Debug, Clone, Copy)]
pub struct True;
/// Serializes as `false`.
#[derive(Debug, Clone, Copy)]
pub struct False;
impl Serialize for True {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_bool(true)
    }
}
impl Serialize for False {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_bool(false)
    }
}

impl From<Result<String, String>> for FormatResult {
    fn from(r: Result<String, String>) -> Self {
        match r {
            Ok(src) => FormatResult::Ok { ok: True, src },
            Err(message) => FormatResult::Err { ok: False, message },
        }
    }
}

/// A cell as declared by the UI.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct CellInput {
    pub id: String,
    pub src: String,
}

/// The interface a language has to implement.
pub trait Kernel {
    /// Everything a cell can see from the cells above it (bindings, ...).
    ///
    /// The engine stores one state per cell, so cloning should be cheap
    /// (share large data structurally).
    type State: Clone;

    fn info(&self) -> KernelInfo;

    /// The state before the first cell.
    fn initial_state(&self) -> Self::State;

    /// Evaluate one cell on top of `state`, updating it with whatever the cell
    /// defines. If the cell fails, `state` must still be usable by the cells
    /// below (typically: left unchanged).
    fn eval(&self, state: &mut Self::State, src: &str, files: &Files) -> Evaluation;

    /// Canonicalize a cell's source (Uiua: turn names into glyphs).
    fn format(&self, src: &str) -> Result<String, String> {
        Ok(src.to_string())
    }

    fn highlight(&self, _src: &str) -> Vec<Token> {
        Vec::new()
    }
}

struct CacheEntry<S> {
    cell: CellInput,
    /// The kernel state after this cell ran.
    state: S,
}

/// Runs a notebook on a kernel, re-running only what changed.
pub struct Engine<K: Kernel> {
    kernel: K,
    files: Files,
    cache: Vec<CacheEntry<K::State>>,
    pending: VecDeque<CellInput>,
    clock: fn() -> f64,
}

impl<K: Kernel> Engine<K> {
    /// `clock` returns the current time in milliseconds.
    pub fn new(kernel: K, clock: fn() -> f64) -> Self {
        Engine {
            kernel,
            files: Files::new(),
            cache: Vec::new(),
            pending: VecDeque::new(),
            clock,
        }
    }

    pub fn kernel(&self) -> &K {
        &self.kernel
    }

    pub fn info(&self) -> KernelInfo {
        self.kernel.info()
    }

    /// Create or replace a virtual file. Invalidates every cached cell.
    pub fn set_file(&mut self, path: String, contents: Vec<u8>) {
        if self.files.get(&path) != Some(&contents) {
            self.files.insert(path, contents);
            self.cache.clear();
        }
    }

    pub fn remove_file(&mut self, path: &str) {
        if self.files.remove(path).is_some() {
            self.cache.clear();
        }
    }

    /// Declare the current cells. Returns the ids of the cells that need to
    /// run, in order: every cell from the first one that differs from the
    /// cached run.
    pub fn plan(&mut self, cells: Vec<CellInput>) -> Vec<String> {
        let unchanged = self
            .cache
            .iter()
            .zip(&cells)
            .take_while(|(entry, cell)| entry.cell == **cell)
            .count();
        self.cache.truncate(unchanged);
        self.pending = cells.into_iter().skip(unchanged).collect();
        self.pending.iter().map(|c| c.id.clone()).collect()
    }

    /// Run the next pending cell, if any.
    pub fn run_next(&mut self) -> Option<CellResult> {
        let cell = self.pending.pop_front()?;
        let mut state = match self.cache.last() {
            Some(entry) => entry.state.clone(),
            None => self.kernel.initial_state(),
        };
        let start = (self.clock)();
        let eval = self.kernel.eval(&mut state, &cell.src, &self.files);
        let time_ms = (self.clock)() - start;
        let result = CellResult {
            id: cell.id.clone(),
            ok: eval.ok,
            outputs: eval.outputs,
            diagnostics: eval.diagnostics,
            time_ms,
        };
        self.cache.push(CacheEntry { cell, state });
        Some(result)
    }

    /// Run every pending cell.
    pub fn run_all(&mut self) -> Vec<CellResult> {
        std::iter::from_fn(|| self.run_next()).collect()
    }

    pub fn format(&self, src: &str) -> FormatResult {
        self.kernel.format(src).into()
    }

    pub fn highlight(&self, src: &str) -> Vec<Token> {
        self.kernel.highlight(src)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    /// Toy kernel: state is a list of numbers; a cell is a number to push,
    /// its output is the running sum. Counts evaluations.
    struct Sum {
        evals: Cell<usize>,
    }

    impl Kernel for Sum {
        type State = Vec<i64>;
        fn info(&self) -> KernelInfo {
            KernelInfo {
                name: "sum".into(),
                version: "0".into(),
                file_extension: "txt".into(),
                line_comment: "#".into(),
            }
        }
        fn initial_state(&self) -> Vec<i64> {
            Vec::new()
        }
        fn eval(&self, state: &mut Vec<i64>, src: &str, _: &Files) -> Evaluation {
            self.evals.set(self.evals.get() + 1);
            match src.trim().parse() {
                Ok(n) => {
                    state.push(n);
                    Evaluation {
                        ok: true,
                        outputs: vec![Output::Value {
                            text: state.iter().sum::<i64>().to_string(),
                        }],
                        diagnostics: vec![],
                    }
                }
                Err(e) => Evaluation {
                    ok: false,
                    outputs: vec![],
                    diagnostics: vec![Diagnostic {
                        severity: Severity::Error,
                        message: e.to_string(),
                        range: None,
                    }],
                },
            }
        }
    }

    fn cells(srcs: &[(&str, &str)]) -> Vec<CellInput> {
        srcs.iter()
            .map(|(id, src)| CellInput { id: id.to_string(), src: src.to_string() })
            .collect()
    }

    fn value(r: &CellResult) -> &str {
        match &r.outputs[0] {
            Output::Value { text } => text,
            _ => panic!(),
        }
    }

    #[test]
    fn reruns_only_from_first_change() {
        let mut e = Engine::new(Sum { evals: Cell::new(0) }, || 0.0);
        assert_eq!(e.plan(cells(&[("a", "1"), ("b", "2"), ("c", "3")])), ["a", "b", "c"]);
        let r = e.run_all();
        assert_eq!(r.iter().map(value).collect::<Vec<_>>(), ["1", "3", "6"]);
        assert_eq!(e.kernel().evals.get(), 3);

        // Change the middle cell: a is cached.
        assert_eq!(e.plan(cells(&[("a", "1"), ("b", "20"), ("c", "3")])), ["b", "c"]);
        let r = e.run_all();
        assert_eq!(r.iter().map(value).collect::<Vec<_>>(), ["21", "24"]);
        assert_eq!(e.kernel().evals.get(), 5);

        // Nothing changed.
        assert!(e.plan(cells(&[("a", "1"), ("b", "20"), ("c", "3")])).is_empty());

        // Append a cell.
        assert_eq!(e.plan(cells(&[("a", "1"), ("b", "20"), ("c", "3"), ("d", "4")])), ["d"]);
        assert_eq!(value(&e.run_next().unwrap()), "28");

        // Reorder.
        assert_eq!(e.plan(cells(&[("a", "1"), ("c", "3"), ("b", "20")])), ["c", "b"]);

        // Files invalidate everything.
        e.run_all();
        e.set_file("input.txt".into(), b"x".to_vec());
        assert_eq!(e.plan(cells(&[("a", "1"), ("c", "3"), ("b", "20")])).len(), 3);
    }

    #[test]
    fn errors_leave_state_for_cells_below() {
        let mut e = Engine::new(Sum { evals: Cell::new(0) }, || 0.0);
        e.plan(cells(&[("a", "1"), ("b", "oops"), ("c", "3")]));
        let r = e.run_all();
        assert!(!r[1].ok);
        assert_eq!(value(&r[2]), "4");
    }

    #[test]
    fn utf16_ranges() {
        // '𝄞' is 2 UTF-16 units.
        let r = Range::from_char_offsets("a𝄞b", 2, 3);
        assert_eq!(r, Range { from: 3, to: 4 });
        let r = Range::from_char_offsets("ab", 1, 99);
        assert_eq!(r, Range { from: 1, to: 2 });
    }
}
