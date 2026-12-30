mod backend;
mod channels;
mod cli;
mod collab;
mod config;
mod cron;
mod daemon;
mod device_id;
mod documents_search;
mod download_progress;
mod error;
mod history;
mod http;
// Knowledge vault handlers live at crate root so `http::knowledge_inbox` (and
// integration-test crate roots that paste `crate_modules`) can reach them
// without pulling the full `daemon::server` tree.
#[path = "daemon/server/documents.rs"]
mod documents;
mod git_install;
#[path = "daemon/server/knowledge.rs"]
mod knowledge;
#[path = "daemon/server/memory.rs"]
mod memory;
mod logging;
mod mcp_probe;
mod mqtt;
mod node_install;
mod onboarding;
mod pi_install;
mod process_util;
mod proto;
mod provider_config;
mod route_probe;
mod runtime;
mod self_update;
mod service;
mod sync;
mod team_link;
mod team_shared_env;
mod teamclu;
mod telemetry;
#[cfg(test)]
mod test_brand_env;
mod tools_install;
#[cfg(test)]
mod workspace_meta_gate;

use cli::{Cli, Commands, TestClientAction};

fn main() -> anyhow::Result<()> {
    let args = cli::app::normalize_app_args(std::env::args().collect());
    let parsed = <Cli as clap::CommandFactory>::command()
        .mut_subcommand("app", cli::app::compact_help)
        .mut_subcommand("cron", cli::app::compact_help)
        .mut_subcommand("skill", cli::app::compact_help)
        .mut_subcommand("role", cli::app::compact_help)
        .mut_subcommand("session", cli::app::compact_help)
        .mut_subcommand("member", cli::app::compact_help)
        .mut_subcommand("workspace", cli::app::compact_help)
        .mut_subcommand("knowledge", cli::app::compact_help)
        .mut_subcommand("channel", cli::app::compact_help)
        .mut_subcommand("config", cli::app::compact_help)
        .mut_subcommand("team", cli::app::compact_help)
        .mut_subcommand("info", cli::app::compact_help)
        .mut_subcommand("logs", cli::app::compact_help)
        .mut_subcommand("restart", cli::app::compact_help)
        .mut_subcommand("mqtt", cli::app::compact_help)
        .mut_subcommand("provider", cli::app::compact_help)
        .mut_subcommand("tools", cli::app::compact_help)
        .mut_subcommand("mcp", cli::app::compact_help)
        .mut_subcommand("system-prompt", cli::app::compact_help)
        .try_get_matches_from(&args)
        .and_then(|m| <Cli as clap::FromArgMatches>::from_arg_matches(&m));
    let cli = match parsed {
        Ok(cli) => cli,
        Err(e) => cli::app::exit_on_parse_error(e, &args),
    };

    match cli.command {
        Commands::Setup { print_only } => {
            cli::setup::run(print_only)?;
        }
        Commands::Init { join_url } => {
            // A CLI-first machine must not have its freshly written config
            // eaten later: the v1 purge deletes root `daemon.toml`, and the v2
            // file init writes sits at the same path. Running the purge (and
            // its marker) here, before anything is written, closes that
            // window. Skipped when a daemon holds the lock — a running v2
            // daemon already purged at its own boot.
            if let Ok(_lock) = cli::process::acquire_daemon_lock_at(
                &config::DaemonConfig::lock_path(),
                std::time::Duration::ZERO,
            ) {
                config::layout::purge_v1_layout();
                config::layout::ensure();
                config::layout::scrub_team_state_credentials();
            }
            let url = match join_url {
                Some(u) => u,
                None => prompt_for_invite_url()?,
            };
            let rt = tokio::runtime::Runtime::new()?;
            let outcome = rt.block_on(onboarding::init::run(&url, None))?;
            println!(
                "\n✓ Daemon onboarded.\n  actor_id      = {}\n  team_id       = {}\n  display_name  = {}\n  backend.toml  = {}\n\nNext: `amuxd start`",
                outcome.actor_id,
                outcome.team_id,
                outcome.display_name,
                outcome.config_path.display()
            );
        }
        Commands::Manage => {
            cli::manage::run()?;
        }
        Commands::Clear { force } => {
            cli::clear::run(force)?;
        }
        Commands::Team(args) => {
            let code = cli::team_secrets::run(args)?;
            if code != 0 {
                std::process::exit(code);
            }
        }
        Commands::Start {
            daemonize: _,
            config,
        } => {
            let config_path = config.unwrap_or_else(config::DaemonConfig::default_path);

            // Tracing goes to `logs/amuxd.log`, size-capped, no matter how the
            // daemon was launched — managed spawn, launchd, or a terminal. The
            // stdout/stderr redirects the launchers keep pointing at this
            // directory only catch what tracing cannot (panics, child output),
            // so they stay small instead of growing without bound. A terminal
            // additionally gets the log on stdout.
            let (log_max_bytes, log_keep) = logging::settings_from(&config_path);
            let file_log = logging::RotatingLog::new(
                config::layout::logs_dir().join("amuxd.log"),
                log_max_bytes,
                log_keep,
            );
            // Before the subscriber, so the panic hook and the `error!` layer
            // below report from the first line on. Held for the whole run:
            // dropping it flushes what is still queued.
            let _sentry_guard = telemetry::init();
            {
                use std::io::IsTerminal;
                use tracing_subscriber::layer::SubscriberExt;
                use tracing_subscriber::util::SubscriberInitExt;
                let registry = tracing_subscriber::registry()
                    .with(
                        tracing_subscriber::EnvFilter::from_default_env()
                            .add_directive("amuxd=info".parse().unwrap())
                            // Without its own directive the gateway crate matches
                            // nothing and every warn! it emits — inbound attachment
                            // failures included — is discarded before it reaches a file.
                            .add_directive("teamclu_gateway=info".parse().unwrap())
                            // Child-process output is emitted under its own target
                            // (`warn!(target: "pi_rpc", ...)`), which matches none
                            // of the directives above — and `from_default_env`
                            // defaults to ERROR, so every one of these lines was
                            // dropped in a packaged build. They are the ONLY record
                            // of why a runtime child died: a pi host that fails to
                            // boot writes its stack to stderr and nothing at all to
                            // stdout.
                            .add_directive("pi_rpc=info".parse().unwrap()),
                    )
                    .with(
                        tracing_subscriber::fmt::layer()
                            .with_ansi(false)
                            .with_writer(file_log),
                    )
                    // No-op when telemetry is off (no client bound).
                    .with(telemetry::tracing_layer());
                if std::io::stdout().is_terminal() {
                    registry.with(tracing_subscriber::fmt::layer()).init();
                } else {
                    registry.init();
                }
            }

            // The lock comes first because the two calls under it rewrite the
            // home directory, and `purge_v1_layout` in particular deletes the
            // root `daemon.toml` — the v1 config sits at the exact path the v2
            // one does, so the purge has to happen before anything loads it or
            // it would delete a config that had just been bootstrapped.
            let _daemon_lock = cli::process::acquire_daemon_lock()?;
            // First, before anything else can fail: a self-updated binary that
            // never stays up is swapped back for the one it replaced.
            if let self_update::BootCheck::RolledBack {
                failed,
                restored,
                binary,
            } = self_update::on_boot()
            {
                tracing::error!(%failed, %restored, "amuxd {failed} never stayed up after an update; restored {restored}");
                if self_update::restart_mode() == self_update::RestartMode::SpawnSuccessor {
                    if let Err(e) = self_update::spawn_successor(&binary) {
                        tracing::warn!(error = %format!("{e:#}"), "start the restored amuxd");
                    }
                }
                anyhow::bail!(
                    "amuxd {failed} never stayed up after an update; restored {restored}"
                );
            }
            config::layout::purge_v1_layout();
            config::layout::ensure();
            config::layout::scrub_team_state_credentials();
            // Inherent skills are device-global. Seed the complete pack once at
            // boot (watchers are not up yet). prepare_workspace runs the same
            // function as a safety net; unchanged `.metadata` is not rewritten.
            runtime::supervisor::ensure_inherent_skills();
            // App checkouts moved out of `state/` and into `teams/<id>/apps`.
            // Done here, at boot, and never from the path accessor: the deploy
            // pipeline builds whatever sits at the new path, so a checkout left
            // behind would keep shipping the seed template.
            http::apps::migrate_legacy_apps_root();
            // Existing checkouts predate the `git-ssh` shim (and an upgrade can
            // move the amuxd it names), so stamp them all here — otherwise an
            // agent's `git push` keeps failing until that app's next deploy.
            http::apps::refresh_app_ssh_commands();
            cli::process::write_pidfile()?;
            let _pid_guard = PidfileGuard;
            // Absent config bootstraps rather than failing: a fresh install must
            // be able to start and serve the setup UI that configures it.
            let mut daemon_config = config::DaemonConfig::load_or_bootstrap(&config_path)?;
            // The team half (channels / team_share / local_agent) lives in
            // teams/<id>/state/team.toml; daemon.toml only points there. An
            // unreadable team.toml must not stop the daemon booting (the HTTP
            // control plane is how the operator fixes it), so warn and run on
            // defaults — the file is left untouched for repair.
            if let Err(e) = config::team_config::hydrate(&mut daemon_config) {
                tracing::warn!(error = %e, "team.toml unreadable; running with default team config");
            }
            if daemon_config
                .agents
                .pi
                .as_ref()
                .and_then(|pi| pi.binary.as_deref())
                .is_some_and(|b| !b.trim().is_empty())
            {
                tracing::warn!(
                    "[agents.pi] binary is ignored since #1250: amuxd runs its own pi package; use `package_root` (and `node`) for a developer override"
                );
            }

            let rt = tokio::runtime::Runtime::new()?;
            rt.block_on(async {
                let server = daemon::DaemonServer::new(daemon_config, &config_path).await?;
                // run() owns the shutdown signal so it can gracefully tear
                // down channels (consuming `ChannelManager::shutdown(self)`)
                // before returning. Dropping the run() future mid-loop via
                // an external select would skip that teardown.
                server.run(shutdown_signal()).await
            })?;
        }
        Commands::InstallService => {
            cli::service::install()?;
        }
        Commands::UninstallService => {
            cli::service::uninstall()?;
        }
        Commands::Update {
            check,
            force,
            no_restart,
        } => {
            cli::update::run(check, force, no_restart)?;
        }
        Commands::Stop => {
            cli::process::run_stop()?;
        }
        Commands::Status(args) => {
            let code = cli::ops::run_status(args)?;
            if code != 0 {
                std::process::exit(code);
            }
        }
        Commands::Info(args) => {
            let code = cli::ops::run_info(args)?;
            if code != 0 {
                std::process::exit(code);
            }
        }
        Commands::Logs(args) => {
            let code = cli::ops::run_logs(args)?;
            if code != 0 {
                std::process::exit(code);
            }
        }
        Commands::Restart(args) => {
            let code = cli::ops::run_restart(args)?;
            if code != 0 {
                std::process::exit(code);
            }
        }
        Commands::Mqtt(args) => {
            let code = cli::ops::run_mqtt(args)?;
            if code != 0 {
                std::process::exit(code);
            }
        }
        Commands::App(args) => {
            let code = cli::app::run(args)?;
            if code != 0 {
                std::process::exit(code);
            }
        }
        Commands::Cron(args) => {
            let code = cli::cron::run(args)?;
            if code != 0 {
                std::process::exit(code);
            }
        }
        Commands::Role(args) => {
            let code = cli::role::run(args)?;
            if code != 0 {
                std::process::exit(code);
            }
        }
        Commands::Skill(args) => {
            let code = cli::skill::run(args)?;
            if code != 0 {
                std::process::exit(code);
            }
        }
        Commands::Approval(args) => {
            let code = cli::approval::run(args)?;
            if code != 0 {
                std::process::exit(code);
            }
        }
        Commands::Session(args) => {
            let code = cli::session::run(args)?;
            if code != 0 {
                std::process::exit(code);
            }
        }
        Commands::Member(args) => {
            let code = cli::member::run(args)?;
            if code != 0 {
                std::process::exit(code);
            }
        }
        Commands::Workspace(args) => {
            let code = cli::workspace::run(args)?;
            if code != 0 {
                std::process::exit(code);
            }
        }
        Commands::Knowledge(args) => {
            let code = cli::knowledge::run(args)?;
            if code != 0 {
                std::process::exit(code);
            }
        }
        Commands::InstallGit => git_install::run()?,
        Commands::Provider(args) => {
            let code = cli::provider::run(args)?;
            if code != 0 {
                std::process::exit(code);
            }
        }
        Commands::Tools(args) => {
            let code = cli::tools_cmd::run(args)?;
            if code != 0 {
                std::process::exit(code);
            }
        }
        Commands::Mcp(args) => {
            let code = cli::mcp::run(args)?;
            if code != 0 {
                std::process::exit(code);
            }
        }
        Commands::SystemPrompt(args) => {
            let code = cli::system_prompt::run(args)?;
            if code != 0 {
                std::process::exit(code);
            }
        }
        Commands::Doctor => {
            cli::doctor::run()?;
        }
        Commands::InstallPi { force } => {
            pi_install::run_install(force)?;
        }
        Commands::Channel(args) => {
            let code = cli::channel::run(args)?;
            if code != 0 {
                std::process::exit(code);
            }
        }
        Commands::Config(args) => {
            let path = config::DaemonConfig::default_path();
            let code = cli::config_cmd::run(args, &path)?;
            if code != 0 {
                std::process::exit(code);
            }
        }
        Commands::GitSsh(args) => {
            let sock = args
                .sock
                .clone()
                .unwrap_or_else(config::DaemonConfig::sock_path);
            // `exit` rather than returning: git reads ssh's exit code, and
            // anyhow's `?` would turn a clean "no credential" into a panic-ish
            // 1 that git reports as an unrelated failure.
            std::process::exit(cli::git_ssh::run(&sock, &args.app, &args.args));
        }
        Commands::GitCredential(args) => {
            let sock = args
                .sock
                .clone()
                .unwrap_or_else(config::DaemonConfig::sock_path);
            // stdout is git's to read, so nothing else may print there.
            let code = match args.app.as_deref().map(str::trim).filter(|a| !a.is_empty()) {
                Some(app) => cli::git_credential::run(&sock, app, &args.operation),
                None => cli::git_account::run(args.brand.as_deref(), &args.operation),
            };
            std::process::exit(code);
        }
        Commands::TestClient { config, action } => {
            tracing_subscriber::fmt()
                .with_env_filter(
                    tracing_subscriber::EnvFilter::from_default_env()
                        .add_directive("amuxd=info".parse().unwrap()),
                )
                .init();

            let config_path = config.unwrap_or_else(config::DaemonConfig::default_path);
            let daemon_config = config::DaemonConfig::load(&config_path)?;

            let rt = tokio::runtime::Runtime::new()?;
            rt.block_on(async {
                match action {
                    TestClientAction::Watch => cli::test_client::run_watch(daemon_config).await?,
                    TestClientAction::StartAgent { worktree, prompt } => {
                        cli::test_client::run_start_agent(daemon_config, &worktree, &prompt)
                            .await?;
                    }
                    TestClientAction::Announce { token } => {
                        cli::test_client::run_announce(daemon_config, &token).await?;
                    }
                    TestClientAction::E2e {
                        token,
                        worktree,
                        prompt,
                    } => {
                        cli::test_client::run_e2e(daemon_config, &token, &worktree, &prompt)
                            .await?;
                    }
                }
                Ok::<(), anyhow::Error>(())
            })?;
        }
    }

    Ok(())
}

/// RAII guard: removes the pidfile when the daemon's main scope exits
/// (either from a clean shutdown or a panic that unwinds main).
struct PidfileGuard;
impl Drop for PidfileGuard {
    fn drop(&mut self) {
        cli::process::remove_pidfile();
    }
}

#[cfg(unix)]
async fn shutdown_signal() {
    use tokio::signal::unix::{signal, SignalKind};
    let mut term = signal(SignalKind::terminate()).expect("install SIGTERM handler");
    let mut int = signal(SignalKind::interrupt()).expect("install SIGINT handler");
    tokio::select! {
        _ = term.recv() => {},
        _ = int.recv()  => {},
    }
}

/// Windows: Ctrl-C / console-close. Service-style stops arrive as the
/// `shutdown` control command instead (SockCommand::Shutdown in the run loop).
#[cfg(windows)]
async fn shutdown_signal() {
    let _ = tokio::signal::ctrl_c().await;
}

/// Print onboarding instructions and block on stdin for the deeplink the
/// user copies from the iOS app's Actors tab.
fn prompt_for_invite_url() -> anyhow::Result<String> {
    use std::io::{BufRead, Write};

    println!("amuxd onboarding — register this daemon as an agent on your TeamClu team.");
    println!();
    println!("  1. Install the AMUX iOS app and sign in.");
    println!("  2. Create a team (if you haven't already).");
    println!("  3. Open the Actors tab → tap the + icon in the top right.");
    println!("  4. Pick kind = Agent, set a display name, tap Confirm.");
    println!("  5. Copy the generated `teamclu://invite?...` deeplink.");
    println!();
    print!("Paste the deeplink here (or Ctrl-C to abort): ");
    std::io::stdout().flush()?;

    let stdin = std::io::stdin();
    let mut line = String::new();
    stdin.lock().read_line(&mut line)?;
    let trimmed: String = line.chars().filter(|c| !c.is_whitespace()).collect();
    if trimmed.is_empty() {
        anyhow::bail!("no deeplink provided");
    }
    Ok(trimmed)
}
