//! Uiua kernel for the notebook.
//!
//! Each cell is compiled into one long-lived [`Compiler`], the same way Uiua's
//! own REPL works: `load_str` the cell, run it, then clear the root so the next
//! cell doesn't re-execute it. Named bindings live in the compiler's assembly,
//! so a clone of the compiler is a snapshot of everything defined so far.
//!
//! Cells communicate only through bindings: each cell starts with an empty
//! stack, and whatever it leaves on the stack is its output.

use std::{any::Any, path::Path, sync::Arc};

use notebook_core::{
    Diagnostic, Evaluation, Files, Kernel, KernelInfo, Output, Range, Severity, Token,
};
use parking_lot::Mutex;
use uiua::{
    Compiler, DiagnosticKind, InputSrc, PrimClass, Primitive, Span, SpanKind, Spans, SysBackend,
    Uiua, UiuaError, UiuaErrorKind, Value,
    format::{FormatConfig, format_str},
    lsp::BindingDocsKind,
    media::SmartOutput,
};

/// Frame rate used when an array is shown as an animation.
const FRAME_RATE: f64 = 20.0;

pub struct UiuaKernel;

/// Snapshot of everything defined by the cells so far.
#[derive(Clone)]
pub struct UiuaState {
    compiler: Compiler,
}

impl Kernel for UiuaKernel {
    type State = UiuaState;

    fn info(&self) -> KernelInfo {
        KernelInfo {
            name: "Uiua".into(),
            version: uiua::VERSION.into(),
            file_extension: "ua".into(),
            line_comment: "#".into(),
        }
    }

    fn initial_state(&self) -> UiuaState {
        UiuaState {
            compiler: Compiler::with_backend(NotebookSys::default()),
        }
    }

    fn eval(&self, state: &mut UiuaState, src: &str, files: &Files) -> Evaluation {
        let backend = NotebookSys::new(files.clone());
        let outputs = backend.outputs.clone();

        let backup = state.compiler.clone();
        let comp = &mut state.compiler;
        comp.set_backend(backend);

        // The InputSrc this cell's code gets, so we can tell which spans are ours.
        let cell_src = InputSrc::Str(comp.assembly().inputs.strings.len());

        let mut env = Uiua::with_safe_sys();
        let res = comp
            .load_str(src)
            .map(drop)
            .and_then(|()| env.run_compiler(comp));

        let mut diagnostics: Vec<Diagnostic> = comp
            .take_diagnostics()
            .into_iter()
            .map(|d| Diagnostic {
                severity: match d.kind {
                    DiagnosticKind::Warning => Severity::Warning,
                    _ => Severity::Info,
                },
                message: plain_report(d.report()),
                range: cell_range(&d.span, &cell_src, src),
            })
            .collect();

        let ok = match res {
            Ok(()) => {
                comp.assembly_mut().root.clear();
                true
            }
            Err(e) => {
                diagnostics.insert(0, error_diagnostic(&e, &cell_src, src));
                // Undo anything the failed cell half-defined.
                state.compiler = backup;
                false
            }
        };
        // Don't keep a copy of the input files alive in every snapshot.
        state.compiler.set_backend(NotebookSys::default());

        let mut outputs = std::mem::take(&mut *outputs.lock());
        let sys = NotebookSys::default();
        outputs.extend(env.take_stack().into_iter().map(|v| value_output(v, &sys)));

        Evaluation {
            ok,
            outputs,
            diagnostics,
        }
    }

    fn format(&self, src: &str) -> Result<String, String> {
        let config = FormatConfig::default().with_trailing_newline(false);
        format_str(src, &config)
            .map(|f| f.output)
            .map_err(|e| plain_report(e.report()))
    }

    fn highlight(&self, src: &str) -> Vec<Token> {
        let spans = Spans::from_input(src).spans;
        let utf16 = Utf16Index::new(src);
        spans
            .into_iter()
            .filter_map(|sp| {
                let kind = token_kind(&sp.value)?;
                Some(Token {
                    from: utf16.at(sp.span.start.char_pos as usize),
                    to: utf16.at(sp.span.end.char_pos as usize),
                    kind,
                })
            })
            .collect()
    }
}

fn value_output(value: Value, sys: &NotebookSys) -> Output {
    match SmartOutput::from_value(value, FRAME_RATE, sys) {
        SmartOutput::Normal(text) => Output::Value { text },
        SmartOutput::Png(bytes, label) => Output::media("image/png", &bytes, label),
        SmartOutput::Gif(bytes, label) => Output::media("image/gif", &bytes, label),
        SmartOutput::Apng(bytes, label) => Output::media("image/apng", &bytes, label),
        SmartOutput::Wav(bytes, label) => Output::media("audio/wav", &bytes, label),
        SmartOutput::Svg { svg, .. } => Output::Svg { svg },
    }
}

fn plain_report(mut report: uiua::Report) -> String {
    report.color = false;
    report.to_string()
}

/// The range of `span` in the cell's source, if the span is in this cell.
fn cell_range(span: &Span, cell_src: &InputSrc, src: &str) -> Option<Range> {
    match span {
        Span::Code(cs) if cs.src == *cell_src => Some(Range::from_char_offsets(
            src,
            cs.start.char_pos as usize,
            cs.end.char_pos as usize,
        )),
        _ => None,
    }
}

fn error_diagnostic(e: &UiuaError, cell_src: &InputSrc, src: &str) -> Diagnostic {
    // Where the error happened, or else the outermost call made from this cell
    // (e.g. the call of a function defined in another cell).
    let primary: Option<Span> = match &*e.kind {
        UiuaErrorKind::Run { message, .. } => Some(message.span.clone()),
        UiuaErrorKind::Parse(errors, _) => errors.first().map(|e| e.span.clone().into()),
        UiuaErrorKind::Throw(_, span, _) | UiuaErrorKind::Timeout(span, _) => Some(span.clone()),
        _ => None,
    };
    let range = primary
        .iter()
        .chain(e.meta.trace.iter().map(|frame| &frame.span))
        .find_map(|span| cell_range(span, cell_src, src));
    Diagnostic {
        severity: Severity::Error,
        message: plain_report(e.report()),
        range,
    }
}

fn arity_kind(args: usize) -> &'static str {
    match args {
        0 => "prim-noadic",
        1 => "prim-monadic",
        2 => "prim-dyadic",
        3 => "prim-triadic",
        _ => "prim-tetradic",
    }
}

fn modifier_kind(margs: usize) -> &'static str {
    match margs {
        0 | 1 => "mod-monadic",
        2 => "mod-dyadic",
        _ => "mod-triadic",
    }
}

fn token_kind(kind: &SpanKind) -> Option<&'static str> {
    Some(match kind {
        SpanKind::Primitive(prim, sub) => prim_kind(*prim, sub.as_ref()),
        SpanKind::String => "string",
        SpanKind::Number => "number",
        SpanKind::Comment | SpanKind::TypeSigComment | SpanKind::OutputComment => "comment",
        SpanKind::Ident { docs, .. } => match docs.as_ref().map(|d| &d.kind) {
            Some(BindingDocsKind::Function { sig, .. }) => arity_kind(sig.args()),
            Some(BindingDocsKind::Modifier(margs)) => modifier_kind(*margs),
            _ => "ident",
        },
        SpanKind::Label => "label",
        SpanKind::Signature => "signature",
        SpanKind::Delimiter | SpanKind::FuncDelim(..) | SpanKind::MacroDelim(_) => "delim",
        SpanKind::Subscript(Some(prim), sub) => prim_kind(*prim, sub.as_ref()),
        SpanKind::Subscript(None, _) => "number",
        _ => return None,
    })
}

fn prim_kind(prim: Primitive, sub: Option<&uiua::SubscriptToken>) -> &'static str {
    if let Some(margs) = prim.modifier_args() {
        return modifier_kind(margs);
    }
    match prim.class() {
        PrimClass::Constant => "prim-constant",
        PrimClass::Arguments | PrimClass::Debug => "prim-stack",
        _ => match prim.subscript_sig(sub).map(|sig| sig.args()).or(prim.args()) {
            Some(n) => arity_kind(n),
            None => "prim-stack",
        },
    }
}

/// Converts char offsets into UTF-16 offsets.
struct Utf16Index(Vec<usize>);

impl Utf16Index {
    fn new(src: &str) -> Self {
        let mut acc = 0;
        let mut v = Vec::with_capacity(src.len() + 1);
        for c in src.chars() {
            v.push(acc);
            acc += c.len_utf16();
        }
        v.push(acc);
        Utf16Index(v)
    }
    fn at(&self, char_pos: usize) -> usize {
        self.0[char_pos.min(self.0.len() - 1)]
    }
}

/// System backend for notebook cells: a read-only virtual filesystem, and
/// everything printed or shown is collected as cell outputs.
#[derive(Default)]
pub struct NotebookSys {
    files: Files,
    outputs: Arc<Mutex<Vec<Output>>>,
}

impl NotebookSys {
    pub fn new(files: Files) -> Self {
        NotebookSys {
            files,
            outputs: Default::default(),
        }
    }

    fn push_text(&self, s: &str) {
        let mut outputs = self.outputs.lock();
        if let Some(Output::Stdout { text }) = outputs.last_mut() {
            text.push_str(s);
        } else {
            outputs.push(Output::Stdout { text: s.into() });
        }
    }

    fn push(&self, output: Output) {
        self.outputs.lock().push(output);
    }

    fn normalize(path: &str) -> &str {
        path.trim_start_matches("./")
    }
}

impl SysBackend for NotebookSys {
    fn any(&self) -> &dyn Any {
        self
    }
    fn any_mut(&mut self) -> &mut dyn Any {
        self
    }
    fn print_str_stdout(&self, s: &str) -> Result<(), String> {
        self.push_text(s);
        Ok(())
    }
    fn print_str_stderr(&self, s: &str) -> Result<(), String> {
        self.push_text(s);
        Ok(())
    }
    fn print_str_trace(&self, s: &str) {
        self.push_text(s);
    }
    fn file_exists(&self, path: &str) -> bool {
        self.files.contains_key(Self::normalize(path))
    }
    fn is_file(&self, path: &str) -> Result<bool, String> {
        Ok(self.file_exists(path))
    }
    fn list_dir(&self, path: &str) -> Result<Vec<String>, String> {
        match Self::normalize(path) {
            "" | "." => Ok(self.files.keys().cloned().collect()),
            _ => Err(format!("No such directory: {path}")),
        }
    }
    fn file_read_all(&self, path: &Path) -> Result<Vec<u8>, String> {
        let p = path.to_string_lossy();
        self.files.get(Self::normalize(&p)).cloned().ok_or_else(|| {
            let mut available: Vec<_> = self.files.keys().map(|k| format!("{k:?}")).collect();
            if available.is_empty() {
                available.push("none".into());
            }
            format!(
                "File {p:?} not found. Add it in the Inputs panel. Available files: {}",
                available.join(", ")
            )
        })
    }
    fn show_image(&self, image: image::DynamicImage, label: Option<&str>) -> Result<(), String> {
        let mut bytes = std::io::Cursor::new(Vec::new());
        image
            .write_to(&mut bytes, image::ImageFormat::Png)
            .map_err(|e| e.to_string())?;
        self.push(Output::media("image/png", bytes.get_ref(), label.map(Into::into)));
        Ok(())
    }
    fn show_gif(&self, gif_bytes: Vec<u8>, label: Option<&str>) -> Result<(), String> {
        self.push(Output::media("image/gif", &gif_bytes, label.map(Into::into)));
        Ok(())
    }
    fn show_apng(&self, apng_bytes: Vec<u8>, label: Option<&str>) -> Result<(), String> {
        self.push(Output::media("image/apng", &apng_bytes, label.map(Into::into)));
        Ok(())
    }
    fn play_audio(&self, wave_bytes: Vec<u8>, label: Option<&str>) -> Result<(), String> {
        self.push(Output::media("audio/wav", &wave_bytes, label.map(Into::into)));
        Ok(())
    }
}

#[cfg(test)]
mod tests;
