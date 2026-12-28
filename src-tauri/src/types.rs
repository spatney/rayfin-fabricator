//! Serde DTOs mirroring `src/shared/ipc.ts`. Field names are serialized as
//! camelCase to match the renderer contract.
#![allow(dead_code)]

use serde::{Deserialize, Serialize};

/* ----------------------------- versions ----------------------------- */

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AppVersions {
  /// The Fabricator application version.
  pub app: String,
  /// The Tauri framework version.
  pub tauri: String,
  /// WebView2 runtime version on Windows (the embedded browser engine).
  pub webview2: String,
  /// The GitHub Copilot CLI version actually running, self-reported via
  /// `--version`. The CLI self-updates past the SDK's bundled pin, so this can
  /// be newer than `copilot_bundled`. `None` if the platform isn't bundled or
  /// the probe failed.
  pub copilot: Option<String>,
  /// The SDK's *pinned* bundled CLI version (from the install dir). The renderer
  /// shows it alongside `copilot` when the two differ. Omitted when it can't be
  /// determined (e.g. the platform isn't bundled).
  #[serde(skip_serializing_if = "Option::is_none")]
  pub copilot_bundled: Option<String>,
  /// The rayfin-local that runs apps on this computer: the version a local
  /// backend reported this session, else the one Fabricator runs reports.
  /// `None` when neither says.
  pub rayfin_local: Option<String>,
}

/* ----------------------------- updates ----------------------------- */

/// An available application update, surfaced to the renderer as `AppUpdateInfo`.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
  /// The available (newer) version.
  pub version: String,
  /// The currently running app version.
  pub current_version: String,
  /// Release notes / body, when published.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub notes: Option<String>,
  /// Publish date, when present.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub date: Option<String>,
}

/// Background-download progress for an update, streamed on `update:progress`.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgress {
  /// Bytes downloaded so far.
  pub downloaded: u64,
  /// Total bytes to download, when the server reports a content length.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub total: Option<u64>,
}

/* ----------------------------- doctor ----------------------------- */

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ToolStatus {
  pub id: String,
  pub name: String,
  pub found: bool,
  /// True when the version check succeeds and meets any minimum requirement.
  pub satisfied: bool,
  pub version: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub check_error: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub min_version: Option<String>,
  pub install_hint: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub install_url: Option<String>,
  pub auto_installable: bool,
  pub required: bool,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct DoctorReport {
  pub tools: Vec<ToolStatus>,
  pub ready: bool,
}

/* ----------------------------- auth ----------------------------- */

#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct CopilotAuthStatus {
  pub signed_in: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub user: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub host: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  /// The user has models of their own that can run (Accounts → Model
  /// providers), so Fabricator works without a Copilot sign-in.
  #[serde(skip_serializing_if = "std::ops::Not::not")]
  pub own_models: bool,
}

#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct RayfinAuthStatus {
  pub signed_in: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub user: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub tenant: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  /// Signed in as far as the Rayfin CLI knows, but the check couldn't confirm it
  /// with Fabric (offline, a timeout, or a check that couldn't run); `error` says why.
  #[serde(skip_serializing_if = "std::ops::Not::not")]
  pub unverified: bool,
}

#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct AzAuthStatus {
  pub signed_in: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub user: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub tenant: Option<String>,
  /// The directory's display name (or default domain) for `tenant`.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub tenant_name: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
}

#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct AuthStatus {
  pub copilot: CopilotAuthStatus,
  pub rayfin: RayfinAuthStatus,
  pub az: AzAuthStatus,
}

/// The providers one `auth_check` verified; the others are omitted.
#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct AuthCheck {
  #[serde(skip_serializing_if = "Option::is_none")]
  pub copilot: Option<CopilotAuthStatus>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub rayfin: Option<RayfinAuthStatus>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub az: Option<AzAuthStatus>,
}

/// A Microsoft Fabric account signed in on this computer (one Rayfin CLI config folder).
#[derive(Serialize, Clone, Default, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FabricAccount {
  pub id: String,
  pub user: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub tenant: Option<String>,
  /// The account deploys, workspace lists, sharing and secrets use.
  pub active: bool,
  /// The Rayfin CLI's own sign-in, which `rayfin` in a terminal also uses.
  pub shared: bool,
}

#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct FabricAccountsResult {
  /// Active account first.
  pub accounts: Vec<FabricAccount>,
  /// The accounts' tokens live in one OS keychain entry (macOS), so signing
  /// out of one signs them all out.
  pub shared_token_store: bool,
}

/// An account (user in a tenant) the Azure CLI is signed in to.
#[derive(Serialize, Clone, Default, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AzureAccount {
  pub user: String,
  pub tenant: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub tenant_name: Option<String>,
  /// The subscription (or tenant-level entry) `az account set` selects it with.
  pub subscription: String,
  /// The Azure CLI's current account, which Fabricator and the terminal use.
  pub active: bool,
}

#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct AzureAccountsResult {
  pub az_installed: bool,
  /// Active account first.
  pub accounts: Vec<AzureAccount>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
}

/// Identifies a particular Azure CLI sign-in, never its credentials.
#[derive(Deserialize, Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AzureRepoAccount {
  pub user: String,
  pub tenant: String,
  pub subscription: String,
}

/* ----------------------------- fabric ----------------------------- */

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FabricWorkspace {
  pub id: String,
  pub display_name: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub r#type: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub capacity_id: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub region: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub sku: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub capacity_name: Option<String>,
  pub capacity_kind: String,
  pub eligible: bool,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FabricWorkspacesResult {
  pub ok: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub workspaces: Option<Vec<FabricWorkspace>>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub needs_login: Option<bool>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  /// On a successful listing, whether this app can publish to a Pro workspace.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub pro_workspaces: Option<ProWorkspaces>,
}

/// What publishing to a Pro workspace needs, and whether the app has it.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProWorkspaces {
  /// The app's Rayfin CLI is `needs` or later, so its Pro workspaces are eligible.
  pub ready: bool,
  /// The first Rayfin version that publishes to a Pro workspace.
  pub needs: String,
  /// The app's Rayfin CLI version, when it's installed.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub rayfin: Option<String>,
  /// What the app uses that Pro workspaces don't support, so publishing it to
  /// one will likely fail.
  #[serde(default, skip_serializing_if = "Vec::is_empty")]
  pub unsupported: Vec<ProUnsupported>,
}

/// Something an app's `rayfin.yml` turns on that Pro workspaces don't support.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ProUnsupported {
  /// `services.storage`.
  Storage,
  /// `services.functions`, or dynamic claims, which run on them.
  Functions,
  /// `services.data` on MSSQL: Pro workspaces need `dialect: postgresql`.
  Mssql,
}

/// A dedicated capacity the signed-in user can create a workspace on.
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FabricCapacity {
  pub id: String,
  pub display_name: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub sku: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub region: Option<String>,
  /// F* = fabric, P* (not PP) = premium, PP* = other (PPU, ineligible).
  pub kind: String,
  pub eligible: bool,
}

/// Outcome of listing eligible Fabric capacities (never throws across IPC).
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FabricCapacitiesResult {
  pub ok: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub capacities: Option<Vec<FabricCapacity>>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub needs_login: Option<bool>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
}

/// Outcome of creating + assigning a new Fabric workspace (never throws).
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FabricCreateWorkspaceResult {
  pub ok: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub workspace_id: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub needs_login: Option<bool>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FabricDeleteFailure {
  pub name: String,
  pub error: String,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FabricDeleteResult {
  pub ok: bool,
  pub deleted: u32,
  pub failures: Vec<FabricDeleteFailure>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub needs_login: Option<bool>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
}

/// One semantic-model connection declared in a project's `fabric.yaml`
/// (active profile). `item_id` is the Power BI dataset id. Surfaced to the Share
/// dialog so the user can see which models will be auto-shared.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SemanticModelRef {
  pub alias: String,
  pub workspace_id: String,
  pub item_id: String,
}

/// The outcome of one grant (the app role assignment, or one model share).
#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct FabricShareGrant {
  pub ok: bool,
  /// True when the principal already had the access (idempotent no-op).
  #[serde(skip_serializing_if = "Option::is_none")]
  pub skipped: Option<bool>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
}

/// The outcome of granting Build on one semantic model, carrying its identity so
/// the UI can label the row.
#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct FabricShareModelGrant {
  #[serde(skip_serializing_if = "Option::is_none")]
  pub alias: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub item_id: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub workspace_id: Option<String>,
  pub ok: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub skipped: Option<bool>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
}

/// Per-recipient result: whether the email resolved to a directory principal, and
/// the outcome of the app grant plus each different-workspace model grant.
#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct FabricShareRecipientResult {
  pub email: String,
  pub resolved: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub principal_type: Option<String>,
  pub app: FabricShareGrant,
  pub models: Vec<FabricShareModelGrant>,
}

/// Outcome of sharing a deployment's app (+ its different-workspace semantic
/// models) with a set of recipients. Never throws across IPC — a global failure
/// (no cached session / missing Azure CLI) sets `ok:false` with
/// `needs_login`/`needs_az`/`error`; partial failures are reported per recipient.
#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct FabricShareResult {
  pub ok: bool,
  pub recipients: Vec<FabricShareRecipientResult>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub needs_login: Option<bool>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub needs_az: Option<bool>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
}

impl FabricShareResult {
  /// Build a global `ok:false` failure (no recipients processed).
  pub fn failure(error: String) -> Self {
    FabricShareResult {
      ok: false,
      recipients: vec![],
      needs_login: None,
      needs_az: None,
      error: Some(error),
    }
  }
}

/// One directory person matched by the Share dialog's autocomplete.
#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct FabricDirectoryPerson {
  #[serde(skip_serializing_if = "Option::is_none")]
  pub id: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub display_name: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub email: Option<String>,
}

/// Outcome of a directory (people) search. Never throws — a missing/expired
/// Azure CLI sets `needs_az` so the dialog can degrade autocomplete gracefully.
#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct FabricDirectoryResult {
  pub ok: bool,
  pub people: Vec<FabricDirectoryPerson>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub needs_az: Option<bool>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub needs_login: Option<bool>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
}

/* ----------------------------- processes ----------------------------- */

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ProcResult {
  pub ok: bool,
  pub exit_code: Option<i32>,
  /// User-facing reason a process failed (e.g. the CLI's `❌ Login failed: …`
  /// stderr line). `None` on success or when no detail could be extracted.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct OpenInEditorResult {
  pub opened: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub revealed_folder: Option<bool>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct InstallResult {
  pub ok: bool,
  pub exit_code: Option<i32>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub requires_relaunch: Option<bool>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub manual: Option<bool>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ProcLogEvent {
  pub channel: String,
  pub stream: String,
  pub data: String,
}

/// File-count progress streamed while a project's files are moved to the system
/// trash. The trash move is atomic (no per-file callback), so we report the
/// count from an up-front scan of the tree.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct DeleteProgressEvent {
  /// Project id being deleted (lets the modal match its own delete).
  pub id: String,
  /// `"scanning"` while counting files, `"trashing"` while the OS moves them.
  pub phase: String,
  /// Files counted so far (equals `total` once the scan completes).
  pub processed: u64,
  /// Total files, known once the scan completes.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub total: Option<u64>,
}

/* ----------------------------- templates ----------------------------- */

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CommunityTemplate {
  pub repo_url: String,
  pub path: String,
  pub name: String,
  pub description: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CommunityGallery {
  pub repo_url: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub display_name: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub description: Option<String>,
  pub templates: Vec<CommunityTemplate>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CommunityGalleryResult {
  pub ok: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub gallery: Option<CommunityGallery>,
}

/* ----------------------------- deploy ----------------------------- */

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct DeployInfo {
  #[serde(skip_serializing_if = "Option::is_none")]
  pub url: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub api_url: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub portal_url: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub status: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub outcome: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub at: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub commit: Option<String>,
}

#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct DeployResult {
  pub ok: bool,
  pub outcome: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub url: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub api_url: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub portal_url: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  /// Set with the `workspace-unsupported` outcome: the workspace Fabric
  /// wouldn't create the app in.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub unsupported: Option<UnsupportedWorkspace>,
}

/// A workspace Fabric wouldn't create an app in ("The feature is not
/// available"), with what Fabric reports about it.
#[derive(Serialize, Deserialize, Clone, Default, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UnsupportedWorkspace {
  pub id: String,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub name: Option<String>,
  /// Its capacity's region, e.g. "UK South".
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub region: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub capacity_id: Option<String>,
}

/// Result of starting a project's Vite dev server for the live local preview.
/// `outcome` is one of `running` (started or already running),
/// `unsupported` (no local Vite / Node), `port-busy` (every sign-in-ready port
/// is taken; see `conflict`), or `error`.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct DevServerResult {
  pub ok: bool,
  pub outcome: String,
  /// The `localhost` URL Vite is serving on, when it started successfully.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub url: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub conflict: Option<PortConflict>,
  /// For team apps, which deployment the local preview uses: `preview` (your
  /// preview), `production` (the published app) or `none`.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub backend: Option<String>,
}

/// A local preview's server changed on its own, on `dev:state`: `running` (back
/// after it stopped answering and was started again) or `stopped` (with why).
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DevStateEvent {
  pub project_id: String,
  pub state: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub url: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
}

/// A process listening on a local port the live preview needs.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PortOccupant {
  pub pid: u32,
  /// Executable name, e.g. `node.exe`.
  pub name: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub path: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub command_line: Option<String>,
}

/// Another project in this window that holds a port the live preview needs.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PortHolder {
  pub project_id: String,
  /// The project's name.
  pub name: String,
  /// `backend`: its local backend, which runs the app on this computer.
  /// `preview`: its live preview, which runs while Copilot works on it.
  pub kind: String,
}

/// Why the live preview can't start on a sign-in-ready port, and the ways out.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PortConflict {
  /// The preferred registered port that is taken.
  pub port: u16,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub occupant: Option<PortOccupant>,
  /// Another project in this window holds `port`.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub holder: Option<PortHolder>,
  /// Fabricator may offer to stop `occupant`.
  pub can_stop: bool,
  /// The next free port to register instead.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub suggested_port: Option<u16>,
  /// Registering `suggested_port` pushes rayfin.yml to the Fabric backend first.
  pub needs_push: bool,
}

/// Where the live preview can start: a ready `port`, or a `conflict` to resolve.
/// Both are absent when the project can't run a local preview at all.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DevPortPlan {
  #[serde(skip_serializing_if = "Option::is_none")]
  pub port: Option<u16>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub conflict: Option<PortConflict>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct DeployStatus {
  pub deployed: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub url: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub api_url: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub portal_url: Option<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FabricDeployment {
  pub workspace_name: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub name: Option<String>,
  pub active: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub workspace_id: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub item_id: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub api_url: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub hosting_url: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub deployed_at: Option<String>,
}

/// What a deploy would ship right now (`deploy_pending`).
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PendingChanges {
  /// Something differs from the deployed version (or there's no known one).
  pub changed: bool,
  /// How many files differ, when the deployed version is known.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub files: Option<u32>,
}

/* ----------------------------- projects ----------------------------- */

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct StudioProject {
  pub id: String,
  pub name: String,
  pub path: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub template: Option<String>,
  pub added_at: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub last_deploy: Option<DeployInfo>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub copilot_session_id: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub workspace: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub workspace_name: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub deployment_names: Option<std::collections::HashMap<String, String>>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub model: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub effort: Option<String>,
  /// With Auto: what Copilot's routing optimizes for (`"efficiency"`,
  /// `"balance"` or `"intelligence"`).
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub auto_tier: Option<String>,
  /// With a model that offers several: its context window (`"default"` or
  /// `"long_context"`).
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub context_tier: Option<String>,
  /// The plugins on in this project's Build chat (`"fabric-iq"`, `"work-iq"`,
  /// and `"mcp:<id>"` for an MCP server the user added).
  /// Each is off until the user turns it on in the chat.
  #[serde(default, skip_serializing_if = "Vec::is_empty")]
  pub plugins: Vec<String>,
  /// Preview pane view selection: `"fabric"` shows the app embedded in the Fabric
  /// portal shell (`last_deploy.portal_url`); absent / `"direct"` shows the app
  /// URL directly. Persisted so the Fabricator agent's screenshot/navigate tools
  /// honour the same view the user is looking at.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub preview_mode: Option<String>,
  /// Set once the automatic "semantic-model app ⇒ embedded Fabric preview" default
  /// has been applied (see [`crate::commands::deploy::run_deploy`]). It makes that
  /// default fire at most once per project, so a later manual switch to the direct
  /// view (persisted as `None`) is never re-overridden on subsequent deploys.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub fabric_preview_defaulted: Option<bool>,
  /// Whether the published app works only inside the Fabric portal shell (its
  /// `fabric.yaml` declares semantic models, or `rayfin.yml` hosts it embedded
  /// only), read from its folder when projects are listed, like `missing`. Only
  /// such an app offers the preview's Fabric view.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub needs_fabric_portal: Option<bool>,
  /// Set when the project lives in a GitHub-backed team workspace (experimental).
  /// Team projects never deploy from this machine: the workspace's pipeline does.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub team: Option<TeamBinding>,
  /// The GitHub CLI account used to create or clone the repository.
  /// Getting and pushing changes use that account's sign-in, whichever
  /// account the CLI has active (see `commands::github_repo`).
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub github_account: Option<String>,
  /// Absent for Git Credential Manager clones.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub azure_repo_account: Option<AzureRepoAccount>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub missing: Option<bool>,
  /// The Rayfin version the project has installed (its CLI's, or else an SDK
  /// package's), read from its folder when projects are listed, like `missing`,
  /// for Home. Never read back from the store.
  #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
  pub rayfin_version: Option<String>,
  /// When the project was last opened in Fabricator (ISO 8601): Home's "Opened
  /// 3 hours ago" and its Today / This week / Earlier groups.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub last_opened_at: Option<String>,
  /// Pinned to the top of Home's recent projects.
  #[serde(default, skip_serializing_if = "std::ops::Not::not")]
  pub pinned: bool,
  /// When the project's thumbnail was last saved (RFC 3339), read when projects
  /// are listed, like `missing`; absent while it has none. Never read back
  /// from the store.
  #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
  pub thumbnail_at: Option<String>,
  /// The app's secrets Fabricator made from a Microsoft Foundry resource's key:
  /// secret name → the resource's Azure id, so Secrets can set a published
  /// value from Foundry once the app is published.
  #[serde(default, skip_serializing_if = "std::collections::HashMap::is_empty")]
  pub foundry_keys: std::collections::HashMap<String, String>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ProjectsState {
  pub workspace_root: String,
  pub active_project_id: Option<String>,
  pub projects: Vec<StudioProject>,
  /// GitHub-backed team workspaces this machine has created or joined.
  #[serde(default)]
  pub team_workspaces: Vec<TeamWorkspace>,
  /// Folders other than the projects folder that new projects went in, most
  /// recent first.
  #[serde(default, skip_serializing_if = "Vec::is_empty")]
  pub recent_locations: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ExperimentFlags {
  /// Team workspaces: share projects through a GitHub repository, work on
  /// branches, and publish through a pipeline that deploys with a service
  /// principal. Team projects never deploy from this machine. Opt-in (off by
  /// default); turning it off hides team workspaces without deleting anything.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub team_workspaces: Option<bool>,
  /// Work IQ: Build chat offers the Work IQ plugin, which looks up the user's
  /// Microsoft 365 email, meetings, files, Teams messages and people,
  /// read-only, through Microsoft's Work IQ MCP server. Opt-in (off by
  /// default); each chat still has the plugin off until it's turned on there.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub work_iq: Option<bool>,
  /// Collect training data: each Build chat turn is recorded as it finishes,
  /// from its Copilot session's events, with the user's rating, so it can be
  /// exported as a dataset to fine-tune a smaller model (see
  /// `services::training`). Opt-in (off by default); turning it off stops
  /// recording and keeps what was recorded until the user deletes it.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub training_data: Option<bool>,
  /// Ask your apps: Fabricator keeps an index of the projects on this
  /// computer, and a read-only agent answers questions from the apps that fit,
  /// reading their data as the user (see `services::ask`). Opt-in (off by
  /// default); turning it off hides it and keeps the index.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub ask_apps: Option<bool>,
  /// GitHub and Azure DevOps steps in publish pipelines: pull request reviews and workflows. The
  /// name is from when all of pipelines was the experiment, so those who had it on keep them.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub publish_pipelines: Option<bool>,
  /// Kaizen: Copilot reads how a published app is used and where it fails, from its telemetry, and
  /// suggests what to do next, when asked or on a schedule (see `commands::kaizen`). Opt-in (off by
  /// default); turning it off stops its runs and keeps what it suggested.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub kaizen: Option<bool>,
  /// The flags of experiments a newer Fabricator added, which this one doesn't
  /// know: kept, so that saving the settings here doesn't turn them off there.
  /// Retired experiments' flags are dropped when the store is read
  /// (`services::store`).
  #[serde(flatten)]
  pub newer: serde_json::Map<String, serde_json::Value>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
  #[serde(default = "default_theme")]
  pub theme: String,
  /// UI zoom factor (1.0 = 100%). Scales the whole interface so text is legible
  /// on large/high-DPI monitors. Clamped to 0.8–2.0 when applied.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub ui_scale: Option<f64>,
  /// The interface's language (Settings → Appearance → Language): one of
  /// `i18n::LANGUAGES`, or unset for the computer's. The core's own text
  /// follows it too.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub language: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub experiments: Option<ExperimentFlags>,
  /// Capture full chat diagnostics (prompt/response text + tool I/O) for bug
  /// reports. Off by default — only lightweight metadata is captured. Opt-in via
  /// Settings → Diagnostics.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub full_diagnostics: Option<bool>,
  /// How chat turns publish personal apps, set by the published apps panel's
  /// "Publish after each chat turn" switch: "auto" publishes as each turn
  /// finishes; "manual" keeps the changes on this computer until the user
  /// publishes. The user's choice always wins; unset, it's "manual": personal
  /// apps run on this computer, and publishing is the user's choice (see
  /// `store::manual_deploy_enabled`). Team projects aren't affected.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub deploy_mode: Option<String>,
  /// Your own API keys: each provider's models and which of them the model
  /// pickers show. Never holds a key (those live in the OS credential store).
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub byok: Option<ByokSettings>,
  /// The MCP servers the user added. Never holds the values of their
  /// environment variables or headers (those live in the OS credential store).
  #[serde(default, skip_serializing_if = "Vec::is_empty")]
  pub mcp_servers: Vec<McpServerEntry>,
  /// What a new project's chat starts with (Settings → Chat defaults). Each
  /// project's chat keeps its own choice after that. Its time limit applies to
  /// every chat.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub chat_defaults: Option<ChatDefaults>,
  /// The user's own instructions for every app (Settings → Custom
  /// instructions), saved as `agent_skills::custom_instructions` keeps them.
  /// Every Build chat gets them beside Fabricator's guidance, from app data:
  /// they're never written into a project.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub custom_instructions: Option<String>,
}

/// The model and plugins a new project's chat starts with, saved as a chat
/// keeps them (see `commands::chat::chat_defaults`), and how long a message in
/// any chat can run.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChatDefaults {
  /// The model's id; none is Auto.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub model: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub effort: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub auto_tier: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub context_tier: Option<String>,
  /// The plugins on: `fabric-iq`, `work-iq`, or `mcp:<id>` for a server the
  /// user added. A new project gets only the ones chat offers it.
  #[serde(default, skip_serializing_if = "Vec::is_empty")]
  pub plugins: Vec<String>,
  /// How many hours Copilot can work on one message before Fabricator stops
  /// it (see `commands::chat::turn_hours`); none is the default. Unlike the
  /// rest, it applies to every chat, not only new projects'.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub turn_timeout_hours: Option<u32>,
}

/// How Fabricator reaches an MCP server: a command it runs on this computer,
/// which talks over its standard input and output, or a remote server's URL,
/// over streamable HTTP or the older Server-Sent Events.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum McpTransport {
  #[default]
  Stdio,
  Http,
  Sse,
}

/// An MCP server the user added, which a Build chat can turn on among its
/// plugins. Only the names of its environment variables or headers are here:
/// their values are kept in the OS credential store (see
/// `services::mcp::secrets`).
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct McpServerEntry {
  /// Stable id: the server's name in chat sessions, which starts its tools'
  /// names (`chart-generate_bar_chart`), and its plugin id after `mcp:`.
  pub id: String,
  /// What the user calls it.
  pub name: String,
  pub transport: McpTransport,
  /// The program a command server runs (`npx`), and its arguments.
  #[serde(default, skip_serializing_if = "String::is_empty")]
  pub command: String,
  #[serde(default, skip_serializing_if = "Vec::is_empty")]
  pub args: Vec<String>,
  /// A remote server's address.
  #[serde(default, skip_serializing_if = "String::is_empty")]
  pub url: String,
  /// The environment variables a command server gets, by name.
  #[serde(default, skip_serializing_if = "Vec::is_empty")]
  pub env: Vec<String>,
  /// The headers a remote server gets, by name.
  #[serde(default, skip_serializing_if = "Vec::is_empty")]
  pub headers: Vec<String>,
  /// Chat may call only the tools the server marks as read-only.
  #[serde(default)]
  pub read_only: bool,
  /// When it was added (RFC 3339).
  #[serde(default)]
  pub added_at: String,
  /// Environment variables that get the API key the user saved for one of
  /// their model providers (Accounts → Model providers), by variable name:
  /// the provider's id. Each is in `env` too; its value is read from the
  /// provider's key whenever the server starts.
  #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
  pub provider_keys: std::collections::BTreeMap<String, String>,
  /// A tool the user made with Copilot: Fabricator keeps its code in its app
  /// data and runs it with Node.js, rather than a command the user gave (see
  /// `services::tool_maker`).
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub made: Option<MadeTool>,
}

/// What Fabricator keeps about a tool the user made with Copilot, beside the
/// code in its folder.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MadeTool {
  /// What it does, in one line Copilot wrote: what lists show.
  pub summary: String,
  /// What the user asked for when it was made, then each change, oldest first.
  #[serde(default, skip_serializing_if = "Vec::is_empty")]
  pub requests: Vec<String>,
  /// When its code last changed (RFC 3339).
  #[serde(default)]
  pub updated_at: String,
  /// Its summary before the last change, kept while that change can be undone.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub previous_summary: Option<String>,
}

/// A server to add from the MCP servers dialog, or the new version of one
/// (with its `id`). Each environment variable or header comes with a new value,
/// or none to keep the one saved under that name; names left out are removed.
#[derive(Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct McpServerInput {
  #[serde(default)]
  pub id: Option<String>,
  pub name: String,
  pub transport: McpTransport,
  #[serde(default)]
  pub command: String,
  #[serde(default)]
  pub args: Vec<String>,
  #[serde(default)]
  pub url: String,
  #[serde(default)]
  pub env: Vec<McpValueInput>,
  #[serde(default)]
  pub headers: Vec<McpValueInput>,
  #[serde(default)]
  pub read_only: bool,
}

/// An environment variable or header of an MCP server being saved.
#[derive(Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct McpValueInput {
  pub name: String,
  /// Its new value; none keeps the saved one.
  #[serde(default)]
  pub value: Option<String>,
  /// An environment variable only: it gets the API key saved for this model
  /// provider (its id), rather than a value of its own.
  #[serde(default)]
  pub provider: Option<String>,
}

/// A tool to make with Copilot: its name, what it should do, and the
/// environment variables (keys) it gets. A key without a value yet is one the
/// tool reads, which the user adds once it's made.
#[derive(Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct ToolMakeInput {
  /// Its name; empty lets Copilot name it.
  #[serde(default)]
  pub name: String,
  /// What the tool should do, in the user's words.
  pub request: String,
  #[serde(default)]
  pub env: Vec<McpValueInput>,
  #[serde(default)]
  pub read_only: bool,
}

/// What Copilot is doing while it makes or changes a tool.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ToolMakerEvent {
  /// Copilot started working, on this model when it's known.
  Started {
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<String>,
  },
  /// What Copilot says as it works: the end of what it's writing now.
  Saying { text: String },
  /// It's reading a web page, such as an API's documentation.
  Reading { url: String },
  /// The tool's code as Copilot writes it, so far; then as it saved it.
  Writing { code: String },
  /// It saved the tool, and Fabricator is starting it.
  Checking,
  /// The tool started, and offers these tools.
  Works { tools: Vec<String> },
  /// The tool didn't start, and why: Copilot fixes it.
  Failed { error: String },
  /// Copilot gave up on its first try, and starts again from what went wrong.
  Retrying,
}

/// A tool Copilot made or changed.
#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct ToolMadeResult {
  /// Every MCP server, with the tool.
  pub servers: Vec<McpServerEntry>,
  pub id: String,
  /// The tools it offers.
  pub tools: Vec<McpToolInfo>,
  /// What Copilot says about it, in its own words.
  pub message: String,
  /// Environment variables its code reads that it doesn't get yet.
  #[serde(default, skip_serializing_if = "Vec::is_empty")]
  pub missing_keys: Vec<String>,
}

/// One tool of a tool the user made, as a try needs it.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MadeToolSpec {
  pub name: String,
  #[serde(default)]
  pub description: String,
  /// Its arguments: a JSON Schema of type "object".
  pub input_schema: serde_json::Value,
  /// It only reads.
  pub read_only: bool,
}

/// Something a tool returned when it was tried.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ToolTryContent {
  Text { text: String },
  /// An image, as a `data:` URL.
  Image { url: String },
}

/// A file a try saved or changed in its folder.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ToolTryFile {
  /// Its path in the folder, with `/`.
  pub path: String,
  pub size: u64,
  /// A small image's picture, as a `data:` URL.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub image: Option<String>,
}

/// What trying one of a tool's tools did.
#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct ToolTryResult {
  /// The tool reported an error.
  pub is_error: bool,
  pub content: Vec<ToolTryContent>,
  pub files: Vec<ToolTryFile>,
  /// Where it ran: the folder that stands in for an app's.
  pub folder: String,
  /// How long it took.
  pub ms: u64,
}

/// A tool's code, to read.
#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct ToolCode {
  pub code: String,
  /// The file it's in.
  pub path: String,
  /// Its code before the last change, while that change can be undone.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub previous: Option<String>,
}

/// An environment variable a shared tool needs: the API key of a model
/// provider, or a value of its own. A shared tool never holds a value.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SharedToolKey {
  pub name: String,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub provider: Option<String>,
}

/// A tool someone shared, read from its file before it's added.
#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct ToolImportPreview {
  /// The file, to add it from.
  pub path: String,
  /// The file's contents as reviewed (SHA-256), so what's added is what was read.
  pub digest: String,
  /// Its name, made unique among the user's servers.
  pub name: String,
  pub summary: String,
  pub requests: Vec<String>,
  pub keys: Vec<SharedToolKey>,
  pub read_only: bool,
  pub code: String,
}

/// A shared tool to add, as the user reviewed it.
#[derive(Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct ToolImportInput {
  pub path: String,
  /// The digest of the file the user reviewed (see `ToolImportPreview`).
  pub digest: String,
  pub name: String,
  #[serde(default)]
  pub env: Vec<McpValueInput>,
  #[serde(default)]
  pub read_only: bool,
}

/// What checking an MCP server found.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct McpCheckResult {
  /// `"connected"`, `"needs-sign-in"` or `"failed"`.
  pub status: String,
  /// Why it didn't connect, in words the user can act on.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  /// The tools it offers, once connected.
  #[serde(default, skip_serializing_if = "Vec::is_empty")]
  pub tools: Vec<McpToolInfo>,
}

/// One tool an MCP server offers.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct McpToolInfo {
  pub name: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub description: Option<String>,
}

/// The API an LLM gateway serves its models through.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ByokGatewayApi {
  /// An OpenAI-compatible Chat Completions API (LiteLLM, Portkey, most gateways).
  #[default]
  Openai,
  /// Anthropic's Messages API (`/v1/messages`), for gateways in front of Claude.
  Anthropic,
}

/// How Fabricator talks to an LLM gateway: the API it serves, the header its
/// key goes in, and the models to offer when it doesn't list them.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ByokGatewayOptions {
  #[serde(default)]
  pub api: ByokGatewayApi,
  /// The header the key goes in: `Authorization` (as `Bearer <key>`),
  /// `x-api-key`, `api-key`, or another the gateway names. None: the API's
  /// usual one (`Authorization` for OpenAI's, `x-api-key` for Anthropic's).
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub key_header: Option<String>,
  /// Model ids to offer, for a gateway that doesn't list its models.
  #[serde(default, skip_serializing_if = "Vec::is_empty")]
  pub models: Vec<String>,
}

/// Persisted state of Your own API keys, by provider id
/// (`"anthropic"`, `"openai"`, `"xai"`, `"google"`, `"openrouter"`, `"gateway"`,
/// `"ollama"`, `"custom"`). Keys are never stored here.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ByokSettings {
  #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
  pub providers: std::collections::BTreeMap<String, ByokProviderSettings>,
}

/// One provider: the models its API listed for the user's key the last time
/// it was checked, and the ones the user chose to show in the model pickers.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ByokProviderSettings {
  #[serde(default)]
  pub models: Vec<ByokModelInfo>,
  /// Provider model ids shown in the model pickers.
  #[serde(default)]
  pub enabled: Vec<String>,
  /// When the key was last checked against the provider (RFC 3339).
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub checked_at: Option<String>,
  /// Where a server people run is (Ollama, an OpenAI-compatible server): the
  /// base URL of its OpenAI-compatible API, e.g. `http://localhost:11434/v1`.
  /// For an LLM gateway, the base URL of the API it serves.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub base_url: Option<String>,
  /// How an LLM gateway is reached (the `"gateway"` provider only).
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub gateway: Option<ByokGatewayOptions>,
}

/// A model a provider offers to the user's key, with what a Copilot session
/// needs to know about it. Resolved when the key is checked: the provider's own
/// figures first, then Copilot's twin of the model, then family defaults.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ByokModelInfo {
  /// The provider's model id, sent on the wire (e.g. `"claude-sonnet-5-5"`).
  pub id: String,
  pub name: String,
  /// Total context window in tokens.
  pub context_window: u32,
  /// Most input tokens, when the provider says (else derived from the window).
  #[serde(skip_serializing_if = "Option::is_none")]
  pub max_prompt: Option<u32>,
  /// Most output tokens the model can produce.
  pub max_output: u32,
  pub vision: bool,
  /// Reasoning efforts it accepts, in Fabricator's vocabulary.
  pub efforts: Vec<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub default_effort: Option<String>,
  /// The same model in Copilot's catalog, whose agent configuration (tools,
  /// prompts, reasoning behavior) the session uses.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub copilot_id: Option<String>,
  /// Anthropic adaptive thinking: `"unsupported"`, `"optional"`, `"required"`
  /// or `"adaptive_only"`.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub adaptive_thinking: Option<String>,
  /// The provider is retiring it.
  pub deprecated: bool,
  /// Suggested when the key is added.
  pub recommended: bool,
  /// Seconds since the epoch the provider published it (for newest-first order).
  pub created: i64,
}

fn default_theme() -> String {
  "system".to_string()
}

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CreateProjectInput {
  pub name: String,
  pub template: String,
  #[serde(default)]
  pub template_name: Option<String>,
  /// The folder the project goes in, when it isn't the projects folder. It
  /// must exist (New project offers to create it).
  #[serde(default)]
  pub location: Option<String>,
  /// The line of Rayfin releases it starts on, such as `1.36`: one of
  /// `projects_rayfin_lines`. The first of those when absent.
  #[serde(default)]
  pub rayfin_line: Option<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ProjectActionResult {
  pub ok: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub project: Option<StudioProject>,
}

/* ------------------------- exporting and importing ------------------------- */

/// What exporting a project would put in its `.fabricator` file, for the export dialog.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExportPreview {
  /// The app's files: how many, and their size in bytes.
  pub files: u64,
  pub bytes: u64,
  /// Its version history, when the project has its own git repository.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub history: Option<ExportHistory>,
  /// Where it's published, when it is.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub deployment: Option<ExportDeployment>,
  /// Secrets the app declares. Their values never go in an export.
  pub secrets: Vec<String>,
  /// Files git would keep that stay out because they may hold secrets.
  pub kept_out: Vec<String>,
  /// What exporting it as an app (`.rayfin`) would say about it.
  pub app: ExportApp,
}

/// The app an app export (`.rayfin`) installs, for the export dialog.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExportApp {
  pub name: String,
  /// Its `rayfin.yml` version.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub version: Option<String>,
  /// The icon its page names, as a `data:` URL, for the dialog to draw at
  /// each size. `None` when it has none: the dialog draws one.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub icon: Option<String>,
}

/// The app's icon at one size, drawn by the export dialog.
#[derive(Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AppIconImage {
  /// Its width and height in pixels.
  pub size: u32,
  /// A PNG, as base64.
  pub png: String,
}

#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExportHistory {
  pub versions: u32,
  pub bytes: u64,
}

/// The published app an export can point the recipient's publishes at.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExportDeployment {
  /// The workspace, by the name Rayfin records it under.
  pub workspace: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub workspace_id: Option<String>,
  /// The published app's address.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub url: Option<String>,
  /// The app in the Fabric portal.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub portal_url: Option<String>,
}

/// What goes in an export besides the app's code.
#[derive(Deserialize, Clone, Copy, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExportOptions {
  pub history: bool,
  pub deployment: bool,
}

#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExportResult {
  pub ok: bool,
  /// Nothing was saved: the save dialog was closed, or the export was stopped.
  #[serde(skip_serializing_if = "std::ops::Not::not")]
  pub cancelled: bool,
  /// Where the file was saved.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub path: Option<String>,
  /// Its size in bytes.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub bytes: Option<u64>,
  /// Files in it.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub files: Option<u64>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
}

/// Progress while a project is exported (`id` is the project) or imported (`id` is `import`).
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ZipProgressEvent {
  pub id: String,
  /// `"packing"` or `"unpacking"`.
  pub phase: String,
  pub processed: u64,
  pub total: u64,
}

/// What importing a file would bring in, read without unpacking it.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ImportPreview {
  pub name: String,
  /// Who exported it, as the export records it.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub from: Option<String>,
  /// When it was exported (ISO 8601).
  #[serde(skip_serializing_if = "Option::is_none")]
  pub exported_at: Option<String>,
  /// The app's files: how many, and their size in bytes.
  pub files: u64,
  pub bytes: u64,
  /// It comes with its version history.
  pub history: bool,
  /// The workspace its publishes go to, when it says where it's published.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub workspace: Option<String>,
  /// Secrets the app declares, which need values on this computer.
  pub secrets: Vec<String>,
  /// The new folder it would be unpacked into.
  pub folder: String,
}

#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct ImportResult {
  pub ok: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub project: Option<StudioProject>,
}

/* ------------------------------ installed apps ------------------------------ */

/// An app installed from a `.rayfin` file (`apps.list`).
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct InstalledApp {
  /// Who the app is: a file with the same key updates it.
  pub key: String,
  pub name: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub version: Option<String>,
  /// Who exported it.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub from: Option<String>,
  /// When the file it came from was exported (ISO 8601).
  #[serde(skip_serializing_if = "Option::is_none")]
  pub exported_at: Option<String>,
  pub installed_at: String,
  pub updated_at: String,
  /// Its icon, as a `data:` URL.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub icon: Option<String>,
  /// Its window is open.
  pub open: bool,
}

/// An app file (`.rayfin`), read before it's installed.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AppFilePreview {
  pub path: String,
  pub key: String,
  pub name: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub version: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub from: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub exported_at: Option<String>,
  /// The app's files: how many, and their size in bytes.
  pub files: u64,
  pub bytes: u64,
  /// Secrets the app declares, which have no values on this computer.
  pub secrets: Vec<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub icon: Option<String>,
}

/// What an app's window is for, for the page Fabricator shows in it (`apps.window`).
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AppWindowInfo {
  /// The app's key; empty when the window only says why a file can't be opened.
  pub key: String,
  /// `install`: a file to install, after asking. `update`: a file of an
  /// installed app that isn't what's installed, to install after asking.
  /// `run`: the installed app. `error`: nothing to run (`error` says why).
  pub mode: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub file: Option<AppFilePreview>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub installed: Option<InstalledApp>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  /// Its local backend.
  pub status: LocalStatus,
}

/// Installing or starting an app, as it goes (`apps:progress`).
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AppProgressEvent {
  pub key: String,
  /// `unpacking` (with `processed` of `total` files) or `packages` (with npm's `line`s).
  pub phase: String,
  pub processed: u64,
  pub total: u64,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub line: Option<String>,
}

/// How installing, starting or removing an app went.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AppActionResult {
  pub ok: bool,
  /// Stable, to act on: `not-installed`, `busy`, `install-failed`, `no-port`, `remove-failed`.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub code: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
}

/* ----------------------- security check of a package ----------------------- */

/// One risk a security check found in a project or app file before it's
/// imported or installed (`commands::security`).
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SecurityFinding {
  /// Unique within a check: `check:<rule>` for Fabricator's own checks,
  /// `ai:<hash>` for what Copilot reported.
  pub id: String,
  /// `install`, `packages`, `network`, `hidden`, `system` or `agents`.
  pub area: String,
  /// `high` | `medium` | `low` | `note`.
  pub severity: String,
  /// `fabricator`: found by reading the files directly. `copilot`: reported,
  /// with its evidence checked against the file, by Copilot's review.
  pub source: String,
  pub title: String,
  pub detail: String,
  /// What to do about it.
  #[serde(skip_serializing_if = "String::is_empty")]
  pub advice: String,
  /// What Copilot made of one of Fabricator's findings, having read the code it points at.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub assessment: Option<String>,
  /// Path in the package, `/`-separated.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub file: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub line: Option<u32>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub end_line: Option<u32>,
  /// The lines around it (secret-looking values masked), from `excerpt_start`.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub excerpt: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub excerpt_start: Option<u32>,
  /// More places it occurs: `path` or `path:line`.
  #[serde(skip_serializing_if = "Vec::is_empty")]
  pub places: Vec<String>,
}

/// How one area of a security check came out.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SecurityAreaResult {
  pub area: String,
  /// `clear` | `flagged` | `skipped`.
  pub status: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub note: Option<String>,
}

/// What a security check of a project or app file found (`security_check`).
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SecurityReport {
  /// Copilot's review finished. Fabricator's own checks ran either way, and
  /// their findings are in `findings`.
  pub ok: bool,
  /// `clear` | `caution` | `danger`: set by the worst finding, and raised, never
  /// lowered, by Copilot's own verdict.
  pub verdict: String,
  pub summary: String,
  pub findings: Vec<SecurityFinding>,
  pub areas: Vec<SecurityAreaResult>,
  /// Files in the package, and those Copilot could read.
  pub files: u64,
  pub readable: u64,
  pub duration_ms: u64,
  /// Why Copilot's review didn't finish.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  /// The review stopped before it covered every area.
  #[serde(skip_serializing_if = "std::ops::Not::not")]
  pub partial: bool,
  /// The user stopped it.
  #[serde(skip_serializing_if = "std::ops::Not::not")]
  pub cancelled: bool,
}

/// A security check as it goes, on `security:event`.
#[derive(Serialize, Clone)]
#[serde(tag = "type")]
pub enum SecurityEvent {
  /// The file is unpacked for the review: where (steps name files in it), how
  /// many files it holds, and the areas the check covers.
  #[serde(rename = "started")]
  Started { root: String, files: u64, areas: Vec<String> },
  /// A tool call Copilot made (sent on start and again when it ends).
  #[serde(rename = "activity")]
  Activity { tool: ChatToolCall },
  /// A finding, new or updated (the same `id`).
  #[serde(rename = "finding")]
  Finding { finding: SecurityFinding },
  #[serde(rename = "areas")]
  Areas { results: Vec<SecurityAreaResult> },
  #[serde(rename = "summary")]
  Summary { text: String },
}

/// Routes a [`SecurityEvent`] to the check that produced it.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SecurityEventEnvelope {
  pub check_id: String,
  pub event: SecurityEvent,
}

/// Whether a new project's name is free where it will be saved.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectNameCheck {
  pub ok: bool,
  /// Why the name can't be used, in plain language (when `ok` is false).
  #[serde(skip_serializing_if = "Option::is_none")]
  pub message: Option<String>,
}

/// Whether a folder a new project could go in can take it.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectLocationCheck {
  pub ok: bool,
  /// The folder doesn't exist yet, so it can be created.
  #[serde(skip_serializing_if = "std::ops::Not::not")]
  pub missing: bool,
  /// Why it can't take the project, in plain language (when `ok` is false).
  #[serde(skip_serializing_if = "Option::is_none")]
  pub message: Option<String>,
}

/// Whether deploying the active project into a Fabric workspace would replace
/// someone else's app: `rayfin up -y` reuses a same-named app item there when
/// this project hasn't deployed to that workspace before.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DeployTargetCheck {
  /// The Fabric item name the project deploys as (`rayfin.yml` `id`).
  #[serde(skip_serializing_if = "Option::is_none")]
  pub item_name: Option<String>,
  /// The existing app's name, when one would be replaced.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub conflict: Option<String>,
  /// The check couldn't run (the deploy itself isn't blocked).
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  /// The workspace's Rayfin apps the project can publish into instead of a new
  /// app (`rayfin up --item-name`): none when it already publishes there, or its
  /// Rayfin CLI is older than 1.36.
  #[serde(skip_serializing_if = "Vec::is_empty")]
  pub apps: Vec<String>,
}

/// What deleting one of a project's published apps did.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DeployRemoveResult {
  pub ok: bool,
  /// Fabric needs you to sign in again before it deletes the app.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub needs_login: Option<bool>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
}

/* ----------------------------- github ----------------------------- */

/// Sign-in / availability state for the optional `gh` CLI.
#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct GithubStatus {
  /// True when the `gh` binary is resolvable on `PATH`.
  pub gh_installed: bool,
  /// True only after the GitHub API verifies the CLI's active identity.
  pub signed_in: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub user: Option<String>,
}

/// One github.com account the GitHub CLI is signed in to.
#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct GithubAccount {
  /// How Fabricator refers to it: `login` on github.com, `login@host` on a
  /// GitHub Enterprise (`<name>.ghe.com`) host.
  pub id: String,
  pub login: String,
  /// `github.com`, or the GitHub Enterprise host it's signed in to.
  pub host: String,
  /// The CLI's default account on this host.
  pub active: bool,
  /// Its stored sign-in still works.
  pub signed_in: bool,
}

#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct GithubAccountsResult {
  pub gh_installed: bool,
  /// Active account first.
  pub accounts: Vec<GithubAccount>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
}

/// A GitHub repository to create for a project.
#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct GithubRepoRequest {
  /// The GitHub CLI account that creates it, and that Fabricator then gets and
  /// pushes changes as.
  pub account: String,
  /// Who owns it: the account itself, or one of its organizations.
  pub owner: String,
  pub name: String,
  pub private: bool,
}

#[derive(Serialize, Clone, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct GithubRepoResult {
  pub ok: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  /// The repository's page, such as `https://github.com/contoso/sales`.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub url: Option<String>,
}

/// One repository in the clone picker. Providers normalize their own CLI responses.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CloneRepo {
  pub name_with_owner: String,
  pub name: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub description: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub visibility: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub updated_at: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub url: Option<String>,
  pub is_private: bool,
  pub is_fork: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub primary_language: Option<String>,
}

/// Result of listing the signed-in user's repositories.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CloneReposResult {
  pub ok: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  pub repos: Vec<CloneRepo>,
  pub has_more: bool,
}

/* ----------------------------- team workspaces ----------------------------- */
// GitHub-backed team workspaces (experimental). A team workspace is one private
// GitHub repository holding several Rayfin projects (one per top-level folder),
// deployed by a pipeline that signs in as a service principal through GitHub
// OIDC. Nothing here is secret: only IDs and URLs are stored.

fn team_manifest_schema() -> u32 {
  1
}

fn team_default_branch() -> String {
  "main".to_string()
}

/// Workspace-wide configuration committed to the team repo as
/// `fabricator.workspace.json`. Projects are discovered by folder, not listed
/// here, so two people adding projects never conflict.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamManifest {
  #[serde(default = "team_manifest_schema")]
  pub schema: u32,
  #[serde(default)]
  pub name: String,
  #[serde(default)]
  pub tenant_id: String,
  /// Signs in for pushes to `main` (published apps).
  #[serde(default)]
  pub deploy_identity: TeamDeployIdentity,
  /// Signs in for pull requests (previews only). Empty in workspaces that use a
  /// single identity (an administrator's app registration).
  #[serde(default)]
  pub preview_identity: TeamDeployIdentity,
  #[serde(default)]
  pub fabric: TeamFabricTargets,
  #[serde(default)]
  pub settings: TeamSettings,
  /// Version of the Fabricator-managed workflow template last written.
  #[serde(default)]
  pub template_version: u32,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamDeployIdentity {
  /// Application (client) ID of the Entra app registration the pipeline uses.
  #[serde(default)]
  pub client_id: String,
  #[serde(default)]
  pub display_name: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamFabricTargets {
  /// Where merged (published) apps are deployed.
  #[serde(default)]
  pub production: TeamFabricWorkspace,
  /// Where each teammate's personal previews are deployed.
  #[serde(default)]
  pub previews: TeamFabricWorkspace,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamFabricWorkspace {
  #[serde(default)]
  pub id: String,
  #[serde(default)]
  pub name: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamSettings {
  /// Publishing waits for a teammate's approval.
  #[serde(default)]
  pub require_review: bool,
}

/// What the owner asked for when creating a team workspace. Persisted with the
/// setup state so an interrupted setup can resume.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamCreateRequest {
  pub name: String,
  /// GitHub account (the signed-in user or an organization) that owns the repo.
  pub owner: String,
  #[serde(default)]
  pub owner_is_org: bool,
  /// Fabric capacity for the production and previews workspaces.
  pub capacity_id: String,
  #[serde(default)]
  pub capacity_name: Option<String>,
  /// Use an existing app registration (client ID) instead of creating one.
  #[serde(default)]
  pub existing_client_id: Option<String>,
  /// The GitHub account (login) to set the workspace up as; the GitHub CLI's
  /// active account when absent.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub account: Option<String>,
  /// Where the pipeline's jobs run; absent leaves it to the organization (or
  /// GitHub-hosted runners).
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub runner: Option<TeamRunner>,
  /// Set up in this repository (`owner/name`), which someone created for the
  /// workspace, instead of creating one: for organizations where members can't
  /// create repositories.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub existing_repo: Option<String>,
}

/// Where a team workspace's pipeline runs: a runner group and/or runner labels.
/// Neither means GitHub-hosted `ubuntu-latest` runners.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamRunner {
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub group: Option<String>,
  /// A runner needs every label.
  #[serde(default, skip_serializing_if = "Vec::is_empty")]
  pub labels: Vec<String>,
}

/// One `FABRICATOR_RUNS_ON` Actions variable.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamRunnerSource {
  /// The variable as GitHub stores it.
  pub value: String,
  /// What it means; absent when the pipeline can't use it.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub runner: Option<TeamRunner>,
}

/// Where a team workspace's pipeline runs (owners).
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamRunnerInfo {
  pub ok: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  /// The repository's choice, which wins over the organization's.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub repository: Option<TeamRunnerSource>,
  /// What the organization shares with the repository.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub organization: Option<TeamRunnerSource>,
}

/// A setup problem, explained in plain language.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamProblem {
  pub step: String,
  pub message: String,
  /// What the user can do about it.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub guidance: Option<String>,
  /// Ready-to-send instructions for an administrator, when only one can fix it.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub admin_note: Option<String>,
  /// "runner" when no runner ran the pipeline, so the user can choose others.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub kind: Option<String>,
  /// A page that fixes it, such as GitHub's single sign-on authorization.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub link: Option<TeamLink>,
}

/// A labeled link to a web page.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamLink {
  pub label: String,
  pub url: String,
}

/// Progress of the automatic setup, so it can resume after a failure.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamSetupState {
  pub request: TeamCreateRequest,
  #[serde(default)]
  pub completed: Vec<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub tenant_id: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub app_id: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub app_object_id: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub sp_object_id: Option<String>,
  /// The previews identity (absent when one identity serves both).
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub preview_app_id: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub preview_app_object_id: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub preview_sp_object_id: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub production_workspace_id: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub previews_workspace_id: Option<String>,
  /// "enforced" when GitHub protects `main`, "app" when only Fabricator does.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub protection: Option<String>,
  /// An existing repository's description before setup marked it as a team
  /// workspace (absent when it had none), put back if setup is abandoned.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub previous_description: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub problem: Option<TeamProblem>,
  #[serde(default)]
  pub done: bool,
}

/// A team workspace known to this machine (persisted in `studio.json`).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamWorkspace {
  /// Local id (uuid).
  pub id: String,
  pub name: String,
  /// GitHub repository, `owner/name` in its canonical case.
  pub repo: String,
  #[serde(default = "team_default_branch")]
  pub default_branch: String,
  /// Local folder holding the team clone (`.repo`) and one worktree per project.
  pub dir: String,
  /// "owner" (the Maintain or Admin role on the repository) or "member".
  #[serde(default)]
  pub role: String,
  pub added_at: String,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub manifest: Option<TeamManifest>,
  /// Present while (or after) this machine set the workspace up.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub setup: Option<TeamSetupState>,
  /// The GitHub account (login) Fabricator uses for this workspace, whichever
  /// account the GitHub CLI has active. Absent for workspaces from before
  /// accounts were remembered: those use the active account until one is saved.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub account: Option<String>,
  /// Fabric access granted from this machine: GitHub login (lowercase) → Entra
  /// object ID, so removing the member also removes their access.
  #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
  pub fabric_members: std::collections::BTreeMap<String, String>,
}

/// Someone with access to a team workspace's Fabric apps.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamFabricPerson {
  pub principal_id: String,
  pub name: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub email: Option<String>,
  /// `User` or `Group`.
  pub kind: String,
  /// The workspaces they can reach: "published apps" and/or "previews".
  pub access: Vec<String>,
  /// The GitHub member they were given access for, when known.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub member: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TeamFabricAccess {
  pub ok: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  pub people: Vec<TeamFabricPerson>,
}

/// One pipeline deployment of a team project, read from GitHub deployments.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamDeployRecord {
  /// `production/<folder>` or `preview/<folder>/<login>`.
  pub environment: String,
  /// GitHub deployment state: success, failure, error, in_progress, queued, …
  #[serde(default)]
  pub state: String,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub sha: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub url: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub api_url: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub portal_url: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub item_id: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub workspace_id: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub log_url: Option<String>,
  /// Short machine-readable reason on failure (e.g. `data-loss`).
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub reason: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub updated_at: Option<String>,
  /// The deployment's `RAYFIN_PUBLIC_*` settings (public: they're built into
  /// the app's web page), used to run a local preview against it.
  #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
  pub public_env: std::collections::BTreeMap<String, String>,
}

/// Where a Publish stopped, so it can resume or report.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamPublishState {
  /// checks | review | merged | deploying | done | failed
  pub stage: String,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub pr_number: Option<u64>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub merge_sha: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  /// The production deploy refused a destructive schema change.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub data_loss: Option<bool>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub run_url: Option<String>,
  /// The production run being followed, so a status refresh can settle it.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub run_id: Option<u64>,
  pub at: String,
}

/// Ties a [`StudioProject`] to its folder in a team workspace.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamBinding {
  /// Local [`TeamWorkspace::id`].
  pub workspace_id: String,
  /// Project folder in the repo (also the production Fabric item name).
  pub folder: String,
  /// Root of this project's git worktree.
  pub worktree: String,
  /// The current working branch (`fabricator/<login>/<folder>-<stamp>`).
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub branch: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub pr_number: Option<u64>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub pr_url: Option<String>,
  /// Your personal preview, which the pipeline deploys once your pull request
  /// is ready for review (draft pull requests don't deploy).
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub preview: Option<TeamDeployRecord>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub production: Option<TeamDeployRecord>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub publish: Option<TeamPublishState>,
}

/// One project folder found in a team repository.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamRepoProject {
  pub folder: String,
  pub name: String,
  /// The local project, once opened on this machine.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub project_id: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TeamWorkspaceDetail {
  pub ok: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub workspace: Option<TeamWorkspace>,
  pub projects: Vec<TeamRepoProject>,
}

/// Prerequisites for team workspaces on this machine.
#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct TeamEnvStatus {
  pub enabled: bool,
  pub gh_installed: bool,
  pub gh_signed_in: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub gh_user: Option<String>,
  /// OAuth scopes the GitHub CLI token lacks (`repo`, `read:org`, `workflow`).
  pub gh_missing_scopes: Vec<String>,
  /// The token may delete repositories (`delete_repo`). Only abandoning an
  /// unfinished setup needs it.
  pub gh_can_delete_repos: bool,
  /// Every account the GitHub CLI is signed in to, active first. The `gh_*`
  /// fields above describe the account asked about (or the active one).
  pub gh_accounts: Vec<TeamGhAccount>,
  pub az_signed_in: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub az_user: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub az_tenant: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
}

/// An account the GitHub CLI is signed in to.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamGhAccount {
  pub login: String,
  /// The CLI's active account.
  pub active: bool,
  /// Its stored sign-in works.
  pub signed_in: bool,
  /// Required OAuth scopes it lacks.
  pub missing_scopes: Vec<String>,
  pub can_delete_repos: bool,
}

/// A GitHub account that can own a team repository.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamOwner {
  pub login: String,
  pub is_org: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub avatar_url: Option<String>,
  /// Whether the signed-in account can create private repositories in this
  /// organization; absent when GitHub doesn't say (and for the account itself).
  #[serde(skip_serializing_if = "Option::is_none")]
  pub can_create: Option<bool>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TeamOwnersResult {
  pub ok: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  pub owners: Vec<TeamOwner>,
}

/// A repository a team workspace could be set up in.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamRepoChoice {
  /// `owner/name`.
  pub full_name: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub description: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TeamReposResult {
  pub ok: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  pub repos: Vec<TeamRepoChoice>,
}

/// A pending invitation to a GitHub repository (possibly a team workspace).
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamInvitation {
  pub id: u64,
  pub repo: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub inviter: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub created_at: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub description: Option<String>,
  /// The GitHub account the invitation is for.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub account: Option<String>,
}

/// A repository tagged as a team workspace that this machine hasn't joined.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamDiscovered {
  pub repo: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub description: Option<String>,
  /// The GitHub account that can see it.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub account: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TeamJoinOptions {
  pub ok: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  pub invitations: Vec<TeamInvitation>,
  pub discovered: Vec<TeamDiscovered>,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamMember {
  pub login: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub avatar_url: Option<String>,
  /// "owner" (the Maintain or Admin role) or "member".
  pub role: String,
  /// Invited but not yet accepted.
  pub pending: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub invitation_id: Option<u64>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TeamMembersResult {
  pub ok: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  pub members: Vec<TeamMember>,
  /// The signed-in user can invite and remove people: GitHub only lets the
  /// repository's admins do that (owners with the Maintain role can't).
  pub can_manage: bool,
}

/// Result of a team action; `problem` explains failures in plain language.
#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct TeamActionResult {
  pub ok: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub problem: Option<TeamProblem>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub workspace: Option<TeamWorkspace>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub project: Option<StudioProject>,
  /// Set when the action stopped on merge conflicts with teammates' changes.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub conflicts: Option<Vec<String>>,
  /// The app's npm packages changed (teammates' changes came in, or yours went
  /// away), so the app on this computer needs them installed again.
  #[serde(skip_serializing_if = "std::ops::Not::not")]
  pub packages_changed: bool,
}

/// Something an unfinished setup created, which abandoning it deletes.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamAbandonItem {
  /// identity | fabric | github | local
  pub kind: String,
  /// Client ID, Fabric workspace ID, `owner/name` or folder: matches the
  /// workspace's setup record, which keeps whatever is left after a problem.
  pub id: String,
  pub name: String,
  /// Where to see it (GitHub or the Fabric portal).
  #[serde(skip_serializing_if = "Option::is_none")]
  pub url: Option<String>,
}

/// What abandoning an unfinished setup would delete, looked up live.
#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct TeamAbandonPlan {
  pub ok: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub problem: Option<TeamProblem>,
  /// In the order they're deleted.
  pub items: Vec<TeamAbandonItem>,
  /// What stays and why, e.g. an administrator's app registration.
  pub kept: Vec<String>,
  /// GitHub must allow deleting repositories (`delete_repo`) first.
  pub needs_delete_permission: bool,
}

/// One step of a GitHub Actions job.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamRunStep {
  pub name: String,
  pub status: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub conclusion: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub started_at: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub completed_at: Option<String>,
}

/// The pipeline run deploying a team project.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamRunStatus {
  pub id: u64,
  /// "preview" or "production".
  pub kind: String,
  pub status: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub conclusion: Option<String>,
  pub url: String,
  pub sha: String,
  pub steps: Vec<TeamRunStep>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub started_at: Option<String>,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamPullRequest {
  pub number: u64,
  pub url: String,
  pub draft: bool,
  pub state: String,
  pub title: String,
  pub author: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub head_sha: Option<String>,
  pub approvals: u32,
}

/// Everything the app bar needs to show a team project's working state.
#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct TeamSessionStatus {
  pub ok: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub branch: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub pr: Option<TeamPullRequest>,
  /// Commits on the working branch that aren't published yet.
  pub unpublished: u32,
  /// Uncommitted edits in the project folder.
  pub dirty: bool,
  /// Teammates' published commits to this project not yet in the branch.
  pub behind: u32,
  /// A merge with teammates' changes is waiting to be resolved.
  pub conflicted: bool,
  pub require_review: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub run: Option<TeamRunStatus>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub preview: Option<TeamDeployRecord>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub production: Option<TeamDeployRecord>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub publish: Option<TeamPublishState>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub viewer: Option<String>,
}

/// A pull request waiting for the signed-in user's review.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamReviewRequest {
  pub workspace_id: String,
  pub repo: String,
  pub pr: TeamPullRequest,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamHealthItem {
  pub id: String,
  pub label: String,
  /// ok | warn | error | unknown
  pub state: String,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub detail: Option<String>,
  #[serde(default)]
  pub repairable: bool,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TeamHealth {
  pub ok: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  pub items: Vec<TeamHealthItem>,
}

/// A file a working copy changes, compared with the published version.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamMapFile {
  /// Repository-relative path.
  pub path: String,
  /// added | modified | deleted | renamed
  pub change: String,
  pub additions: u32,
  pub deletions: u32,
}

/// Someone's working copy of a team app: their branch and pull request, what
/// it changes, and their personal preview.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamMapCopy {
  pub branch: String,
  /// GitHub login.
  pub author: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub avatar_url: Option<String>,
  /// The signed-in user's own copy.
  pub mine: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub pr: Option<TeamPullRequest>,
  pub additions: u32,
  pub deletions: u32,
  pub changed_files: u32,
  pub commits: u32,
  /// Edits on this computer that aren't saved to GitHub yet.
  pub local_edits: bool,
  /// Teammates' published changes not in this copy yet (known on this computer only).
  #[serde(skip_serializing_if = "Option::is_none")]
  pub behind: Option<u32>,
  /// APPROVED | CHANGES_REQUESTED | REVIEW_REQUIRED
  #[serde(skip_serializing_if = "Option::is_none")]
  pub review: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub updated_at: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub preview: Option<TeamDeployRecord>,
  /// The changed files (without their content).
  pub files: Vec<TeamMapFile>,
}

/// One app in the workspace map.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamMapApp {
  pub folder: String,
  pub name: String,
  /// The app is on `main` (otherwise it exists only on someone's branch so far).
  pub published: bool,
  /// Set when the app is open on this computer.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub project_id: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub production: Option<TeamDeployRecord>,
  pub copies: Vec<TeamMapCopy>,
}

/// One job of a pipeline run (one app's preview or deploy, or the plan).
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamMapJob {
  pub name: String,
  /// The app the job deploys, for `Preview <folder>` / `Deploy <folder>` jobs.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub folder: Option<String>,
  pub status: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub conclusion: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub started_at: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub completed_at: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub url: Option<String>,
  pub steps: Vec<TeamRunStep>,
}

/// A run of the workspace's pipeline.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamMapRun {
  pub id: u64,
  /// preview | production | verify | manual
  pub kind: String,
  /// queued | in_progress | completed | waiting …
  pub status: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub conclusion: Option<String>,
  pub url: String,
  pub sha: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub branch: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub title: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub actor: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub actor_avatar: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub pr_number: Option<u64>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub started_at: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub updated_at: Option<String>,
  /// Jobs, for runs that haven't finished.
  pub jobs: Vec<TeamMapJob>,
}

#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamMapMember {
  pub login: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub avatar_url: Option<String>,
  /// owner | member
  pub role: String,
}

/// Everything in a team workspace, for the workspace map.
#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct TeamMap {
  pub ok: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub workspace: Option<TeamWorkspace>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub viewer: Option<String>,
  pub apps: Vec<TeamMapApp>,
  pub runs: Vec<TeamMapRun>,
  pub members: Vec<TeamMapMember>,
  pub fetched_at: String,
}

/// The pipeline's recent runs (what's deploying right now).
#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct TeamActivity {
  pub ok: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  pub runs: Vec<TeamMapRun>,
  pub fetched_at: String,
}

/// One file of a working copy's changes, with its (possibly shortened) patch.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamDiffFile {
  pub path: String,
  pub change: String,
  pub additions: u32,
  pub deletions: u32,
  /// Unified-diff hunks; absent for binary or very large files.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub patch: Option<String>,
  /// The patch was shortened (or left out to keep the view fast).
  pub truncated: bool,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct TeamDiff {
  pub ok: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  pub files: Vec<TeamDiffFile>,
  /// Some files were left out.
  pub truncated: bool,
}

/// Which copy of an app to read for the overview's data view.
#[derive(Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct TeamResourceRequest {
  pub folder: String,
  /// A working copy's branch on GitHub; none for the published app.
  #[serde(default)]
  pub branch: Option<String>,
  /// Your copy on this computer, unsaved edits included.
  #[serde(default)]
  pub local: bool,
}

/// One copy of an app's config: `rayfin.yml`, its data model and its
/// functions' source, by project-relative path.
#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct TeamResourceSource {
  pub folder: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub branch: Option<String>,
  pub local: bool,
  pub ok: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  pub files: std::collections::BTreeMap<String, String>,
  /// Some files were left out for size.
  pub truncated: bool,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct TeamResources {
  pub ok: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  pub sources: Vec<TeamResourceSource>,
}

/// Streamed progress for long team operations (setup, publish), on `team:progress`.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamProgressEvent {
  /// The workspace id (setup) or project id (publish) the step belongs to.
  pub scope: String,
  pub step: String,
  /// running | done | error | skipped
  pub state: String,
  pub label: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub detail: Option<String>,
}

/* ----------------------------- team diagnosis ----------------------------- */

/// "Diagnose with Copilot": which team operation failed and what the user saw.
#[derive(Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct TeamDiagnoseRequest {
  /// Renderer-owned key: routes `team:diagnosis` events; `team_cancel` stops the run.
  pub diagnosis_id: String,
  /// setup | health | join | pipeline
  pub kind: String,
  pub workspace_id: Option<String>,
  pub project_id: Option<String>,
  /// The repository a join targeted (`owner/name`).
  pub repo: Option<String>,
  /// The GitHub account a join used (a workspace's own account otherwise).
  pub account: Option<String>,
  /// The failed pipeline run.
  pub run_id: Option<u64>,
  /// A run or log URL, when the run id isn't known.
  pub run_url: Option<String>,
  /// The setup step that failed, when there's no `problem` (a picker error).
  pub step: Option<String>,
  pub problem: Option<TeamProblem>,
  /// The plain error message the user saw.
  pub error: Option<String>,
  /// What the owner asked for, when setup stopped before the workspace existed.
  pub request: Option<TeamCreateRequest>,
  /// The health checklist the user saw.
  pub health: Vec<TeamHealthItem>,
}

/// One read-only check a diagnosis ran.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamDiagnosisCheck {
  /// Unique within a run: the check's name plus its target.
  pub id: String,
  pub label: String,
  /// running | done | failed (the read itself didn't work)
  pub state: String,
  /// What the check found, exactly as sent to Copilot.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub detail: Option<String>,
}

/// Copilot's structured conclusion, reported through a tool.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamDiagnosisConclusion {
  pub summary: String,
  /// github | entra | fabric | pipeline | app | local | unknown
  pub area: String,
  /// The app's code needs a change Copilot can make in the Build chat.
  pub fix_in_chat: bool,
}

/// Streamed diagnosis events (main -> renderer), tagged by `type`.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(tag = "type")]
pub enum TeamDiagnosisEvent {
  /// What the diagnosis knows about the failure (sent to Copilot).
  #[serde(rename = "context")]
  Context { text: String },
  /// A check started or finished.
  #[serde(rename = "check")]
  Check { check: TeamDiagnosisCheck },
  /// A chunk of the answer. `reset` discards what was streamed so far: it was
  /// narration before a check, not the answer.
  #[serde(rename = "delta")]
  Delta {
    text: String,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    reset: bool,
  },
  #[serde(rename = "conclusion")]
  Conclusion { conclusion: TeamDiagnosisConclusion },
  /// Terminal marker (`ok` false carries `error`).
  #[serde(rename = "done")]
  Done {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
  },
}

/// One diagnosis event, routed by `diagnosis_id`, on `team:diagnosis`.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TeamDiagnosisEnvelope {
  pub diagnosis_id: String,
  pub event: TeamDiagnosisEvent,
}

/// A finished (or failed) diagnosis.
#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct TeamDiagnosisResult {
  pub ok: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  /// The Markdown answer.
  pub text: String,
  /// What was sent to Copilot about the failure.
  pub context: String,
  pub checks: Vec<TeamDiagnosisCheck>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub conclusion: Option<TeamDiagnosisConclusion>,
}

/* ----------------------------- git ----------------------------- */

#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct GitStatus {
  pub is_repo: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub branch: Option<String>,
  pub changed_count: u32,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub no_commits: Option<bool>,
  /// A merge is waiting to be finished (git has a `MERGE_HEAD`).
  #[serde(skip_serializing_if = "std::ops::Not::not")]
  pub merging: bool,
  /// Files that still have conflicts, relative to the project folder: ones the
  /// merge left unmerged, and, during a merge, ones with conflict markers left.
  #[serde(skip_serializing_if = "Vec::is_empty")]
  pub conflicts: Vec<String>,
}

/// A branch the app can switch to.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitBranch {
  /// A local branch's name, or a remote branch's, such as `origin/feature`.
  pub name: String,
  /// The remote branch a local branch follows, such as `origin/main`.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub upstream: Option<String>,
  /// Only on the remote: switching to it makes a local branch that follows it.
  #[serde(skip_serializing_if = "std::ops::Not::not")]
  pub remote: bool,
}

#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct GitBranches {
  #[serde(skip_serializing_if = "Option::is_none")]
  pub current: Option<String>,
  /// The local branches, then the remote ones without a local branch, each
  /// most recently changed first.
  pub branches: Vec<GitBranch>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitResult {
  pub ok: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  pub status: GitStatus,
}

/// A commit message Copilot wrote for a project's uncommitted changes.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct GitMessageResult {
  pub ok: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub message: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitSummary {
  pub hash: String,
  pub short_hash: String,
  pub subject: String,
  pub author: String,
  pub relative_date: String,
  pub iso_date: String,
  pub files_changed: u32,
  pub insertions: u32,
  pub deletions: u32,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct GitHistory {
  pub is_repo: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub no_commits: Option<bool>,
  pub commits: Vec<GitCommitSummary>,
  pub working_changes: u32,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub head: Option<String>,
  /// True when the code at HEAD differs from the deployed commit in anything that
  /// ships with the app. Absent without a deployment to compare, and for team apps.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub live_differs: Option<bool>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct RevertResult {
  pub ok: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub head: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub no_changes: Option<bool>,
  /// It changed the app's packages (a `package.json` or npm lockfile), so they need installing again.
  #[serde(skip_serializing_if = "std::ops::Not::not")]
  pub packages_changed: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
}

/// An app at one moment, as commits in its git history.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AppSnapshot {
  /// The version it was at.
  pub version: String,
  /// Its files: `version` or, with changes that weren't saved, a commit that has
  /// them and isn't in the history.
  pub files: String,
}

/// A chat turn's changes, saved as a version of the app (`projects_git_save_turn`).
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SavedTurn {
  /// The new version's commit; absent when nothing was saved.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub commit: Option<String>,
  /// The new version has what the turn changed and nothing else, so the turn can be undone.
  #[serde(skip_serializing_if = "std::ops::Not::not")]
  pub undoable: bool,
  /// Why the changes couldn't be saved: they stay as uncommitted changes.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
}

/// The chat turn to undo or bring back (`projects_git_undo_turn`), as its message has it.
#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TurnFiles {
  /// The commit with the app's files as the turn started.
  pub before: String,
  /// The commit with the app's files as the turn left them.
  pub after: String,
  /// The version that undid it, while it's undone.
  pub undone: Option<String>,
}

/// A chat turn undone, or brought back (`projects_git_undo_turn`).
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UndoneTurn {
  pub ok: bool,
  /// The app changed since the turn, so undoing it would undo that too: nothing was done.
  #[serde(skip_serializing_if = "std::ops::Not::not")]
  pub changed_since: bool,
  /// The version that has what the turn changed.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub after: Option<String>,
  /// The version that undid it, while it's undone.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub undone: Option<String>,
  /// The app's packages changed, so they need installing again.
  #[serde(skip_serializing_if = "std::ops::Not::not")]
  pub packages_changed: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct GitChange {
  pub path: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub old_path: Option<String>,
  pub status: String,
  pub insertions: u32,
  pub deletions: u32,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub binary: Option<bool>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct GitFileDiff {
  pub path: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub old_path: Option<String>,
  pub status: String,
  pub before: String,
  pub after: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub binary: Option<bool>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub too_large: Option<bool>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
}

/// Sync state of the project's current branch against its remote-tracking branch.
/// `ahead` = local commits not yet pushed; `behind` = remote commits not yet pulled.
#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct GitRemoteStatus {
  pub is_repo: bool,
  /// True when the repository has at least one configured remote.
  pub has_remote: bool,
  /// True when the current branch has an upstream/tracking branch set.
  pub has_upstream: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub branch: Option<String>,
  /// Local commits not on the upstream (pushable).
  pub ahead: u32,
  /// Upstream commits not in the local branch (pullable).
  pub behind: u32,
  /// Present when a `git fetch` was attempted but failed (e.g. offline/auth).
  #[serde(skip_serializing_if = "Option::is_none")]
  pub fetch_error: Option<String>,
}

/// Result of a pull or push. Carries refreshed working-tree + remote status so the
/// renderer can update without a second round-trip.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct GitSyncResult {
  pub ok: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  /// `Some(true)` when a pull couldn't be combined automatically (rebase conflict,
  /// aborted and restored), or a merge stopped at conflicts. Distinct from a
  /// generic error so the UI can phrase it and offer Copilot.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub conflict: Option<bool>,
  /// The pull, switch or merge changed the app's packages (a `package.json` or
  /// npm lockfile in its folder), so they need installing again.
  #[serde(skip_serializing_if = "std::ops::Not::not")]
  pub packages_changed: bool,
  pub status: GitStatus,
  pub remote: GitRemoteStatus,
}

/* ----------------------------- files ----------------------------- */

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FileNode {
  pub name: String,
  pub path: String,
  pub r#type: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub children: Option<Vec<FileNode>>,
  /// `Some(true)` when git ignores this path (set only for ignored nodes).
  #[serde(skip_serializing_if = "Option::is_none")]
  pub ignored: Option<bool>,
}

/// One folder's entries, for an `@` reference in chat to something outside the project.
#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DirListing {
  /// The folder, as an absolute path.
  pub dir: String,
  /// Folders first, then files, each by name.
  pub entries: Vec<DirEntryInfo>,
  /// The folder has more entries than were listed.
  #[serde(skip_serializing_if = "std::ops::Not::not")]
  pub truncated: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DirEntryInfo {
  pub name: String,
  /// A folder (or a link to one) rather than a file.
  pub dir: bool,
}

/// A file or folder dropped on the chat composer, or picked on this computer, to reference.
#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChatPathInfo {
  /// As dropped or picked: an absolute path.
  pub path: String,
  pub dir: bool,
}

#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct FileContent {
  pub path: String,
  pub size: u64,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub content: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub binary: Option<bool>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub too_large: Option<bool>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  /// The file doesn't exist (any longer), such as one deleted since it was opened.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub missing: Option<bool>,
  /// An image, as a `data:` URL, for the viewer to show.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub image: Option<String>,
}

/* ----------------------------- chat ----------------------------- */

#[derive(Serialize, Deserialize, Clone, Default, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ChatToolState {
  #[default]
  Running,
  Success,
  Error,
}

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct ChatToolCall {
  pub id: String,
  pub name: String,
  pub title: String,
  pub state: ChatToolState,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub output: Option<String>,
  /// Full command line for shell tools (`title` carries the description).
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub command: Option<String>,
  /// Files the call reads or writes, as reported by the tool (usually absolute).
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub paths: Option<Vec<String>>,
  /// Unified diff for file-mutating tools (edit/create/apply_patch).
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub diff: Option<String>,
  /// True when `diff` was capped for size.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub diff_truncated: Option<bool>,
  /// Lines added/removed, counted from the full diff before any capping.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub added: Option<u32>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub removed: Option<u32>,
  /// Exit code reported by a shell tool.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub exit_code: Option<i64>,
  /// Epoch ms the renderer saw the call start/finish (for step durations).
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub started_at: Option<f64>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub ended_at: Option<f64>,
  /// The name the user gave the MCP server whose tool this is, for a server
  /// they added; `title` then names the tool.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub server: Option<String>,
  /// For a step a subagent took: the id of the main agent's step that started
  /// that agent (or the agent above it), which the step is shown under.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub parent: Option<String>,
  /// For a step that started a subagent: the agent, and how its run went. A
  /// background agent keeps working after the step that started it finished.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub agent: Option<ChatAgentRun>,
}

/// A subagent that a chat step started: its name, and how its run went.
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ChatAgentRun {
  pub name: String,
  pub state: ChatToolState,
  /// It runs in the background, so the step that started it only reports that
  /// it started; its result goes to the main agent.
  #[serde(default, skip_serializing_if = "std::ops::Not::not")]
  pub background: bool,
}

/// One chronological slice of an assistant turn (prose, a tool call, or a
/// question), used to persist the interleaved order of the model's text and the
/// tools it ran. A `Tool` segment references a `ChatToolCall` in `tools` by id;
/// a `Question` segment references a `ChatPlanQuestion` in `questions` by id so
/// the card re-renders docked where it was asked.
///
/// Every kind the renderer can produce must be listed here: this enum is
/// strictly tagged, so an unrecognised kind would otherwise fail the whole
/// transcript. `Unknown` absorbs kinds written by a newer build.
#[derive(Serialize, Deserialize, Clone)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ChatSegment {
  Text { text: String },
  Tool { id: String },
  Question { id: String },
  /// A supporting items review card, in `supportingReviews` by id, docked where
  /// it was raised.
  Supporting { id: String },
  /// A message the user injected mid-turn (conversation steering), shown inline
  /// in the assistant feed as a small "you interjected" bubble.
  Interjection {
    text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    thumbs: Option<Vec<String>>,
  },
  /// The model's readable reasoning ("thinking") for one step of the turn.
  Reasoning {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    id: Option<String>,
    text: String,
    #[serde(default, rename = "startedAt", skip_serializing_if = "Option::is_none")]
    started_at: Option<f64>,
    #[serde(default, rename = "elapsedMs", skip_serializing_if = "Option::is_none")]
    elapsed_ms: Option<f64>,
  },
  #[serde(other)]
  Unknown,
}

/// One structured todo item from the session's SQL `todos` table (via
/// `session.plan.readSqlTodosWithDependencies`), normalized for the renderer.
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ChatPlanTodo {
  pub id: String,
  pub title: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub description: Option<String>,
  /// One of `"pending" | "in_progress" | "done" | "blocked"`.
  pub status: String,
}

/// One dependency edge from the session's SQL `todo_deps` table: `todo_id`
/// depends on (must follow) `depends_on`.
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ChatPlanDependency {
  pub todo_id: String,
  pub depends_on: String,
}

/// One structured question asked via the `ask_user` tool, persisted alongside
/// its resolution so a reloaded transcript can render the exchange.
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ChatPlanQuestion {
  pub id: String,
  pub question: String,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub choices: Option<Vec<String>>,
  pub allow_freeform: bool,
  /// One of `"pending" | "answered" | "interrupted"`.
  pub state: String,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub answer: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub was_freeform: Option<bool>,
}

/// A persisted snapshot of a Plan-mode plan card, attached to the assistant
/// message it belongs to so a reloaded transcript can re-render it (including
/// any edits/questions/todos that accumulated while it was live).
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ChatPlanArtifact {
  pub id: String,
  /// Renderer-owned Plan lifecycle phase, e.g. `"researching"` | `"clarifying"`
  /// | `"drafting"` | `"review"` | `"revising"` | `"executing"` | `"completed"`
  /// | `"failed"` | `"interrupted"` (exact set/naming owned by the frontend;
  /// this DTO passes the string through opaquely for persistence/round-trip).
  pub phase: String,
  pub summary: String,
  pub content: String,
  #[serde(default)]
  pub actions: Vec<String>,
  pub recommended_action: String,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub selected_action: Option<String>,
  #[serde(default, skip_serializing_if = "Vec::is_empty")]
  pub todos: Vec<ChatPlanTodo>,
  #[serde(default, skip_serializing_if = "Vec::is_empty")]
  pub dependencies: Vec<ChatPlanDependency>,
  #[serde(default, skip_serializing_if = "Vec::is_empty")]
  pub questions: Vec<ChatPlanQuestion>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub edited: Option<bool>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub revision_count: Option<u32>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub live_request_id: Option<String>,
}

/// Streamed chat events (main -> renderer), tagged by `type`.
#[derive(Serialize, Clone)]
#[serde(tag = "type")]
pub enum ChatEvent {
  #[serde(rename = "delta")]
  Delta { text: String },
  #[serde(rename = "tool-start")]
  ToolStart { tool: ChatToolCall },
  #[serde(rename = "tool-end")]
  ToolEnd {
    id: String,
    state: ChatToolState,
    #[serde(skip_serializing_if = "Option::is_none")]
    output: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    diff: Option<String>,
    #[serde(rename = "diffTruncated", skip_serializing_if = "Option::is_none")]
    diff_truncated: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    added: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    removed: Option<u32>,
    #[serde(rename = "exitCode", skip_serializing_if = "Option::is_none")]
    exit_code: Option<i64>,
  },
  /// Incremental output from a still-running tool (appended by the renderer).
  #[serde(rename = "tool-output")]
  ToolOutput { id: String, text: String },
  /// A subagent started by the main agent's step `id` began, got its name, or
  /// finished. Steps it takes come as tool events with that step as `parent`.
  #[serde(rename = "agent")]
  Agent { id: String, name: String, state: ChatToolState, background: bool },
  /// Streamed readable reasoning; `id` groups the deltas of one reasoning block.
  #[serde(rename = "reasoning")]
  Reasoning { id: String, text: String },
  #[serde(rename = "notice")]
  Notice { text: String },
  /// Chat turned a plugin on in the project (Fabric IQ, when the user takes
  /// Copilot up on it), so the renderer reads the project's plugins again.
  #[serde(rename = "plugins-changed")]
  PluginsChanged,
  /// What Copilot Fusion has chosen for the turn so far; each replaces the last.
  #[serde(rename = "fusion")]
  Fusion { fusion: ChatFusion },
  #[serde(rename = "error")]
  Error { text: String },
  #[serde(rename = "result")]
  Result {
    ok: bool,
    #[serde(rename = "filesModified")]
    files_modified: Vec<String>,
    #[serde(rename = "ranDeploy")]
    ran_deploy: bool,
  },
  /// Plan mode produced a plan and is awaiting the user's decision. The renderer
  /// shows an approval card; the choice is sent back via `chat_resolve_plan`.
  #[serde(rename = "plan-proposed")]
  PlanProposed {
    #[serde(rename = "requestId")]
    request_id: String,
    summary: String,
    #[serde(rename = "planContent")]
    plan_content: String,
    actions: Vec<String>,
    #[serde(rename = "recommendedAction")]
    recommended_action: String,
  },
  /// A previously-proposed plan was resolved (so the card can dismiss itself).
  #[serde(rename = "plan-resolved")]
  PlanResolved {
    #[serde(rename = "requestId")]
    request_id: String,
  },
  /// The session plan file changed (`session.plan_changed`); `content` is empty
  /// when `operation` is `"delete"`.
  #[serde(rename = "plan-content")]
  PlanContent { content: String, operation: String },
  /// A full snapshot of the session's SQL todos + dependencies
  /// (`session.todos_changed`, re-read via `readSqlTodosWithDependencies`).
  #[serde(rename = "plan-todos")]
  PlanTodos {
    todos: Vec<ChatPlanTodo>,
    dependencies: Vec<ChatPlanDependency>,
  },
  /// The session's agent mode changed (`session.mode_changed`).
  #[serde(rename = "mode-changed")]
  ModeChanged { mode: String },
  /// The `ask_user` tool asked a structured question and is awaiting the user's
  /// answer, sent back via `chat_resolve_question`.
  #[serde(rename = "plan-question")]
  PlanQuestion {
    #[serde(rename = "requestId")]
    request_id: String,
    question: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    choices: Option<Vec<String>>,
    #[serde(rename = "allowFreeform")]
    allow_freeform: bool,
  },
  /// A previously-asked question was resolved (so its card can dismiss itself).
  /// Shared by both Plan-mode and Agent-mode questions (routed by `request_id`).
  #[serde(rename = "plan-question-resolved")]
  PlanQuestionResolved {
    #[serde(rename = "requestId")]
    request_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    answer: Option<String>,
  },
  /// The `ask_user` tool asked a structured question during an **Agent-mode**
  /// turn (no Plan artifact to attach to). Rendered as a standalone question
  /// card on the assistant turn; answered via `chat_resolve_question`, the same
  /// path Plan-mode questions use.
  #[serde(rename = "agent-question")]
  AgentQuestion {
    #[serde(rename = "requestId")]
    request_id: String,
    question: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    choices: Option<Vec<String>>,
    #[serde(rename = "allowFreeform")]
    allow_freeform: bool,
  },
  /// A supporting items review card, whole (`supporting_items::review::Review`):
  /// what Fabricator will change in Fabric once the user approves, and then how
  /// it went. Each change sends the card again; the renderer keeps the latest,
  /// by its `id`, and answers it via `chat_resolve_supporting_review`.
  #[serde(rename = "supporting-review")]
  SupportingReview { review: serde_json::Value },
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ChatEventEnvelope {
  pub project_id: String,
  pub turn_id: String,
  pub event: ChatEvent,
}

#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct ChatTurnResult {
  pub ok: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  pub files_modified: Vec<String>,
  pub ran_deploy: bool,
  /// Chat continues in a new message, which the app sends: `supporting-items`
  /// once the user turned supporting items on during the turn, so the new
  /// message's session has their tools.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub continue_with: Option<String>,
}

/// How the signed-in account pays for Copilot's models.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CopilotBilling {
  /// Token-based billing, in AI credits (one credit is US$0.01).
  AiCredits,
  /// Premium requests, each model's multiplier applied.
  PremiumRequests,
}

/// What a project's Build chat has used, from its Copilot session's own
/// accounting. Saved after each turn, so it shows before the session reopens.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChatUsage {
  /// The Copilot session the totals are for: another session's are stale.
  pub session_id: String,
  pub billing: CopilotBilling,
  /// AI credits Copilot's models used.
  pub ai_credits: f64,
  /// Some of Copilot's calls reported no credits, so `ai_credits` is a floor.
  #[serde(default)]
  pub credits_partial: bool,
  /// Premium requests Copilot's models used.
  pub premium_requests: f64,
  /// Each model's share, Copilot's first.
  #[serde(default)]
  pub models: Vec<ChatModelUsage>,
}

/// One model's share of a chat's usage.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChatModelUsage {
  /// The model's id, as the session called it.
  pub model: String,
  /// Its name when it was called.
  pub name: String,
  /// Ran on the user's own API key: its provider bills it, so only tokens are known.
  pub own_key: bool,
  /// For a model on the user's own key, the provider that bills it ("Anthropic").
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub provider: Option<String>,
  /// Input tokens, including those read from the prompt cache.
  pub input_tokens: i64,
  /// Input tokens read from the prompt cache.
  pub cached_tokens: i64,
  pub output_tokens: i64,
  pub ai_credits: f64,
  pub premium_requests: f64,
}

/// The signed-in account's Copilot allowance (its premium interactions quota).
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CopilotQuota {
  /// What the allowance counts.
  pub unit: CopilotBilling,
  pub unlimited: bool,
  /// The allowance for the current period.
  pub entitlement: f64,
  /// How much of it is used.
  pub used: f64,
  pub remaining_percent: f64,
  /// Usage past the allowance.
  pub overage: f64,
  /// Usage may go on past the allowance, billed as additional usage.
  pub overage_allowed: bool,
  /// When the allowance resets (ISO 8601).
  #[serde(skip_serializing_if = "Option::is_none")]
  pub reset_date: Option<String>,
}

/// Result of a `chat_steer` call: whether the message interrupted a running turn.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SteerResult {
  /// True when a turn was in flight and the message was handled (interjected, or
  /// routed as plan-revision feedback). False when nothing was running — the
  /// renderer then sends the message as a normal new turn.
  pub steered: bool,
}

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ChatOptions {
  #[serde(default)]
  pub model: Option<String>,
  #[serde(default)]
  pub effort: Option<String>,
  #[serde(default)]
  pub auto_tier: Option<String>,
  #[serde(default)]
  pub context_tier: Option<String>,
}

/// A Copilot model available to the signed-in user, surfaced in the chat model
/// picker. Trimmed from the SDK's richer `Model` to just what the UI renders.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CopilotModel {
  /// Selection id passed to the engine as `--model` (e.g. `"claude-sonnet-4.5"`).
  pub id: String,
  /// Human-friendly display name.
  pub name: String,
  /// Reasoning-effort levels this model supports (empty when it has none).
  pub supported_reasoning_efforts: Vec<String>,
  /// The model's default reasoning effort, when it supports configuring one.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub default_reasoning_effort: Option<String>,
  /// Copilot's model-picker tier: `"lightweight"`, `"versatile"` or `"powerful"`.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub category: Option<String>,
  /// Relative cost tier: `"low"`, `"medium"`, `"high"` or `"very_high"`.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub price_category: Option<String>,
  /// The model accepts image input (screenshots).
  pub vision: bool,
  /// Who makes the model, for its logo: `"Anthropic"`, `"OpenAI"`, `"Google"`…
  #[serde(skip_serializing_if = "Option::is_none")]
  pub vendor: Option<String>,
  /// Context windows to choose from, when the model offers more than one.
  #[serde(skip_serializing_if = "Vec::is_empty")]
  pub context_tiers: Vec<ContextTierOption>,
  /// Set for models that run on the user's own API key (experiment).
  #[serde(skip_serializing_if = "Option::is_none")]
  pub byok: Option<ByokModelMeta>,
}

/// One context window a model offers (`"default"` or `"long_context"`).
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ContextTierOption {
  pub tier: String,
  /// Total tokens in the window (prompt budget plus output).
  pub tokens: u64,
}

/// What Auto can optimize for, as Copilot offers it to the signed-in account:
/// Copilot Fusion's effort levels, or "Optimized for" preferences.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AutoTiers {
  /// The tier Auto uses when none is chosen.
  pub default_tier: String,
  pub tiers: Vec<AutoTierOption>,
}

/// One Auto routing preference, e.g. Balance.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AutoTierOption {
  /// Copilot's id for it, sent back unchanged (`"balance"`).
  pub id: String,
  pub name: String,
  pub description: String,
  /// The account can choose it.
  pub enabled: bool,
  /// Why it can't be chosen, in Copilot's words.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub note: Option<String>,
  /// One of Copilot Fusion's effort levels: Standard, High or Max.
  #[serde(skip_serializing_if = "std::ops::Not::not")]
  pub fusion: bool,
}

/// How a model on the user's own key appears in the model picker.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ByokModelMeta {
  /// Provider id: `"anthropic"`, `"openai"`, `"xai"`, `"google"`, `"openrouter"`,
  /// `"gateway"`, `"ollama"` or `"custom"`.
  pub provider: String,
  /// Provider name, e.g. `"Anthropic"`.
  pub provider_name: String,
  /// Its key is saved (or it needs none), so it can be selected.
  pub ready: bool,
  /// Why it can't be selected.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub note: Option<String>,
  /// While Copilot isn't signed in, a chat meant for Copilot (on Auto or one of
  /// Copilot's models) runs on this model instead.
  #[serde(skip_serializing_if = "std::ops::Not::not")]
  pub stand_in: bool,
}

/// One provider in Accounts → Model providers.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ByokProviderStatus {
  pub id: String,
  pub name: String,
  /// What its models are, e.g. "Claude models".
  pub description: String,
  /// Where to create a key, or for a provider that takes none, where to get it.
  pub key_url: String,
  /// How keys start, for the input's placeholder (e.g. `"sk-ant-"`).
  pub key_prefix: String,
  /// Where its API is: `"fixed"`, `"local"` (a server people run, such as
  /// Ollama, at a default address they can change), `"custom"` (any
  /// OpenAI-compatible server, at the address they give) or `"gateway"` (an
  /// LLM gateway, at the address they give, with its key).
  pub endpoint: String,
  /// Whether it takes an API key: `"required"`, `"optional"` or `"unused"`.
  pub key_need: String,
  pub has_key: bool,
  /// Set up: its key is saved, or for a server people run, Fabricator reached it.
  pub connected: bool,
  /// The address saved for a server people run.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub base_url: Option<String>,
  /// The address a `"local"` server has unless people give another.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub default_base_url: Option<String>,
  /// How a `"gateway"` provider is reached, as last saved.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub gateway: Option<ByokGatewayOptions>,
  pub models: Vec<ByokModelInfo>,
  /// Model ids shown in the model pickers.
  pub enabled: Vec<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub checked_at: Option<String>,
  /// Why the last check failed, in plain language.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
}

/// Everything Accounts → Model providers shows.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ByokStatus {
  /// Keys can be stored on this operating system.
  pub supported: bool,
  /// Where keys are kept, e.g. "Windows Credential Manager".
  pub store: String,
  pub providers: Vec<ByokProviderStatus>,
  /// One of the user's own models can run, so Fabricator works without a
  /// Copilot sign-in (as [`CopilotAuthStatus::own_models`] reports it).
  pub own_models: bool,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessage {
  pub id: String,
  pub role: String,
  pub text: String,
  #[serde(default)]
  pub tools: Vec<ChatToolCall>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub segments: Option<Vec<ChatSegment>>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub attachments: Option<u32>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub attachment_thumbs: Option<Vec<String>>,
  /// Legacy marker for a removed "merge" system event; retained only so old
  /// transcripts deserialize (such messages are dropped on load). See
  /// `history::sanitize`.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub kind: Option<String>,
  /// True when an assistant turn was still streaming when the app closed/crashed.
  /// Persisted for the in-flight turn so it can be detected and offered for
  /// "resume" (re-run the prompt) on the next launch; cleared on completion.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub interrupted: Option<bool>,
  /// A Plan-mode plan card attached to this assistant message, so a reloaded
  /// transcript can re-render its proposed/resolved state.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub plan: Option<ChatPlanArtifact>,
  /// Standalone clarifying questions raised by the `ask_user` tool during an
  /// Agent-mode turn (no Plan artifact). Retained so a reloaded transcript can
  /// re-render the exchange; must round-trip through this DTO or it is dropped
  /// when the renderer persists history.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub questions: Option<Vec<ChatPlanQuestion>>,
  /// The supporting items review cards an assistant turn showed
  /// (`SupportingReview[]`), as they ended. Opaque to Rust; must round-trip or
  /// they're dropped when the renderer persists history.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub supporting_reviews: Option<serde_json::Value>,
  /// Wall-clock duration of an assistant turn, in ms.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub elapsed_ms: Option<f64>,
  /// Epoch ms the message was created (shown as its timestamp).
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub created_at: Option<f64>,
  /// The elements a user message picked in the preview with Touch Up
  /// (`ChatPickRef[]`), rendered as chips in the transcript. Opaque to Rust;
  /// must round-trip or it is dropped when the renderer persists history.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub picks: Option<serde_json::Value>,
  /// The Advisor findings a user message handed to Copilot (`ChatAdvisorSummary`),
  /// rendered as a card in the transcript. Opaque to Rust; must round-trip or it
  /// is dropped when the renderer persists history.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub advisor: Option<serde_json::Value>,
  /// The Fabric data a user message asked Copilot to connect (`ChatDataRef[]`),
  /// rendered as chips in the transcript. Opaque to Rust; must round-trip or it
  /// is dropped when the renderer persists history.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub data: Option<serde_json::Value>,
  /// The Microsoft Foundry models a user message asked Copilot to call
  /// (`ChatModelRef[]`), rendered as chips in the transcript. Opaque to Rust;
  /// must round-trip or they're dropped when the renderer persists history.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub models: Option<serde_json::Value>,
  /// The files and folders on this computer a user message gave Copilot to read
  /// (`ChatFileRef[]`), rendered as chips in the transcript. Opaque to Rust; must
  /// round-trip or it is dropped when the renderer persists history.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub files: Option<serde_json::Value>,
  /// The prompt Copilot received when it differs from `text` (picked elements'
  /// details, or a hand-off's full instructions); re-sent by Retry / Try again /
  /// Resume.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub prompt: Option<String>,
  /// What Copilot Fusion chose for an assistant turn, shown under it.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub fusion: Option<ChatFusion>,
  /// The id an assistant turn's events streamed under: what Collect training
  /// data records the turn by, so the turn can still be rated after a restart.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub turn_id: Option<String>,
  /// The user stopped an assistant turn, so its work may be unfinished.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub stopped: Option<bool>,
  /// For an assistant turn that can be undone, the commits with the app's files
  /// as it started, and as it left them. They must round-trip or a reloaded chat
  /// can't undo it.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub before: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub after: Option<String>,
  /// The commit that undid an assistant turn's changes, while they're undone.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub undone: Option<String>,
}

/// What Copilot Fusion chose for an assistant turn: the tier it ran at, how it
/// ran each request and the models that worked on it.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChatFusion {
  /// Auto's tier the turn ran at, as Copilot names its Fusion model
  /// (`"hydrafusion-max"`).
  #[serde(default)]
  pub level: String,
  /// How Fusion ran each request in the turn, in order without repeats:
  /// `"single"`, `"cascade"` or `"critique"`, or `"fallback"` when it couldn't
  /// plan one and fell back to one model.
  #[serde(default)]
  pub patterns: Vec<String>,
  /// The models that worked on the turn, in the order they started.
  #[serde(default)]
  pub models: Vec<ChatFusionModel>,
  /// Copilot's description of how it ran the latest request ("Using Single:
  /// one solver will work on your request.").
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub hint: Option<String>,
}

/// A model in a Copilot Fusion turn and the phases it ran (`"draft"`,
/// `"critic"`, `"revision"`…).
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChatFusionModel {
  pub id: String,
  #[serde(default)]
  pub phases: Vec<String>,
}

/* ----------------------------- rayfin versions ----------------------------- */

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct RayfinPackageVersion {
  pub name: String,
  pub kind: String,
  pub installed: Option<String>,
  pub latest: Option<String>,
  pub upgradable: bool,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct RayfinVersionInfo {
  pub version: Option<String>,
  pub latest: Option<String>,
  pub upgrade_available: bool,
  pub packages: Vec<RayfinPackageVersion>,
  /// Where Fabricator's updates go, for the headline package (Rayfin's packages
  /// ship in lockstep): the newest stable release the bundled local backend
  /// runs (`rayfin-local.json` `sdk.supported`) that isn't newer than npm's
  /// `latest`, so the app keeps running on this computer. Absent when npm
  /// couldn't list the releases or none is.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub recommended: Option<String>,
  /// A stable release newer than `recommended`, which Fabricator offers too,
  /// with a warning. Absent when there's none.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub newer: Option<RayfinNewerRelease>,
}

/// A Rayfin release newer than the one Fabricator's updates go to: the newest
/// on npm, whatever its dist-tag, such as a `preview` 2.0.0 while `latest` is
/// 1.36.2.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RayfinNewerRelease {
  pub version: String,
  /// Whether it's npm's `latest`. One that isn't might be unstable.
  pub is_latest: bool,
  /// Whether the bundled local backend runs it. With one it doesn't, some
  /// things might not work as expected on this computer.
  pub runs_locally: bool,
}

/// The newest Rayfin releases, for Home: it offers an update on the projects
/// behind them, without asking npm about each one.
#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct RayfinLatest {
  /// The newest stable release on npm: its `latest` dist-tag.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub latest: Option<String>,
  /// Where every app's updates go, as [`RayfinVersionInfo::recommended`].
  #[serde(skip_serializing_if = "Option::is_none")]
  pub recommended: Option<String>,
}

/* ----------------------------- skills ----------------------------- */

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SkillInfo {
  pub id: String,
  pub title: String,
  pub description: String,
  pub icon: String,
  pub base: bool,
  pub active: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub category: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub custom: Option<bool>,
  /// True when this custom skill comes from the global, reusable custom-skill
  /// library (as opposed to a project-local, agent-authored skill).
  #[serde(skip_serializing_if = "Option::is_none")]
  pub library: Option<bool>,
  /// True when the app has an older copy of this catalog skill than Fabricator ships.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub outdated: Option<bool>,
  /// True when a skill that lives only in this app can be saved to the library.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub promotable: Option<bool>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SkillActionResult {
  pub ok: bool,
  pub skills: Vec<SkillInfo>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SkillSource {
  pub ok: bool,
  pub installed: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub content: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
}

/* ------------------------- custom-skill library ------------------------- */

/// One entry in the global, reusable custom-skill library (stored under the app
/// data dir). Presentation fields come from the library folder's `meta.json`.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CustomSkillInfo {
  pub id: String,
  pub title: String,
  pub description: String,
  pub icon: String,
  /// True when the library skill ships extra files under `references/`.
  pub has_references: bool,
}

/// Result of a library mutation (save/import/remove): ok plus the refreshed
/// library, and the affected id when a skill was created or edited.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CustomSkillActionResult {
  pub ok: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub id: Option<String>,
  pub library: Vec<CustomSkillInfo>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
}

/// A read-only preview of a picked skill folder / `.md` / `.zip`, shown before the
/// user commits to adding it. Carries the validated SKILL.md plus the source path
/// to install from on confirm.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CustomSkillPreview {
  pub ok: bool,
  /// True when the user dismissed the picker (a no-op, not an error).
  pub cancelled: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  /// Absolute path of the picked folder / file, passed back to install on confirm.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub source_path: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub content: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub title: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub description: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub icon: Option<String>,
  /// How many `references/*.md` files would come along.
  pub reference_count: u32,
}

/* ----------------------------- secrets ----------------------------- */

/// One function secret: its name and description from `rayfin/rayfin.yml`, and
/// whether (and when) the deployed app has a value. Values never leave the CLI.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SecretInfo {
  pub name: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub description: Option<String>,
  /// Listed in `rayfin.yml`, so functions can reference it by name.
  pub declared: bool,
  /// The deployed app has a value for it.
  pub stored: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub created_at: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub updated_at: Option<String>,
}

/// A project's secrets, or why they can't be managed here.
#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct SecretsState {
  /// `"ready"` | `"not-deployed"` | `"team"` | `"update-rayfin"` | `"error"`.
  pub status: String,
  /// With `"ready"`, every secret; otherwise the ones `rayfin.yml` lists.
  pub secrets: Vec<SecretInfo>,
  /// With `"team"`, each deployment's secrets (read-only): the published app, then your preview.
  #[serde(skip_serializing_if = "Vec::is_empty")]
  pub environments: Vec<SecretEnvironment>,
  /// `services.functions.enabled` in `rayfin.yml`.
  pub functions_enabled: bool,
  /// The app's Rayfin CLI version, when it's installed.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub rayfin_version: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  /// The error looks like an expired Fabric sign-in.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub sign_in: Option<bool>,
}

/// One deployment of a team app and its secrets.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SecretEnvironment {
  /// `"published"` | `"preview"`.
  pub kind: String,
  /// There's a deployed app to hold secrets.
  pub deployed: bool,
  pub secrets: Vec<SecretInfo>,
  /// The app in the Fabric portal, where its secrets can be changed.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub portal_url: Option<String>,
  /// Why the secrets couldn't be read.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
}

/// Result of setting or deleting a secret.
#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct SecretActionResult {
  pub ok: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  /// The error looks like an expired Fabric sign-in.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub sign_in: Option<bool>,
}

/* ----------------------------- advisor ----------------------------- */

/// One issue surfaced by a quick check or the Copilot deep review (mirrors
/// `AdvisorFinding` in `src/shared/advisor/types.ts`). Persisted in saved
/// reviews, so every field is `#[serde(default)]`: reviews saved before the rule
/// catalog (v1) still load, and fields missing here would be dropped on save.
#[derive(Serialize, Deserialize, Clone, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AdvisorFinding {
  /// Stable id: `quick:<rule>` or `ai:<rule>` (one grouped finding per rule);
  /// legacy reviews carry a model slug.
  #[serde(default)]
  pub id: String,
  /// Catalog rule id; empty for legacy reviews.
  #[serde(default)]
  pub rule_id: String,
  #[serde(default)]
  pub category: String,
  /// `"high"` | `"medium"` | `"low"` | `"note"`.
  #[serde(default)]
  pub severity: String,
  /// `"quick"` | `"ai"` (legacy reviews default to `"ai"`).
  #[serde(default = "default_finding_source")]
  pub source: String,
  #[serde(default)]
  pub title: String,
  #[serde(default)]
  pub detail: String,
  #[serde(default)]
  pub recommendation: String,
  /// Project-relative path the issue lives in, when known.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub file: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub line: Option<u32>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub end_line: Option<u32>,
  /// Code excerpt around the evidence (secret-looking values masked).
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub excerpt: Option<String>,
  /// 1-based line number of the excerpt's first line.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub excerpt_start: Option<u32>,
  /// Evidence was checked against the file.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub verified: Option<bool>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub confidence: Option<String>,
  /// A finding-specific doc link (e.g. the page a live-guidance finding cites).
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub docs_url: Option<String>,
  /// Further places the same issue occurs.
  #[serde(default, skip_serializing_if = "Vec::is_empty")]
  pub locations: Vec<AdvisorLocation>,
}

fn default_finding_source() -> String {
  "ai".to_string()
}

#[derive(Serialize, Deserialize, Clone, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AdvisorLocation {
  #[serde(default)]
  pub file: String,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub line: Option<u32>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub end_line: Option<u32>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub label: Option<String>,
}

/// Outcome of one deep-review rule: `pass` | `fail` | `na` | `skipped`.
#[derive(Serialize, Deserialize, Clone, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AdvisorRuleResult {
  #[serde(default)]
  pub rule_id: String,
  #[serde(default)]
  pub status: String,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub note: Option<String>,
}

/// The deep-review report. Persisted to disk and reloaded, so it is both
/// `Serialize` and `Deserialize` (tolerant of older/omitted fields).
#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct AdvisorReport {
  /// True when the review completed.
  #[serde(default)]
  pub ok: bool,
  /// One or two sentence overview (or an error message when `ok` is false).
  #[serde(default)]
  pub summary: String,
  #[serde(default)]
  pub findings: Vec<AdvisorFinding>,
  /// Outcome of each deep-review rule evaluated (absent for legacy reviews).
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub rules: Option<Vec<AdvisorRuleResult>>,
}

/// A saved deep review: the report plus when it ran, how long it took, and
/// whether the project's code has changed since (recomputed on load).
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AdvisorSnapshot {
  /// 2 for catalog-based reviews; absent (legacy v1) otherwise.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub schema_version: Option<u32>,
  pub report: AdvisorReport,
  /// RFC3339 timestamp of when the review completed.
  #[serde(default)]
  pub analyzed_at: String,
  /// Wall-clock duration of the review in milliseconds.
  #[serde(default)]
  pub duration_ms: u64,
  /// True when the code changed since this review (set on load, not persisted meaningfully).
  #[serde(default)]
  pub stale: bool,
  /// Cheap signature of the reviewed source tree, used only for change detection.
  #[serde(default, skip_serializing_if = "String::is_empty")]
  pub fingerprint: String,
  /// Rule catalog version the review ran with.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub catalog_version: Option<String>,
  /// Copilot model used (absent for Auto).
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub model: Option<String>,
  /// Rayfin CLI version installed when the review ran.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub rayfin_version: Option<String>,
}

/// Shape of the fenced JSON block a model may still emit instead of calling the
/// reporting tools (legacy fallback). Kept separate from [`AdvisorReport`] so
/// `ok` is set by us, not the model.
#[derive(Deserialize, Default)]
pub struct AdvisorRawReport {
  #[serde(default)]
  pub summary: String,
  #[serde(default)]
  pub findings: Vec<AdvisorFinding>,
}

/// Project facts the deep review is grounded on (computed by the quick checks).
#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct AdvisorFacts {
  #[serde(default)]
  pub services: Vec<String>,
  #[serde(default)]
  pub conditions: Vec<String>,
  /// The app's Rayfin release, which picks the rules for its version.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub rayfin: Option<String>,
  #[serde(default)]
  pub entities: Vec<AdvisorFactEntity>,
  #[serde(default)]
  pub versions: Vec<AdvisorFactVersion>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub stack: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct AdvisorFactEntity {
  #[serde(default)]
  pub name: String,
  #[serde(default)]
  pub file: String,
  #[serde(default)]
  pub access: String,
}

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct AdvisorFactVersion {
  #[serde(default)]
  pub name: String,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub installed: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub latest: Option<String>,
}

/// A quick-check finding the deep review should not repeat.
#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct AdvisorQuickRef {
  #[serde(default)]
  pub rule_id: String,
  #[serde(default)]
  pub title: String,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub file: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub line: Option<u32>,
}

/// Arguments of `advisor_run`.
#[derive(Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct AdvisorRunRequest {
  #[serde(default)]
  pub model: Option<String>,
  #[serde(default)]
  pub effort: Option<String>,
  #[serde(default)]
  pub auto_tier: Option<String>,
  #[serde(default)]
  pub context_tier: Option<String>,
  #[serde(default)]
  pub facts: AdvisorFacts,
  #[serde(default)]
  pub quick: Vec<AdvisorQuickRef>,
  /// Open findings from the last deep review, to re-check rather than rediscover.
  #[serde(default)]
  pub previous: Vec<AdvisorQuickRef>,
}

/// One Verify outcome: `fixed` | `present` | `unclear`.
#[derive(Serialize, Deserialize, Clone, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AdvisorVerdict {
  #[serde(default)]
  pub finding_id: String,
  #[serde(default)]
  pub status: String,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub note: Option<String>,
}

/// One project file listed by `advisor_collect`.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AdvisorProjectFile {
  pub path: String,
  pub size: u64,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub ignored: Option<bool>,
}

/// An installed or declared `@microsoft/rayfin-*` package, or a tool the
/// quick checks compare with the app's Rayfin release: the TypeScript that
/// compiles its schema and the Functions worker.
#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct AdvisorPackage {
  pub name: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub installed: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub declared: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub dev: Option<bool>,
}

/// Everything the quick checks read, gathered in one IPC round-trip.
#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct AdvisorProjectSnapshot {
  pub files: Vec<AdvisorProjectFile>,
  pub contents: std::collections::BTreeMap<String, String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub truncated: Option<bool>,
  pub is_git_repo: bool,
  pub packages: Vec<AdvisorPackage>,
  /// The Rayfin releases the bundled local backend runs, as an npm range
  /// (`rayfin-local.json` `sdk.supported`). Absent for apps it doesn't run: team
  /// apps.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub local_sdk_range: Option<String>,
  /// What the current sidecar reported for the connectors in this app.
  #[serde(skip_serializing_if = "Vec::is_empty")]
  pub local_connectors: Vec<LocalConnector>,
}

/// `advisor_load` result: the saved deep review and the renderer-owned
/// lifecycle state (an opaque JSON document the Rust side only stores).
#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct AdvisorLoadResult {
  pub snapshot: Option<AdvisorSnapshot>,
  pub state: Option<serde_json::Value>,
}

/// Streamed advisor events (main -> renderer), tagged by `type`.
#[derive(Serialize, Clone)]
#[serde(tag = "type")]
pub enum AdvisorEvent {
  /// A tool call the deep review made (sent on start and again when it ends).
  #[serde(rename = "activity")]
  Activity { tool: ChatToolCall },
  /// A finding reported (and evidence-checked) during the deep review.
  #[serde(rename = "finding")]
  Finding { finding: AdvisorFinding },
  /// Rule outcomes reported as the review works through categories.
  #[serde(rename = "ruleStatus")]
  RuleStatus { results: Vec<AdvisorRuleResult> },
  #[serde(rename = "summary")]
  Summary { text: String },
  #[serde(rename = "error")]
  Error { text: String },
  #[serde(rename = "done")]
  Done { ok: bool },
  /// A chunk of a streamed inline explanation, routed to the right card by
  /// `explainId` (a key the renderer owns). `reset` discards the text streamed
  /// so far — narration the model wrote before a tool call, not the answer.
  #[serde(rename = "explainDelta", rename_all = "camelCase")]
  ExplainDelta {
    explain_id: String,
    text: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    reset: bool,
  },
  /// Terminal marker for an inline explanation (`ok` false carries `error`).
  #[serde(rename = "explainDone", rename_all = "camelCase")]
  ExplainDone {
    explain_id: String,
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
  },
  /// One re-check outcome from a Verify run, routed by `verifyId`.
  #[serde(rename = "verdict", rename_all = "camelCase")]
  Verdict { verify_id: String, verdict: AdvisorVerdict },
  /// Terminal marker for a Verify run (`ok` false carries `error`).
  #[serde(rename = "verifyDone", rename_all = "camelCase")]
  VerifyDone {
    verify_id: String,
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
  },
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AdvisorEventEnvelope {
  pub project_id: String,
  pub event: AdvisorEvent,
}

/* --------------------------- help assistant --------------------------- */

/// A safe app operation the assistant offered, rendered as a button under its
/// answer. `id` is one of `commands::help::tools::ACTIONS`; the renderer owns
/// what each one does.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HelpAction {
  pub id: String,
  pub label: String,
  /// Set for `open-docs` only: the page to open.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub url: Option<String>,
  /// Set for `open-project` only: the id of the project to open.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub target: Option<String>,
}

/// A bug report or feature request the assistant wrote from what it found,
/// ready for the user to review and submit. The app appends version and system
/// details to a bug report.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HelpIssueDraft {
  /// `bug` or `feature`. Decides the title prefix, the GitHub label, and
  /// whether environment details are worth attaching.
  #[serde(default = "default_issue_kind")]
  pub kind: String,
  pub title: String,
  /// Markdown body, in the user's voice.
  pub body: String,
}

fn default_issue_kind() -> String {
  "bug".to_string()
}

/// A documentation page the answer rests on.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HelpCitation {
  pub title: String,
  pub url: String,
}

/// One finished exchange, replayed to give the next question its context.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct HelpTurn {
  pub question: String,
  pub answer: String,
}

/// A completed answer.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct HelpAnswer {
  pub text: String,
  #[serde(default)]
  pub actions: Vec<HelpAction>,
  #[serde(default)]
  pub citations: Vec<HelpCitation>,
  /// A bug report or feature request the assistant drafted for this answer.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub issue: Option<HelpIssueDraft>,
  pub elapsed_ms: u64,
}

/// One question for the Help assistant.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct HelpAskRequest {
  /// Routes the streamed events back to the question that produced them.
  pub ask_id: String,
  pub question: String,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub project_id: Option<String>,
  /// Files and folders the user attached, which become readable for this turn.
  #[serde(default)]
  pub attachments: Vec<String>,
  /// Short statements of what is true *right now*, supplied by the screen that
  /// opened Help — which setup steps passed, what is deployed, and so on. The
  /// activity journal is history; without this the assistant can only reason
  /// from what went wrong, and will raise a problem the user already fixed.
  #[serde(default)]
  pub facts: Vec<String>,
  /// Where the user is: `setup`, `home`, or a project. Gates the actions the
  /// assistant may offer, so it never produces a button that does nothing from
  /// the screen they are actually on.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub surface: Option<String>,
  /// The conversation so far, replayed so follow-up questions have context.
  #[serde(default)]
  pub history: Vec<HelpTurn>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub model: Option<String>,
}

/// What the assistant has cached to reason from.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct HelpGrounding {
  /// Fabricator's own source is available.
  pub source_ready: bool,
  /// The documentation mirror is available.
  pub docs_ready: bool,
  /// The release notes are mirrored and current for the running version.
  #[serde(default)]
  pub notes_ready: bool,
  /// The git ref the cached source came from.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub reference: Option<String>,
  /// True when the cached source matches the running build exactly.
  pub pinned: bool,
}

/// Streamed Help events (main -> renderer), tagged by `type`.
#[derive(Serialize, Clone)]
#[serde(tag = "type")]
pub enum HelpEvent {
  /// A chunk of the streaming answer.
  #[serde(rename = "delta")]
  Delta { text: String },
  /// A tool call the assistant made, for the work log (start, then end).
  #[serde(rename = "activity")]
  Activity { tool: ChatToolCall },
  /// An action the user can take, offered as a button.
  #[serde(rename = "action")]
  Action { action: HelpAction },
  /// A documentation page the answer relies on.
  #[serde(rename = "citation")]
  Citation { citation: HelpCitation },
  /// A bug report the assistant wrote, for the user to review and submit.
  #[serde(rename = "issue")]
  Issue { issue: HelpIssueDraft },
  /// Terminal: the finished answer.
  #[serde(rename = "done")]
  Done { answer: HelpAnswer },
  /// Terminal: the turn failed.
  #[serde(rename = "error")]
  Error { message: String },
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct HelpEventEnvelope {
  /// Routes the event to the question that produced it.
  pub ask_id: String,
  pub event: HelpEvent,
}
/* --------------------------- suggestions --------------------------- */

/// One Copilot-generated starter suggestion shown on the empty Build chat: a
/// short emoji icon plus a single plain-language idea the user can click to
/// prefill the composer. Persisted (cached) and reloaded, so it is both
/// `Serialize` and `Deserialize`.
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Suggestion {
  /// A single emoji used as the card's glyph (falls back to a generic one).
  #[serde(default)]
  pub icon: String,
  /// The suggestion text — one concise imperative the user would type.
  #[serde(default)]
  pub text: String,
}

/// A generated (or cached) set of starter suggestions for one project. `ok` is
/// set by us based on whether generation produced any usable suggestions.
#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct SuggestionSet {
  /// True when Copilot returned a parseable, non-empty list.
  #[serde(default)]
  pub ok: bool,
  #[serde(default)]
  pub suggestions: Vec<Suggestion>,
  /// Cheap signature of the source tree these were generated from; used to
  /// invalidate the cache when the app's code changes.
  #[serde(default, skip_serializing_if = "String::is_empty")]
  pub fingerprint: String,
}

/// Shape of the JSON block Copilot is asked to emit. Kept separate from
/// [`SuggestionSet`] so `ok`/`fingerprint` are set by us, not the model.
#[derive(Deserialize, Default)]
pub struct SuggestionRaw {
  #[serde(default)]
  pub suggestions: Vec<Suggestion>,
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn plan_content_event_serializes_camelcase_with_type_tag() {
    let event = ChatEvent::PlanContent { content: "# Plan".into(), operation: "update".into() };
    let json = serde_json::to_value(&event).unwrap();
    assert_eq!(json["type"], "plan-content");
    assert_eq!(json["content"], "# Plan");
    assert_eq!(json["operation"], "update");
  }

  #[test]
  fn plan_todos_event_nests_normalized_todo_dtos() {
    let event = ChatEvent::PlanTodos {
      todos: vec![ChatPlanTodo {
        id: "t1".into(),
        title: "Write tests".into(),
        description: None,
        status: "pending".into(),
      }],
      dependencies: vec![ChatPlanDependency { todo_id: "t2".into(), depends_on: "t1".into() }],
    };
    let json = serde_json::to_value(&event).unwrap();
    assert_eq!(json["type"], "plan-todos");
    assert_eq!(json["todos"][0]["id"], "t1");
    assert_eq!(json["todos"][0]["status"], "pending");
    assert!(json["todos"][0].get("description").is_none());
    assert_eq!(json["dependencies"][0]["todoId"], "t2");
    assert_eq!(json["dependencies"][0]["dependsOn"], "t1");
  }

  #[test]
  fn mode_changed_event_serializes() {
    let event = ChatEvent::ModeChanged { mode: "plan".into() };
    let json = serde_json::to_value(&event).unwrap();
    assert_eq!(json["type"], "mode-changed");
    assert_eq!(json["mode"], "plan");
  }

  #[test]
  fn plan_question_event_uses_camelcase_field_names() {
    let event = ChatEvent::PlanQuestion {
      request_id: "req-1".into(),
      question: "Which approach?".into(),
      choices: Some(vec!["A".into(), "B".into()]),
      allow_freeform: true,
    };
    let json = serde_json::to_value(&event).unwrap();
    assert_eq!(json["type"], "plan-question");
    assert_eq!(json["requestId"], "req-1");
    assert_eq!(json["allowFreeform"], true);
    assert_eq!(json["choices"][0], "A");
  }

  #[test]
  fn plan_question_resolved_omits_absent_answer() {
    let event = ChatEvent::PlanQuestionResolved { request_id: "req-1".into(), answer: None };
    let json = serde_json::to_value(&event).unwrap();
    assert_eq!(json["type"], "plan-question-resolved");
    assert!(json.get("answer").is_none());
  }

  #[test]
  fn agent_question_event_uses_camelcase_field_names() {
    let event = ChatEvent::AgentQuestion {
      request_id: "req-2".into(),
      question: "What theme?".into(),
      choices: Some(vec!["Light".into(), "Dark".into()]),
      allow_freeform: false,
    };
    let json = serde_json::to_value(&event).unwrap();
    assert_eq!(json["type"], "agent-question");
    assert_eq!(json["requestId"], "req-2");
    assert_eq!(json["allowFreeform"], false);
    assert_eq!(json["choices"][1], "Dark");
  }

  #[test]
  fn agent_question_event_omits_absent_choices() {
    let event = ChatEvent::AgentQuestion {
      request_id: "req-3".into(),
      question: "Describe the tone.".into(),
      choices: None,
      allow_freeform: true,
    };
    let json = serde_json::to_value(&event).unwrap();
    assert_eq!(json["type"], "agent-question");
    assert!(json.get("choices").is_none());
    assert_eq!(json["allowFreeform"], true);
  }

  #[test]
  fn chat_message_round_trips_with_plan_artifact() {
    let msg = ChatMessage {
      id: "m1".into(),
      role: "assistant".into(),
      text: "Here's the plan".into(),
      tools: vec![],
      segments: None,
      error: None,
      attachments: None,
      attachment_thumbs: None,
      kind: None,
      interrupted: None,
      plan: Some(ChatPlanArtifact {
        id: "req-1".into(),
        phase: "proposed".into(),
        summary: "Refactor the widget".into(),
        content: "# Plan\n1. Do it".into(),
        actions: vec!["interactive".into(), "autopilot".into()],
        recommended_action: "interactive".into(),
        selected_action: None,
        todos: vec![ChatPlanTodo {
          id: "t1".into(),
          title: "Do it".into(),
          description: None,
          status: "pending".into(),
        }],
        dependencies: vec![],
        questions: vec![ChatPlanQuestion {
          id: "q1".into(),
          question: "Ready?".into(),
          choices: None,
          allow_freeform: true,
          state: "pending".into(),
          answer: None,
          was_freeform: None,
        }],
        edited: Some(false),
        revision_count: Some(0),
        error: None,
        live_request_id: Some("req-1".into()),
      }),
      questions: None,
      supporting_reviews: None,
      elapsed_ms: None,
      created_at: None,
      picks: None,
      advisor: None,
      data: None,
      models: None,
      files: None,
      prompt: None,
      fusion: None,
      turn_id: None,
      stopped: None,
      before: None,
      after: None,
      undone: None,
    };
    let json = serde_json::to_string(&msg).unwrap();
    let back: ChatMessage = serde_json::from_str(&json).unwrap();
    let plan = back.plan.expect("plan round-trips");
    assert_eq!(plan.id, "req-1");
    assert_eq!(plan.todos[0].id, "t1");
    assert_eq!(plan.questions[0].id, "q1");
    assert!(plan.dependencies.is_empty());
  }

  #[test]
  fn chat_message_round_trips_standalone_agent_questions() {
    let msg = ChatMessage {
      id: "m1".into(),
      role: "assistant".into(),
      text: "".into(),
      tools: vec![],
      segments: None,
      error: None,
      attachments: None,
      attachment_thumbs: None,
      kind: None,
      interrupted: None,
      plan: None,
      questions: Some(vec![ChatPlanQuestion {
        id: "q1".into(),
        question: "Which theme?".into(),
        choices: Some(vec!["Light".into(), "Dark".into()]),
        allow_freeform: false,
        state: "answered".into(),
        answer: Some("Dark".into()),
        was_freeform: Some(false),
      }]),
      supporting_reviews: None,
      elapsed_ms: None,
      created_at: None,
      picks: None,
      advisor: None,
      data: None,
      models: None,
      files: None,
      prompt: None,
      fusion: None,
      turn_id: None,
      stopped: None,
      before: None,
      after: None,
      undone: None,
    };
    let json = serde_json::to_string(&msg).unwrap();
    let back: ChatMessage = serde_json::from_str(&json).unwrap();
    let questions = back.questions.expect("standalone questions round-trip");
    assert_eq!(questions[0].id, "q1");
    assert_eq!(questions[0].state, "answered");
    assert_eq!(questions[0].answer.as_deref(), Some("Dark"));
    assert!(back.plan.is_none());
  }

  #[test]
  fn chat_message_keeps_older_messages_without_retired_chips() {
    let raw = serde_json::json!({
      "id": "u1",
      "role": "user",
      "text": "Migrate page 2 of 5: Regional sales",
      "migration": {"reportName": "Sales", "page": {"index": 1, "count": 5, "name": "Regional sales"}},
      "prompt": "[Fabricator: migrate…]"
    });
    let msg: ChatMessage = serde_json::from_value(raw.clone()).unwrap();
    let saved = serde_json::to_value(msg).unwrap();
    assert_eq!(saved["text"], raw["text"]);
    assert_eq!(saved["prompt"], raw["prompt"]);
    assert!(saved.get("migration").is_none());
  }

  #[test]
  fn chat_message_round_trips_picked_elements_and_the_hidden_prompt() {
    let raw = serde_json::json!({
      "id": "u1",
      "role": "user",
      "text": "Make it the primary action",
      "attachments": 1,
      "attachmentThumbs": ["data:image/png;base64,AA"],
      "picks": [{ "n": 1, "label": "Button · Save", "shot": 0 }],
      "prompt": "Make it the primary action\n\n## Picked in the live preview (1)"
    });
    let msg: ChatMessage = serde_json::from_value(raw.clone()).unwrap();
    assert_eq!(msg.prompt.as_deref(), Some("Make it the primary action\n\n## Picked in the live preview (1)"));
    let back = serde_json::to_value(&msg).unwrap();
    assert_eq!(back["picks"], raw["picks"]);
    assert_eq!(back["prompt"], raw["prompt"]);
    // Plain messages don't grow the new keys.
    let plain: ChatMessage = serde_json::from_str(r#"{"id":"m1","role":"user","text":"hi"}"#).unwrap();
    let json = serde_json::to_value(&plain).unwrap();
    assert!(json.get("picks").is_none());
    assert!(json.get("advisor").is_none());
    assert!(json.get("prompt").is_none());
  }

  #[test]
  fn chat_message_round_trips_the_fabric_data_it_carried() {
    let raw = serde_json::json!({
      "id": "u1",
      "role": "user",
      "text": "Chart sales by region",
      "data": [{ "name": "Sales", "type": "SemanticModel", "workspace": "Finance" }],
      "prompt": "Chart sales by region\n\n[Fabricator: connect this Fabric data to the app as Rayfin connectors, then use it for the request above.]"
    });
    let msg: ChatMessage = serde_json::from_value(raw.clone()).unwrap();
    let back = serde_json::to_value(&msg).unwrap();
    assert_eq!(back["data"], raw["data"]);
    assert_eq!(back["prompt"], raw["prompt"]);
    let plain: ChatMessage = serde_json::from_str(r#"{"id":"m1","role":"user","text":"hi"}"#).unwrap();
    assert!(serde_json::to_value(&plain).unwrap().get("data").is_none());
  }

  #[test]
  fn chat_message_round_trips_an_advisor_fix_summary() {
    let raw = serde_json::json!({
      "id": "u1",
      "role": "user",
      "text": "Fix 2 Advisor issues",
      "advisor": {
        "fixes": [
          { "id": "quick:data-model/text-without-max", "ruleId": "data-model/text-without-max", "title": "Text field has no maximum length", "severity": "high", "category": "data-model", "source": "quick", "file": "rayfin/data/Todo.ts", "line": 7, "places": 2 },
          { "id": "ai:accessibility/unlabeled-control", "ruleId": "accessibility/unlabeled-control", "title": "Icon button has no label", "severity": "medium", "category": "accessibility", "source": "ai" }
        ]
      },
      "prompt": "The Advisor found 2 issues in this app."
    });
    let msg: ChatMessage = serde_json::from_value(raw.clone()).unwrap();
    let back = serde_json::to_value(&msg).unwrap();
    assert_eq!(back["advisor"], raw["advisor"]);
    assert_eq!(back["prompt"], raw["prompt"]);
  }

  #[test]
  fn chat_message_without_plan_deserializes_from_legacy_json() {
    // Old transcripts saved before the `plan` field existed must still load.
    let legacy = r#"{"id":"m1","role":"user","text":"hi"}"#;
    let msg: ChatMessage = serde_json::from_str(legacy).unwrap();
    assert!(msg.plan.is_none());
    assert!(msg.tools.is_empty());
  }

  #[test]
  fn chat_message_keeps_turn_timing_tool_details_and_segment_extras() {
    let raw = serde_json::json!({
      "id": "a1",
      "role": "assistant",
      "text": "Done",
      "elapsedMs": 83000,
      "stopped": true,
      "before": "aaa111",
      "after": "abc123",
      "undone": "def456",
      "createdAt": 1790412554990.0,
      "fusion": {
        "level": "hydrafusion", "patterns": ["critique"], "hint": "Using Critique.",
        "models": [{ "id": "claude-sonnet-5", "phases": ["draft"] }, { "id": "gpt-5.6-sol", "phases": ["critic"] }]
      },
      "tools": [{
        "id": "t1", "name": "edit", "title": "src/App.tsx", "state": "success",
        "output": "ok", "command": "npm run build", "paths": ["C:/p/src/App.tsx"],
        "diff": "@@ -1 +1 @@\n-a\n+b", "diffTruncated": true, "added": 1, "removed": 1,
        "exitCode": 2, "startedAt": 10.0, "endedAt": 20.5
      }],
      "segments": [
        {"kind": "reasoning", "id": "r1", "text": "Considering", "startedAt": 5, "elapsedMs": 1200},
        {"kind": "interjection", "text": "also this", "thumbs": ["data:image/png;base64,AA"]},
        {"kind": "tool", "id": "t1"},
        {"kind": "text", "text": "Done"}
      ]
    });
    let msg: ChatMessage = serde_json::from_value(raw.clone()).unwrap();
    let back = serde_json::to_value(&msg).unwrap();
    assert_eq!(back["elapsedMs"], 83000.0);
    assert_eq!(back["createdAt"], 1790412554990.0);
    for field in ["stopped", "before", "after", "undone"] {
      assert_eq!(back[field], raw[field], "{field}");
    }
    let tool = &back["tools"][0];
    assert_eq!(tool["command"], "npm run build");
    assert_eq!(tool["paths"][0], "C:/p/src/App.tsx");
    assert_eq!(tool["diffTruncated"], true);
    assert_eq!(tool["added"], 1);
    assert_eq!(tool["removed"], 1);
    assert_eq!(tool["exitCode"], 2);
    assert_eq!(tool["endedAt"], 20.5);
    assert_eq!(back["segments"][0]["kind"], "reasoning");
    assert_eq!(back["segments"][0]["id"], "r1");
    assert_eq!(back["segments"][0]["elapsedMs"], 1200.0);
    assert_eq!(back["segments"][1]["thumbs"][0], "data:image/png;base64,AA");
    assert_eq!(back["fusion"], raw["fusion"]);
  }

  #[test]
  fn undoing_a_turn_speaks_the_renderers_json() {
    use serde_json::json;
    let turn: TurnFiles = serde_json::from_value(json!({ "before": "a", "after": "b" })).unwrap();
    assert_eq!((turn.before.as_str(), turn.after.as_str(), turn.undone), ("a", "b", None));
    let start = json!({ "version": "a", "files": "mine" });
    assert_eq!(serde_json::to_value(serde_json::from_value::<AppSnapshot>(start.clone()).unwrap()).unwrap(), start);

    let saved = SavedTurn { commit: Some("b".into()), undoable: true, error: None };
    assert_eq!(serde_json::to_value(saved).unwrap(), json!({ "commit": "b", "undoable": true }));
    let undone = UndoneTurn {
      ok: true,
      changed_since: true,
      after: Some("b".into()),
      undone: Some("c".into()),
      packages_changed: true,
      error: Some("why".into()),
    };
    assert_eq!(
      serde_json::to_value(undone).unwrap(),
      json!({ "ok": true, "changedSince": true, "after": "b", "undone": "c", "packagesChanged": true, "error": "why" })
    );
    assert_eq!(serde_json::to_value(UndoneTurn { ok: true, ..Default::default() }).unwrap(), json!({ "ok": true }));
  }

  #[test]
  fn unknown_segment_kind_does_not_drop_the_transcript() {
    let raw = r#"[{"id":"a1","role":"assistant","text":"hi","segments":[
      {"kind":"text","text":"hi"},{"kind":"fromTheFuture","payload":{"x":1}}]}]"#;
    let msgs: Vec<ChatMessage> = serde_json::from_str(raw).unwrap();
    let segments = msgs[0].segments.as_ref().unwrap();
    assert!(matches!(segments[0], ChatSegment::Text { .. }));
    assert!(matches!(segments[1], ChatSegment::Unknown));
  }

  #[test]
  fn streamed_tool_output_reasoning_and_rich_tool_end_serialize() {
    let out = serde_json::to_value(ChatEvent::ToolOutput { id: "t1".into(), text: "line\n".into() }).unwrap();
    assert_eq!(out["type"], "tool-output");
    assert_eq!(out["text"], "line\n");
    let reasoning = serde_json::to_value(ChatEvent::Reasoning { id: "r1".into(), text: "Hm".into() }).unwrap();
    assert_eq!(reasoning["type"], "reasoning");
    assert_eq!(reasoning["id"], "r1");
    let end = serde_json::to_value(ChatEvent::ToolEnd {
      id: "t1".into(),
      state: ChatToolState::Success,
      output: None,
      diff: Some("@@".into()),
      diff_truncated: Some(false),
      added: Some(3),
      removed: None,
      exit_code: Some(0),
    })
    .unwrap();
    assert_eq!(end["type"], "tool-end");
    assert_eq!(end["diff"], "@@");
    assert_eq!(end["diffTruncated"], false);
    assert_eq!(end["added"], 3);
    assert_eq!(end["exitCode"], 0);
    assert!(end.get("removed").is_none());
    assert!(end.get("output").is_none());
  }
}

/* -------------------------------- terminal -------------------------------- */
// The project terminal (services/terminal): shells in pseudoterminals, started
// in a project's folder.

/// A shell a terminal can run.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TerminalShell {
  /// `pwsh`, `powershell`, `cmd`, `git-bash`, or a Unix shell's name (`zsh`).
  pub id: String,
  /// As the shell picker lists it: "PowerShell", "Command Prompt", "zsh".
  pub name: String,
  /// Its executable.
  pub path: String,
  /// What a new terminal runs unless another is chosen.
  pub default: bool,
}

/// A terminal that started.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TerminalInfo {
  pub id: String,
  pub shell_id: String,
  pub shell_name: String,
  /// The folder it started in: the project's.
  pub cwd: String,
  pub pid: Option<u32>,
  /// Windows' build number, which decides how xterm.js treats ConPTY; `None` elsewhere.
  pub windows_build: Option<u32>,
}

/// What a terminal streams to the renderer on its channel.
#[derive(Serialize, Clone, Debug)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum TerminalEvent {
  /// What the shell printed, terminal escapes and all.
  Output { data: String },
  /// The shell ended, after its last output; `code` when the OS reported one.
  Exit { code: Option<u32> },
}

/* ----------------------------- local backend ----------------------------- */
// Each personal project's whole Rayfin backend runs on this computer under
// rayfin-local (services/local_backend). These mirror its host contract
// (contract 1: `serve --json` events, the control API and the CLI's JSON) and
// `src/shared/ipc.ts`. rayfin-local may add fields: unknown ones are ignored,
// missing ones default.

/// Text that may arrive as a string or a number, such as ids and timestamps.
fn de_opt_text<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<Option<String>, D::Error> {
  Ok(match serde_json::Value::deserialize(deserializer)? {
    serde_json::Value::Null => None,
    serde_json::Value::String(text) => Some(text),
    other => Some(other.to_string()),
  })
}

fn de_text<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<String, D::Error> {
  Ok(de_opt_text(deserializer)?.unwrap_or_default())
}

/// Where a project's local backend is in its lifecycle.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum LocalBackendState {
  #[default]
  Stopped,
  Starting,
  Running,
  Restarting,
  Error,
}

/// How to start a project's local backend.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct LocalStartOptions {
  /// Apply a schema change that loses data (`--force-schema`), for this start only.
  pub force_schema: bool,
  /// Start from an empty database (`--reset`), for this start only.
  pub reset: bool,
  /// Who the app signs in as: `developer`, `none` or `user:<username>`
  /// (`--sign-in-as`). Restarts keep it.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub sign_in_as: Option<String>,
  /// How `serve` runs the app. Only Fabricator sets it (installed apps), never
  /// the renderer. Restarts keep it.
  #[serde(skip)]
  pub serve: ServeMode,
}

/// How rayfin-local serves an app installed from a `.rayfin` file: its build,
/// from the backend's origin, on a port that stays the same.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ServeMode {
  /// `--static`: build the app and serve it from the backend, without Vite.
  pub static_build: bool,
  /// `--reuse-build`: with `static_build`, serve the build already there.
  pub reuse_build: bool,
  /// `--port`.
  pub port: Option<u16>,
}

/// The Rayfin SDK an app uses, and whether rayfin-local implements it.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LocalSdk {
  /// `None` when the packages aren't installed.
  pub version: Option<String>,
  pub supported: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LocalDataFeature {
  pub enabled: bool,
  pub entities: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LocalFunctionsFeature {
  pub enabled: bool,
  pub names: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LocalStorageFeature {
  pub enabled: bool,
  pub folders: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LocalAuthFeature {
  pub enabled: bool,
  /// The local Fabric sign-in page.
  pub fabric: bool,
  /// Username and password sign-in.
  pub password: bool,
}

/// A connector the app declares.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LocalConnector {
  pub name: String,
  #[serde(rename = "type")]
  pub kind: String,
  /// `false` for connector types that run only on Fabric (rayfin-local answers 501).
  pub supported: bool,
}

/// What the running app offers.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LocalFeatures {
  pub data: LocalDataFeature,
  pub functions: LocalFunctionsFeature,
  pub storage: LocalStorageFeature,
  pub auth: LocalAuthFeature,
  pub connectors: Vec<LocalConnector>,
}

/// Everything started (the `ready` event): where the app and its backend answer.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LocalReady {
  /// The app's own dev server; `None` without a frontend.
  pub app_url: Option<String>,
  pub api_url: String,
  /// The local Fabric host that embeds the app; `None` when the app has no Fabric sign-in.
  pub embed_url: Option<String>,
  pub portal_url: Option<String>,
  pub data_dir: Option<String>,
  /// `{"kind": "developer" | "user" | "none", …}`.
  pub sign_in_as: Option<serde_json::Value>,
  pub sdk: Option<LocalSdk>,
  pub features: LocalFeatures,
  pub time: Option<String>,
}

/// The app model was analyzed (the `analysis` event).
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LocalAnalysis {
  pub ok: bool,
  pub sdk: Option<LocalSdk>,
  pub entities: Vec<String>,
  pub storage_folders: Vec<String>,
  pub message: Option<String>,
  pub time: Option<String>,
}

/// The database was brought up to date with the model, or wasn't (the `schema` event).
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LocalSchema {
  /// `unchanged` | `applied` | `refused` | `failed`.
  pub result: String,
  pub changes: Vec<String>,
  /// `refused`: the data the change would lose. `applied` with `forceSchema`: the data it dropped.
  pub losses: Vec<String>,
  pub message: Option<String>,
  /// A change made while serving.
  pub live: bool,
  pub time: Option<String>,
}

/// The functions' build (the `functions` event).
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LocalFunctions {
  /// `building` | `ready` | `failed` | `off`.
  pub state: String,
  pub names: Vec<String>,
  pub errors: Vec<String>,
  pub message: Option<String>,
  /// Why the functions' generated types (`src/types.ts` with `AppFunctionsSchema`, and
  /// `src/secrets.generated.ts`) couldn't be regenerated; `None` while they're current.
  pub types_error: Option<String>,
  pub time: Option<String>,
}

/// The app's Vite dev server (the `vite` event).
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LocalVite {
  /// `ready` | `exited` | `restarting` | `failed`.
  pub state: String,
  pub url: Option<String>,
  pub version: Option<String>,
  pub message: Option<String>,
  pub time: Option<String>,
}

/// `rayfin.yml`, `rayfin-local.toml` or a secret's value changed while serving.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LocalConfigChanged {
  pub applied: bool,
  pub restart_required: bool,
  pub what: Vec<String>,
  pub message: Option<String>,
  pub time: Option<String>,
}

/// A warning or an error: from rayfin-local (its `warning` and `error` events)
/// or from Fabricator (`binary-missing`, `binary-too-old`, `binary-incompatible`,
/// `binary-blocked`, `binary-failed`, `spawn-failed`, `exited`, `crashed`).
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LocalProblem {
  /// Stable: act on it. `message` and `hint` are for people.
  pub code: String,
  pub message: String,
  pub hint: Option<String>,
  /// The backend stops after a fatal error.
  pub fatal: bool,
  /// The code's structured data, such as `{pid, appUrl, apiUrl}` for `already-serving`.
  pub details: Option<serde_json::Value>,
  pub time: Option<String>,
}

/// How a run ended (the `stopped` event).
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LocalStopped {
  /// `stdin-closed` | `signal` | `error` | `backend-exited`.
  pub reason: String,
  pub exit_code: Option<i32>,
  pub time: Option<String>,
}

/// A project's local backend: its state and the latest it reported (`local:state`).
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LocalStatus {
  pub project_id: String,
  pub state: LocalBackendState,
  /// Grows with every change, so a client keeps the newest snapshot.
  pub revision: u64,
  /// While starting: the last startup step (`starting`, `analysis`, `schema`, `functions`, `vite`).
  pub phase: Option<String>,
  /// The `rayfin-local serve` process.
  pub pid: Option<u32>,
  /// rayfin-local's version.
  pub version: Option<String>,
  /// The project folder rayfin-local serves.
  pub project_root: Option<String>,
  /// The sign-in identity restarts keep (`developer`, `none` or `user:<username>`).
  pub sign_in_as: Option<String>,
  pub ready: Option<LocalReady>,
  pub analysis: Option<LocalAnalysis>,
  pub schema: Option<LocalSchema>,
  pub functions: Option<LocalFunctions>,
  pub vite: Option<LocalVite>,
  pub config: Option<LocalConfigChanged>,
  /// This run's warnings, oldest first.
  pub warnings: Vec<LocalProblem>,
  /// Set by Fabricator: the app's Rayfin SDK, which rayfin-local doesn't
  /// implement (`sdk-unsupported`), is of a newer line than the one it does.
  /// It runs the app anyway, as rayfin-local does; some things may not work.
  pub newer_sdk: bool,
  /// The last error. With `state: error`, why the backend isn't running.
  pub error: Option<LocalProblem>,
  pub stopped: Option<LocalStopped>,
  /// Unexpected exits in the last two minutes.
  pub crashes: u32,
  pub started_at: Option<String>,
  pub updated_at: Option<String>,
}

/// One line of a project's local backend output (`local:log`).
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LocalLogEvent {
  pub project_id: String,
  /// Grows with every line of the project, to merge a fetched tail with live lines.
  pub seq: u64,
  /// `vite`, `functions`, `build`, `rayfin-local`, `stderr`, `stdout` or `fabricator`.
  pub source: String,
  /// `debug` | `info` | `warn` | `error`.
  pub level: String,
  pub line: String,
  pub time: String,
}

/// A local user of the app.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LocalUser {
  #[serde(deserialize_with = "de_text")]
  pub id: String,
  pub username: String,
  /// `None` when the username isn't an email address.
  pub email: Option<String>,
  #[serde(deserialize_with = "de_opt_text")]
  pub created_at: Option<String>,
  /// How the user can sign in: `password`, `entra`.
  pub sign_in: Vec<String>,
  /// The developer's own account.
  pub developer: bool,
}

/// Who the app signs in as automatically.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LocalIdentity {
  /// `developer` | `user` | `none`.
  pub kind: String,
  /// The user it signs in as (`developer`: `None` until first used).
  pub user: Option<LocalUser>,
}

/// A new sign-in identity: `{kind: "developer"}`, `{kind: "user", user, create}` or `{kind: "none"}`.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LocalIdentityRequest {
  pub kind: String,
  /// With `user`: a username or id.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub user: Option<String>,
  /// With `user`: create the user when it's missing.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub create: Option<bool>,
}

/// An entity and how many rows it holds locally.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LocalEntity {
  pub name: String,
  pub rows: u64,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LocalColumn {
  pub name: String,
  #[serde(rename = "type")]
  pub kind: String,
  /// Part of the primary key.
  pub key: bool,
}

/// A page of an entity's rows, regardless of permissions.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LocalRows {
  pub columns: Vec<LocalColumn>,
  pub rows: Vec<serde_json::Value>,
  pub total: u64,
}

/// A storage folder and the files stored in it locally: one the app declares,
/// or one that only stored files still name.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LocalStorageFolder {
  pub name: String,
  /// Its `@blob` class's name; `None` when the app no longer declares the folder.
  pub display_name: Option<String>,
  pub files: u64,
  /// The size of its files together.
  pub bytes: u64,
}

/// A stored file, regardless of its folder's rules.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LocalFile {
  pub id: String,
  /// Its path in the folder, such as `team/2024/scan.pdf`.
  pub path: String,
  pub name: String,
  pub size: u64,
  pub content_type: String,
  /// The local user who first uploaded it; `None` for anonymous uploads.
  pub owner_id: Option<String>,
  pub created_at: Option<String>,
  pub updated_at: Option<String>,
  /// The app's own fields of the file.
  pub fields: serde_json::Value,
}

/// A page of a storage folder's files, in path order.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LocalFiles {
  pub files: Vec<LocalFile>,
  pub total: u64,
}

/// What reading `rayfin.yml`, the entities and the secrets again did.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LocalReloadResult {
  pub schema: Option<LocalSchema>,
  pub config: Option<LocalConfigChanged>,
}

/// Something wrong with the project's seed data (`rayfin/seed`), and where.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LocalSeedProblem {
  /// From the project root, such as `rayfin/seed/data/Todo.csv`.
  pub file: String,
  /// A JSON array's item (from 1), or a CSV file's line; `None` for the whole file.
  pub row: Option<u64>,
  /// The field at fault.
  pub field: Option<String>,
  pub message: String,
}

/// An entity's rows in the seed data.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LocalSeedEntity {
  pub name: String,
  /// The file, from the project root (`GET /seed` only).
  #[serde(skip_serializing_if = "Option::is_none")]
  pub file: Option<String>,
  pub rows: u64,
}

/// A storage folder's files in the seed data.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LocalSeedFolder {
  pub folder: String,
  pub files: u64,
  /// Their size together (`GET /seed` only).
  #[serde(skip_serializing_if = "Option::is_none")]
  pub bytes: Option<u64>,
}

/// The project's seed data, checked without loading it.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LocalSeed {
  /// `rayfin/seed` holds seed data.
  pub exists: bool,
  pub entities: Vec<LocalSeedEntity>,
  pub storage: Vec<LocalSeedFolder>,
  /// The user placeholders it uses, such as `$developer`.
  pub users: Vec<String>,
  pub problems: Vec<LocalSeedProblem>,
}

/// What loading the seed data did, or would do in a dry run: what it stored,
/// or the problems that kept it from changing anything.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LocalSeedLoad {
  /// It loaded (or would): no problems.
  pub ok: bool,
  pub dry_run: bool,
  pub entities: Vec<LocalSeedEntity>,
  pub storage: Vec<LocalSeedFolder>,
  pub problems: Vec<LocalSeedProblem>,
}

/// What saving the local data as seed data wrote to `rayfin/seed`.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LocalSeedSaved {
  pub entities: u64,
  pub rows: u64,
  pub files: u64,
  /// The stored files left out, each as `<folder>/<path>: <why>`: their paths
  /// can't be file paths everywhere, or loading would skip them.
  pub skipped: Vec<String>,
}

/// Where a secret's local value comes from (never the value).
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LocalSecret {
  pub name: String,
  /// Listed under `secrets:` in `rayfin.yml`.
  pub declared: bool,
  pub description: Option<String>,
  /// `env` | `local` (`.rayfin-local/secrets.json`) | `settings` (`local.settings.json`) | `none`.
  pub source: String,
}

/// Why a local backend command failed. `code` is stable: the control API's
/// own codes, or `not-running`, `project-not-found`, `invalid`, `unreachable`,
/// `timeout`, `unauthorized`, `not-rayfin-local`, `cli-failed`, `save-failed`
/// and the binary codes of [`LocalProblem`].
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LocalCommandError {
  pub code: String,
  pub message: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub hint: Option<String>,
  /// The HTTP status the control API answered with.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub status: Option<u16>,
}

impl std::fmt::Display for LocalCommandError {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    match &self.hint {
      Some(hint) => write!(f, "{} {hint}", self.message),
      None => f.write_str(&self.message),
    }
  }
}

/* ----------------------------- training data ----------------------------- */

/// What the Collect training data experiment has recorded (Settings → Training
/// data).
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TrainingSummary {
  /// Turns that can become examples.
  pub turns: u32,
  /// Earlier turns kept only as the history later turns saw.
  pub context_turns: u32,
  /// Turns by the model that answered, most first. A turn more than one model
  /// answered (on Auto) counts for each.
  pub models: Vec<TrainingModelStats>,
  /// The recordings' size on disk.
  pub bytes: u64,
  /// The folder they're kept in.
  pub folder: String,
  /// When the last turn was recorded (RFC 3339).
  #[serde(skip_serializing_if = "Option::is_none")]
  pub last_recorded_at: Option<String>,
}

/// One model's recorded turns.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TrainingModelStats {
  pub model: String,
  pub turns: u32,
  /// Turns that finished, with no error, stop or time-out.
  pub finished: u32,
  pub good: u32,
  pub bad: u32,
  /// Tokens its turns read and wrote, as their usage reported them.
  pub tokens: u64,
  /// It runs on a server the user runs (Ollama, an OpenAI-compatible server).
  pub local: bool,
}

/// The model a dataset is for.
#[derive(Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct TrainingStudent {
  pub id: String,
  pub name: String,
}

/// What to put in an exported dataset.
#[derive(Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct TrainingExportOptions {
  /// The folder the dataset's own folder goes in.
  pub folder: String,
  /// The models whose turns become examples.
  pub teachers: Vec<String>,
  /// The model being fine-tuned, when one is picked.
  pub student: Option<TrainingStudent>,
  /// Only turns rated good; else every finished turn not rated bad.
  pub only_good: bool,
  /// Include the teacher's reasoning summaries.
  pub reasoning: bool,
  /// Earlier messages from the chat: `none`, `brief` (requests and replies)
  /// or `full`.
  pub history: String,
  /// Mask secrets, email addresses and the home folder.
  pub mask: bool,
  pub skip_work_iq: bool,
  pub skip_images: bool,
  /// The share of chats held out for evaluation, in percent (at most 50).
  pub eval_percent: u32,
  /// The longest example, in estimated tokens; 0 is no limit.
  pub max_tokens: u64,
}

impl Default for TrainingExportOptions {
  fn default() -> Self {
    TrainingExportOptions {
      folder: String::new(),
      teachers: Vec::new(),
      student: None,
      only_good: false,
      reasoning: true,
      history: "brief".to_string(),
      mask: true,
      skip_work_iq: true,
      skip_images: true,
      eval_percent: 10,
      max_tokens: 128_000,
    }
  }
}

/// Turns an export left out for one reason.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TrainingSkip {
  /// `notTeacher`, `notFinished`, `ratedBad`, `notRatedGood`, `workIq`,
  /// `images`, `unreadable`, `noTools`, `studentTools`, `empty` or `tooLong`.
  pub reason: String,
  pub count: u32,
}

/// What an export wrote.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TrainingExportResult {
  /// The dataset's folder.
  pub folder: String,
  pub train: u32,
  pub eval: u32,
  /// Estimated tokens across the examples.
  pub tokens: u64,
  pub skipped: Vec<TrainingSkip>,
  /// The student's tools were known, so examples calling others were left out.
  pub student_tools_checked: bool,
}

/// How exporting a dataset is going.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TrainingExportProgress {
  /// Recorded turns looked at so far, of `total`.
  pub done: u32,
  pub total: u32,
}

/// How adding earlier chats is going.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TrainingBackfillProgress {
  /// Saved sessions looked at so far, of `total`.
  pub scanned: u32,
  pub total: u32,
  /// Turns added so far.
  pub turns: u32,
}

/// What adding earlier chats did.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TrainingBackfillResult {
  /// Chats that had turns to add.
  pub chats: u32,
  /// Turns added.
  pub turns: u32,
  /// Turns that were already recorded.
  pub known: u32,
  pub cancelled: bool,
}

/// A Microsoft Foundry resource (or an Azure OpenAI one) the Azure CLI's
/// account can see, for Add data and AI.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct FoundryResource {
  /// Its Azure resource id.
  pub id: String,
  pub name: String,
  /// `AIServices` (Microsoft Foundry) or `OpenAI` (Azure OpenAI).
  pub kind: String,
  pub location: String,
  pub subscription_id: String,
  pub resource_group: String,
  /// The OpenAI-compatible base its models answer on, such as
  /// `https://contoso.openai.azure.com/`.
  pub endpoint: String,
  /// The resource takes API keys (`disableLocalAuth` isn't set).
  pub keys_allowed: bool,
  /// Under a scope the signed-in account has a role on itself: listed first.
  pub yours: bool,
}

/// The Foundry resources the Azure CLI's account can see (never throws).
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct FoundryResourcesResult {
  pub ok: bool,
  pub az_installed: bool,
  /// The Azure CLI isn't signed in, or its sign-in expired.
  pub needs_login: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  /// The Azure CLI account the list is for.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub user: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub tenant: Option<String>,
  /// Yours first, then by name.
  pub resources: Vec<FoundryResource>,
  /// Epoch ms the list was read.
  pub read_at: f64,
}

/// A model deployed on a Foundry resource.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct FoundryDeployment {
  /// The deployment's name: what a call passes as `model`.
  pub name: String,
  /// The model it runs, such as `gpt-5.4-mini`.
  pub model: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub version: Option<String>,
  /// Who makes the model, as Foundry says (`OpenAI`, `Microsoft`, `Meta`…).
  #[serde(skip_serializing_if = "Option::is_none")]
  pub format: Option<String>,
  /// How it's deployed, such as `GlobalStandard`.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub sku: Option<String>,
  /// Its token rate limit, per minute.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub tokens_per_minute: Option<u64>,
  /// The capabilities it has (`chatCompletion`, `responses`, `embeddings`…), sorted.
  pub capabilities: Vec<String>,
  /// Its `provisioningState`, such as `Succeeded`.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub state: Option<String>,
  /// Who created it, as Azure records it.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub created_by: Option<String>,
}

/// A Foundry resource's model deployments (never throws).
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct FoundryDeploymentsResult {
  pub ok: bool,
  pub needs_login: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  pub deployments: Vec<FoundryDeployment>,
}

/// What the Azure CLI's account may do with a Foundry resource.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct FoundryAccess {
  pub ok: bool,
  pub needs_login: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  /// Its roles let it call the resource's models.
  pub can_call: bool,
  /// It can assign roles on the resource, so Fabricator can give it one.
  pub can_grant: bool,
  /// It can read the resource's keys, and the resource takes them.
  pub can_use_key: bool,
  /// The role that lets it call the models, which Grant me access assigns.
  pub role: String,
}

/// The outcome of giving the Azure CLI's account the role that calls a resource's models.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct FoundryGrantResult {
  pub ok: bool,
  pub needs_login: bool,
  /// It had the role already.
  pub already: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
}

/// A test call to a model, from Add data and AI's Try it.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct FoundryTryRequest {
  pub resource_id: String,
  pub deployment: String,
  pub prompt: String,
  /// `chat` or `embeddings`.
  pub kind: String,
  /// Who makes the model ([`FoundryDeployment::format`]), which shapes the request.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub format: Option<String>,
  /// Call with the resource's key rather than the Azure CLI's sign-in.
  pub key: bool,
}

/// How a test call went.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct FoundryTryResult {
  pub ok: bool,
  /// A chat model's answer.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub text: Option<String>,
  /// An embeddings model's vector size.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub dimensions: Option<u32>,
  /// How long the call took.
  pub ms: f64,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub prompt_tokens: Option<u64>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub completion_tokens: Option<u64>,
  /// What went wrong: `access`, `signIn`, `notFound`, `rateLimited`, `filtered`,
  /// `keysOff` or `other`.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub problem: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  /// Seconds to wait before trying again, when Azure says.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub retry_after: Option<u64>,
}

/// The outcome of storing a Foundry resource's key as one of the app's secrets.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct FoundryKeyResult {
  pub ok: bool,
  /// The secret's name, which the app's functions read as `ctx.Secrets.<name>`.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub secret: Option<String>,
  /// The key is the secret's value on this computer.
  pub local: bool,
  /// The key is the secret's value on the published app.
  pub published: bool,
  /// Why the published app's value wasn't set, when it was tried.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub published_error: Option<String>,
  pub needs_login: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
}
