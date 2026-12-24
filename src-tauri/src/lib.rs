//! Agent Switcher - Unified local multi-account manager for Codex, Antigravity & WorkBuddy

pub mod api;
#[cfg(desktop)]
pub mod app_menu;
pub mod auth;
pub mod auto_warmup;
pub mod commands;
pub mod copilot;
pub mod cursor;
pub mod local_token_usage;
pub mod providers;
pub mod state;
pub mod scheduler;
pub mod subscription_expiry;
pub mod sync;
#[cfg(desktop)]
pub mod tray;
pub mod types;
pub mod web;
pub mod workbuddy_tasks;

use commands::{
    ack_close_behavior_prompt, add_account_from_file, cancel_codex_session_recovery, cancel_login,
    check_codex_processes, complete_close_behavior, complete_login,
    export_accounts_full_encrypted_file, export_accounts_slim_text, get_account_reset_credits,
    get_account_usage_stats, get_active_account_info, get_dock_display_mode,
    get_masked_account_ids, get_usage, hide_tray_window, import_accounts_full_encrypted_file,
    import_accounts_slim_text, kill_codex_processes, list_accounts,
    open_codex_recovery_conversation, open_main_window, prepare_codex_session_recovery, quit_app,
    refresh_account_metadata, rename_account, report_usage,
    resume_codex_session_recovery, set_auto_warmup_config, set_dock_display_mode,
    set_masked_account_ids, start_login, warmup_account, warmup_all_accounts,
};
#[cfg(target_os = "macos")]
use tauri::Emitter;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let unified_state = std::sync::Arc::new(state::UnifiedAppState::new().expect("Failed to initialize unified state"));
    tauri::Builder::default()
        .manage(unified_state.clone())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        .setup(move |app| {
            scheduler::poller::spawn_scheduler(app.handle().clone(), unified_state.clone());
            commands::workbuddy::spawn_workbuddy_background_loops(app.handle().clone());
            sync::spawn_auto_sync_loop(app.handle().clone());
            sync::spawn_remote_command_loop(app.handle().clone());
            #[cfg(desktop)]
            {
                app.handle()
                    .plugin(tauri_plugin_updater::Builder::new().build())?;
                app_menu::setup(app.handle())?;
                tray::setup(app.handle())?;
                auto_warmup::spawn_scheduler(app.handle().clone());
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            #[cfg(desktop)]
            if window.label() == "main" {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    #[cfg(target_os = "macos")]
                    if commands::should_prompt_for_close_behavior() {
                        let payload = commands::window::next_close_behavior_prompt_payload();
                        let app_handle = tauri::Manager::app_handle(window);
                        commands::window::schedule_close_behavior_prompt_fallback(
                            app_handle.clone(),
                            payload.request_id,
                        );
                        let _ =
                            window.emit(commands::window::CLOSE_BEHAVIOR_REQUESTED_EVENT, payload);
                        return;
                    }
                    commands::hide_main_window(&tauri::Manager::app_handle(window));
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::unified::list_unified_accounts,
            commands::unified::fetch_unified_quota,
            commands::unified::refresh_provider_quotas,
            commands::unified::switch_unified_account,
            commands::unified::get_antigravity_target,
            commands::unified::set_antigravity_target,
            commands::unified::get_auto_switch_config,
            commands::unified::set_auto_switch_config,
            commands::unified::get_pending_switch,
            commands::unified::confirm_pending_switch,
            commands::unified::dismiss_pending_switch,
            commands::unified::get_synced_state,
            commands::unified::antigravity_auth_profiles,
            commands::unified::antigravity_oauth_settings,
            commands::unified::start_antigravity_oauth,
            commands::unified::import_antigravity_refresh_token,
            commands::unified::delete_antigravity_account,
            // WorkBuddy & CodeBuddy CLI commands
            commands::workbuddy::wb_get_snapshot,
            commands::workbuddy::wb_oauth_start,
            commands::workbuddy::wb_oauth_poll,
            commands::workbuddy::wb_import_local,
            commands::workbuddy::wb_delete_account,
            commands::workbuddy::wb_update_account_display,
            commands::workbuddy::wb_switch_account,
            commands::workbuddy::wb_install_cli_helper,
            commands::workbuddy::wb_detach_cli_auth,
            commands::workbuddy::wb_refresh_credits,
            commands::workbuddy::wb_checkin,
            commands::workbuddy::wb_checkin_all,
            commands::workbuddy::wb_get_travel_status,
            commands::workbuddy::wb_depart_travel,
            commands::workbuddy::wb_claim_travel,
            commands::workbuddy::wb_list_growth_tasks,
            commands::workbuddy::wb_accept_growth_tasks,
            commands::workbuddy::wb_claim_growth_task,
            commands::workbuddy::wb_run_one_click_tasks,
            commands::workbuddy::wb_get_auto_tasks_config,
            commands::workbuddy::wb_save_auto_tasks_config,
            commands::workbuddy::wb_get_auto_rotate_config,
            commands::workbuddy::wb_save_auto_rotate_config,
            commands::workbuddy::wb_rotate_status,
            commands::workbuddy::wb_run_rotate,
            commands::workbuddy::wb_get_rotate_logs,
            commands::workbuddy::wb_get_credit_statistics,
            commands::workbuddy::wb_refresh_token,
            // Read-only local session token usage & unified subscription expiry
            local_token_usage::get_antigravity_local_token_usage,
            local_token_usage::get_codex_local_token_usage,
            local_token_usage::get_workbuddy_local_token_usage,
            subscription_expiry::get_subscription_expiries,
            subscription_expiry::set_subscription_expiry,
            // LAN Docker sync, remote control & Home Assistant telemetry
            sync::get_sync_config,
            sync::save_sync_config,
            sync::sync_test_connection,
            sync::sync_now,
            sync::sync_report_telemetry,
            sync::sync_get_ha_summary,
            sync::lan_get_devices,
            sync::lan_send_command,
            sync::lan_set_remote_control,
            sync::lan_check_update,
            sync::lan_install_update,
            // Embedded Web UI server toggle
            web::web_server_status,
            web::web_server_start,
            web::web_server_stop,
            // GitHub Copilot commands
            copilot::copilot_list_accounts,
            copilot::copilot_oauth_start,
            copilot::copilot_oauth_poll,
            copilot::copilot_import_token,
            copilot::copilot_import_local,
            copilot::copilot_refresh_quota,
            copilot::copilot_refresh_all,
            copilot::copilot_switch_account,
            copilot::copilot_delete_account,
            // Cursor IDE commands
            cursor::cursor_list_accounts,
            cursor::cursor_import_local,
            cursor::cursor_import_token,
            cursor::cursor_refresh_quota,
            cursor::cursor_refresh_all,
            cursor::cursor_switch_account,
            cursor::cursor_delete_account,
            commands::get_display_settings,
            commands::set_tray_display_mode,
            commands::open_codex_app,
            commands::get_codex_reopen_info,
            commands::reopen_closed_codex_desktop,
            // Account management
            list_accounts,
            get_active_account_info,
            add_account_from_file,
            commands::unified::switch_account,
            commands::unified::delete_account,
            rename_account,
            export_accounts_slim_text,
            import_accounts_slim_text,
            export_accounts_full_encrypted_file,
            import_accounts_full_encrypted_file,
            // Masked accounts
            get_masked_account_ids,
            set_masked_account_ids,
            // OAuth
            start_login,
            complete_login,
            cancel_login,
            // Usage
            get_usage,
            get_account_usage_stats,
            get_account_reset_credits,
            refresh_account_metadata,
            commands::unified::refresh_all_accounts_usage,
            warmup_account,
            warmup_all_accounts,
            set_auto_warmup_config,
            // Process detection
            check_codex_processes,
            kill_codex_processes,
            prepare_codex_session_recovery,
            cancel_codex_session_recovery,
            resume_codex_session_recovery,
            open_codex_recovery_conversation,
            // Tray window
            hide_tray_window,
            open_main_window,
            quit_app,
            report_usage,
            get_dock_display_mode,
            set_dock_display_mode,
            complete_close_behavior,
            ack_close_behavior_prompt,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_app, _event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = _event {
                commands::restore_main_window(_app);
            }
        });
}
