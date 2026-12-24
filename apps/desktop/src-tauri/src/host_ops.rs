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
use tauri::AppHandle;

fn json<T: serde::Serialize>(v: T) -> Result<serde_json::Value, String> {
    serde_json::to_value(v).map_err(|e| e.to_string())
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
}
