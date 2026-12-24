// The gateway's door to host-side operations (osd_core::gateway::HostOps):
// remote compute relayed to the desktop owner's browser. Every method
// delegates to the SAME functions the desktop window calls, so there is one
// implementation of each operation and one set of gates (`is_safe_host`,
// `is_safe_job_id`, answers to the PTY never argv). DTOs cross as JSON to
// keep osd-core decoupled from this crate's types.
//
// The async commands are waited on with `block_on`: gateway handlers run on
// their own plain threads (one per connection), never inside the async
// runtime, and the longest wait is one ssh round-trip (ConnectTimeout=8).
use std::collections::HashMap;
use std::sync::{Mutex, Once, OnceLock};

use tauri::{AppHandle, Listener, Manager};

fn json<T: serde::Serialize>(v: T) -> Result<serde_json::Value, String> {
    serde_json::to_value(v).map_err(|e| e.to_string())
}

// ---- provisioning task registry ----
//
// A provisioning run (uv into an isolated env) outlives any request, so the
// gateway starts it and the web client polls. The desktop already streams
// every output line as a `setup-progress` event; one app-lifetime listener
// mirrors the LATEST line per task here, and the spawn wrappers below record
// running/outcome — so the web poll reads exactly what the desktop sees.

#[derive(Clone, Default, serde::Serialize)]
struct TaskState {
    running: bool,
    line: Option<String>,
    error: Option<String>,
}

static TASKS: OnceLock<Mutex<HashMap<String, TaskState>>> = OnceLock::new();
static LISTEN: Once = Once::new();

fn tasks() -> &'static Mutex<HashMap<String, TaskState>> {
    TASKS.get_or_init(Mutex::default)
}

fn listen_once(app: &AppHandle) {
    let handle = app.clone();
    LISTEN.call_once(move || {
        handle.listen_any("setup-progress", |event| {
            let Ok(p) = serde_json::from_str::<serde_json::Value>(event.payload()) else {
                return;
            };
            let (Some(task), Some(line)) = (p["task"].as_str(), p["line"].as_str()) else {
                return;
            };
            tasks().lock().unwrap().entry(task.to_string()).or_default().line =
                Some(line.to_string());
        });
    });
}

fn finish(name: &str, error: Option<String>) {
    let mut t = tasks().lock().unwrap();
    let e = t.entry(name.to_string()).or_default();
    e.running = false;
    e.error = error;
}

/// The registry's exclusion, held by the RUN itself: the setup commands take
/// one at their top, so a desktop click and a gateway request contend for the
/// same slot (two uv runs into one env race each other), and an unwinding run
/// releases it on drop instead of wedging "already running" until restart.
pub(crate) struct TaskGuard(&'static str);

impl TaskGuard {
    pub(crate) fn begin(name: &'static str) -> Result<Self, String> {
        let mut t = tasks().lock().unwrap();
        let e = t.entry(name.to_string()).or_default();
        if e.running {
            return Err(format!("{name} setup is already running"));
        }
        *e = TaskState { running: true, line: None, error: None };
        Ok(TaskGuard(name))
    }
}

impl Drop for TaskGuard {
    fn drop(&mut self) {
        // No outcome here: the caller that saw the result records it after
        // this drop (`finish` below); a panic leaves error unset, not a wedge.
        finish(self.0, None);
    }
}

/// The gateway's synchronous refusal (409) while a run is live. The guard
/// inside the command is the real exclusion; this only answers early.
fn refuse_running(name: &str) -> Result<(), String> {
    if tasks().lock().unwrap().get(name).is_some_and(|e| e.running) {
        return Err(format!("{name} setup is already running"));
    }
    Ok(())
}

pub struct GatewayHostOps(pub AppHandle);

impl osd_core::gateway::HostOps for GatewayHostOps {
    fn compute_machines(&self) -> Result<serde_json::Value, String> {
        crate::compute::compute_machines(self.0.clone()).and_then(json)
    }

    fn compute_add(&self, host: &str, label: Option<&str>) -> Result<(), String> {
        crate::compute::add_compute_machine(self.0.clone(), host.to_string(), label.map(str::to_string))
    }

    fn compute_remove(&self, host: &str) -> Result<(), String> {
        crate::compute::remove_compute_machine(self.0.clone(), host.to_string())
    }

    fn compute_probe(&self, host: &str) -> Result<serde_json::Value, String> {
        tauri::async_runtime::block_on(crate::compute::compute_probe(self.0.clone(), host.to_string()))
            .and_then(json)
    }

    fn compute_jobs(&self, host: &str) -> Result<serde_json::Value, String> {
        tauri::async_runtime::block_on(crate::compute::compute_jobs(self.0.clone(), host.to_string()))
            .and_then(json)
    }

    fn compute_cancel(&self, host: &str, job: &str) -> Result<(), String> {
        tauri::async_runtime::block_on(crate::compute::compute_cancel(
            self.0.clone(),
            host.to_string(),
            job.to_string(),
        ))
    }

    fn ssh_hosts(&self) -> Result<Vec<String>, String> {
        crate::compute::list_ssh_hosts(self.0.clone())
    }

    fn modal_status(&self) -> Result<serde_json::Value, String> {
        tauri::async_runtime::block_on(crate::modal::modal_status(self.0.clone())).and_then(json)
    }

    fn ssh_state(&self) -> Result<serde_json::Value, String> {
        Ok(serde_json::json!({
            "sessions": json(crate::ssh_session::ssh_sessions(self.0.clone()))?,
            "sharing": crate::ssh_session::ssh_sharing_supported(),
        }))
    }

    fn ssh_connect(&self, host: &str) -> Result<(), String> {
        crate::ssh_session::ssh_connect(self.0.clone(), host.to_string())
    }

    fn ssh_answer(&self, host: &str, secret: &str) -> Result<(), String> {
        crate::ssh_session::ssh_answer(self.0.clone(), host.to_string(), secret.to_string())
    }

    fn ssh_disconnect(&self, host: &str) -> Result<(), String> {
        crate::ssh_session::ssh_disconnect(self.0.clone(), host.to_string())
    }

    fn setup_state(&self) -> Result<serde_json::Value, String> {
        let tasks = tasks().lock().unwrap().clone();
        let python = crate::science_mcp::science_mcp_python(self.0.clone())?;
        let j = crate::jupyter::jupyter_status(self.0.clone(), self.0.state());
        // Deliberately NOT the desktop's JupyterStatus: that one carries the
        // kernel token and absolute paths, which have no business on the wire.
        Ok(serde_json::json!({
            "tasks": tasks,
            "sciencePython": python,
            "jupyter": { "installed": j.installed, "running": j.running },
        }))
    }

    fn provision_science(&self, package: &str) -> Result<(), String> {
        // Validate NOW so the owner's request fails loudly, not minutes later
        // in a polled error field. The install validates again on its own.
        if !crate::science_mcp::is_safe_package(package) {
            return Err("invalid package name".into());
        }
        listen_once(&self.0);
        refuse_running("science")?;
        let app = self.0.clone();
        let package = package.to_string();
        tauri::async_runtime::spawn(async move {
            // The command holds the TaskGuard; recording the outcome AFTER it
            // returns (and its guard dropped) is what the web poll reads.
            let r = crate::science_mcp::setup_science_mcp(app, package).await;
            finish("science", r.err());
        });
        Ok(())
    }

    fn provision_jupyter(&self) -> Result<(), String> {
        listen_once(&self.0);
        refuse_running("jupyter")?;
        let app = self.0.clone();
        tauri::async_runtime::spawn(async move {
            let r = provision_jupyter_run(&app).await;
            finish("jupyter", r.err());
        });
        Ok(())
    }

    fn provision_browser(&self) -> Result<(), String> {
        listen_once(&self.0);
        refuse_running("browser")?;
        let app = self.0.clone();
        tauri::async_runtime::spawn(async move {
            let r = crate::browser::setup_browser_chrome(app).await;
            finish("browser", r.err());
        });
        Ok(())
    }

    fn browser_state(&self) -> Result<serde_json::Value, String> {
        let app = &self.0;
        let bin = crate::browser::agent_browser_bin(app.clone())?;
        let proxy_bin = crate::browser::browser_mcp_bin()?;
        let chrome = crate::browser::detect_chrome();
        let profiles =
            tauri::async_runtime::block_on(crate::browser::agent_browser_profiles(app.clone()))
                .unwrap_or_default();
        // Display only — and a proxy URL may carry credentials in its
        // userinfo, which must not be served to the un-elevated token.
        let proxy = crate::runtime::get_proxy_setting(app.clone())
            .ok()
            .and_then(|p| p["effective"].as_str().map(strip_userinfo));
        // The live entry's settings, parsed HERE: the web client's config
        // reads are structurally masked, so this is where its form state
        // comes from. Nothing in the entry is a secret — paths and flags.
        let current = osd_core::runtime::read_opencode_config(&crate::env_of(app))
            .ok()
            .and_then(|cfg| browser_entry_state(&cfg["mcp"]["open-science-browser"]));
        Ok(serde_json::json!({
            "bins": { "bin": bin, "proxyBin": proxy_bin },
            "chrome": json(chrome)?,
            "profiles": json(profiles)?,
            "proxy": proxy,
            "current": current,
        }))
    }

    fn browser_close(&self) -> Result<(), String> {
        tauri::async_runtime::block_on(crate::browser::close_agent_browser(self.0.clone()))
    }
}

/// `scheme://host:port/...` with any `user:pass@` removed.
fn strip_userinfo(url: &str) -> String {
    let Some(scheme_end) = url.find("://") else {
        return url.to_string();
    };
    let (scheme, rest) = url.split_at(scheme_end + 3);
    let authority_end = rest.find('/').unwrap_or(rest.len());
    match rest[..authority_end].rfind('@') {
        Some(at) => format!("{scheme}{}", &rest[at + 1..]),
        None => url.to_string(),
    }
}

/// `{hasExecutablePath, profile, headed, domains, tools}` from the live
/// browser MCP entry, or None while none is registered. Mirrors what the
/// Settings form derives from the entry's environment on the desktop.
fn browser_entry_state(entry: &serde_json::Value) -> Option<serde_json::Value> {
    if !entry.is_object() {
        return None;
    }
    let env = &entry["environment"];
    let command: Vec<&str> =
        entry["command"].as_array().into_iter().flatten().filter_map(|v| v.as_str()).collect();
    let tools = command
        .iter()
        .position(|a| *a == "--tools")
        .and_then(|i| command.get(i + 1))
        .copied()
        .unwrap_or("core");
    Some(serde_json::json!({
        "hasExecutablePath": env["AGENT_BROWSER_EXECUTABLE_PATH"].as_str().is_some(),
        "profile": env["AGENT_BROWSER_PROFILE"].as_str().unwrap_or(""),
        "headed": env["AGENT_BROWSER_HEADED"].as_str() == Some("true"),
        "domains": env["AGENT_BROWSER_ALLOWED_DOMAINS"].as_str().unwrap_or(""),
        "tools": tools,
    }))
}

/// The desktop's whole "enable Jupyter" flow (setup → start → register), run
/// host-side so JUPYTER_TOKEN never crosses the wire: the web client only ever
/// learns installed/running, and the MCP entry is written here, exactly as
/// `lib/setup.ts enableJupyter` writes it on the desktop.
async fn provision_jupyter_run(app: &AppHandle) -> Result<(), String> {
    crate::jupyter::setup_jupyter(app.clone()).await?;
    let s = crate::jupyter::start_jupyter(app.clone(), app.state())?;
    let (Some(url), Some(token), Some(command)) = (s.url, s.token, s.mcp_command) else {
        return Err("setup finished incomplete".into());
    };
    osd_core::runtime::patch_opencode_config(
        &crate::env_of(app),
        serde_json::json!({ "mcp": { "jupyter": {
            "type": "local",
            "command": [command],
            "enabled": true,
            "environment": {
                "JUPYTER_URL": url,
                "JUPYTER_TOKEN": token,
                "ALLOW_IMG_OUTPUT": "true",
            },
        }}}),
    )
}
