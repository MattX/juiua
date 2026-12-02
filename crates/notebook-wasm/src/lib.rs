//! Browser binding: exposes an `Engine` class to JS (see `WasmEngine` in
//! `web/src/protocol.ts`). Complex values cross the boundary as JSON strings.

use notebook_core::{CellInput, Engine as CoreEngine};
use wasm_bindgen::prelude::*;

/// The language this build ships.
type Lang = kernel_uiua::UiuaKernel;
fn kernel() -> Lang {
    kernel_uiua::UiuaKernel
}

fn now_ms() -> f64 {
    js_sys::Reflect::get(&js_sys::global(), &"performance".into())
        .ok()
        .and_then(|perf| {
            let now = js_sys::Reflect::get(&perf, &"now".into()).ok()?;
            now.dyn_into::<js_sys::Function>().ok()?.call0(&perf).ok()?.as_f64()
        })
        .unwrap_or_else(js_sys::Date::now)
}

fn json<T: serde::Serialize>(value: &T) -> String {
    serde_json::to_string(value).expect("serializable")
}

#[wasm_bindgen]
pub struct Engine(CoreEngine<Lang>);

#[wasm_bindgen]
impl Engine {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Engine {
        console_error_panic_hook::set_once();
        Engine(CoreEngine::new(kernel(), now_ms))
    }

    pub fn info(&self) -> String {
        json(&self.0.info())
    }

    pub fn set_file(&mut self, path: String, contents: String) {
        self.0.set_file(path, contents.into_bytes());
    }

    pub fn remove_file(&mut self, path: &str) {
        self.0.remove_file(path);
    }

    pub fn plan(&mut self, cells_json: &str) -> Result<String, JsError> {
        let cells: Vec<CellInput> = serde_json::from_str(cells_json)?;
        Ok(json(&self.0.plan(cells)))
    }

    pub fn run_next(&mut self) -> Option<String> {
        self.0.run_next().map(|r| json(&r))
    }

    pub fn format(&self, src: &str) -> String {
        json(&self.0.format(src))
    }

    pub fn highlight(&self, src: &str) -> String {
        json(&self.0.highlight(src))
    }
}

impl Default for Engine {
    fn default() -> Self {
        Self::new()
    }
}
