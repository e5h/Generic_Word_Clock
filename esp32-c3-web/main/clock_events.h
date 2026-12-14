/*==============================================================================
 *==============================================================================
 * NAME:
 *      clock_events.h
 *
 * PURPOSE:
 *      Tagged union event definitions for engine_queue and shared shell state
 *      DTOs between drivers, services, and task_clock_engine.
 *
 * DEPENDENCIES:
 *      lib_includes.h
 *      button.h
 *      shell_config.h
 *
 *==============================================================================
 * (C) Andrew Bright 2026, github.com/e5h
 *==============================================================================
 *=============================================================================*/

#ifndef WC_CLOCK_EVENTS_H
#define WC_CLOCK_EVENTS_H

/*=============================================================================*/
/*][ Include Files ][==========================================================*/
/*=============================================================================*/

#include "lib_includes.h"
#include "build_info.h"
#include "button.h"
#include "shell_config.h"

#ifdef __cplusplus
extern "C" {
#endif

/*=============================================================================*/
/*][ GLOBAL : Constants and Types ][===========================================*/
/*=============================================================================*/

#define CLOCK_ENGINE_QUEUE_DEPTH    (32)

typedef enum {
    CLOCK_WIFI_OFF          = 0,
    CLOCK_WIFI_CONNECTING   = 1,
    CLOCK_WIFI_CONNECTED    = 2,
    CLOCK_WIFI_AP_PORTAL    = 3,
    CLOCK_WIFI_ERROR        = 4,
} CLOCK_WIFI_MODE_E;

typedef struct {
    INT32   year_i32;       /* Full 4-digit year, e.g. 2026 */
    UINT8   month_u8;       /* 1..12 */
    UINT8   day_u8;         /* 1..31 */
    UINT8   hour_u8;        /* 0..23 */
    UINT8   min_u8;         /* 0..59 */
    UINT8   sec_u8;         /* 0..59 */
    UINT8   wday_u8;        /* 0..6 (0 = Sunday) */
    BOOL    valid_b;
    BOOL    battery_low_b;
} CLOCK_DATETIME_T;

typedef struct {
    CLOCK_WIFI_MODE_E   mode_e;
    BOOL                sta_connected_b;
    BOOL                ap_active_b;
    BOOL                portal_active_b;
    CHAR                ip_c[16];
    CHAR                ssid_c[33];
    BOOL                has_saved_credentials_b;
    SHELL_JP1_MODE_E    jp1_mode_e;
} CLOCK_NET_STATE_T;

typedef struct {
    const CHAR*         p_method_c;
    const CHAR*         p_path_c;
    const CHAR*         p_body_c;
    size_t              body_len;

    UINT16              resp_status_u16;
    CHAR                resp_content_type_c[48];
    CHAR*               p_resp_body_c;
    size_t              resp_body_len;
} CLOCK_APP_HTTP_REQ_T;

typedef enum {
    CLOCK_NET_REQ_SET_PORTAL        = 0,
    CLOCK_NET_REQ_SYNC              = 1,
    CLOCK_NET_REQ_UPDATE_HOSTNAME   = 2,
} CLOCK_NET_REQ_TYPE_E;

typedef enum {
    CLOCK_EVT_TICK_1S       = 0,
    CLOCK_EVT_BUTTON        = 1,
    CLOCK_EVT_AMBIENT       = 2,
    CLOCK_EVT_WIFI_STATE    = 3,
    CLOCK_EVT_TIME_SYNC     = 4,
    CLOCK_EVT_SCRIPT_RELOAD = 5,
    CLOCK_EVT_APP_HTTP_REQ  = 6,
    CLOCK_EVT_SET_JP1_MODE  = 7,
    CLOCK_EVT_NET_REQUEST   = 8,
} CLOCK_EVENT_TYPE_E;

typedef struct {
    CLOCK_EVENT_TYPE_E type_e;
    union {
        BUTTON_EVENT_T button_s;

        struct {
            UINT8   brightness_pct_u8;
            UINT16  raw_adc_u16;
        } ambient_s;

        CLOCK_NET_STATE_T wifi_state_s;

        struct {
            INT64               epoch_i64;
            BOOL                update_rtc_b;
            BOOL                use_local_ymdhms_b;
            CLOCK_DATETIME_T    local_ymdhms_s;
        } time_sync_s;

        struct {
            BOOL    rollback_b;
            BOOL    sync_waiter_b;
        } script_reload_s;

        CLOCK_APP_HTTP_REQ_T* p_http_req_s;

        SHELL_JP1_MODE_E jp1_mode_e;

        struct {
            CLOCK_NET_REQ_TYPE_E    req_type_e;
            BOOL                    enabled_b;
            BOOL                    force_ap_b;
        } net_req_s;
    } data_u;
} CLOCK_EVENT_T;

#define CLOCK_DIAG_LOG_BUF_BYTES    (2048u)
#define CLOCK_BUNDLE_MAX_BYTES      (65536u)
#define CLOCK_NUM_BUNDLE_FILES      (3u)
#define CLOCK_CONSOLE_RING_CAP      (32u)
#define CLOCK_CONSOLE_MSG_BYTES     (160u)

typedef struct {
    UINT32  seq_u32;                        /* Monotonic 1-based sequence number (1, 2, 3...) */
    UINT32  uptime_ms_u32;                  /* Milliseconds since boot */
    CHAR    src_c[8];                       /* "luau" or "engine" */
    CHAR    level_c[8];                     /* "info", "warn", or "error" */
    CHAR    slot_c[16];                     /* "app_current", "app_last_good", "rom_fallback", or "shell" */
    CHAR    msg_c[CLOCK_CONSOLE_MSG_BYTES]; /* Single-line UTF-8 text (CR/LF stripped) */
} CLOCK_CONSOLE_ENTRY_T;

typedef struct {
    CHAR    name_c[24];
    BOOL    present_b;
    size_t  size_bytes;
} CLOCK_BUNDLE_FILE_INFO_T;

typedef struct {
    CHAR                        active_slot_c[24];
    BOOL                        has_current_b;
    BOOL                        has_last_good_b;
    BOOL                        is_rom_fallback_b;
    CLOCK_BUNDLE_FILE_INFO_T    files_s[CLOCK_NUM_BUNDLE_FILES];
} CLOCK_BUNDLE_INFO_T;

typedef struct {
    BOOL                set_wifi_ssid_b;
    CHAR                wifi_ssid_c[33];
    BOOL                set_wifi_pass_b;
    CHAR                wifi_pass_c[65];
    BOOL                set_hostname_b;
    CHAR                hostname_c[33];
    BOOL                set_jp1_mode_b;
    SHELL_JP1_MODE_E    jp1_mode_e;
    BOOL                set_tz_posix_b;
    CHAR                tz_posix_c[64];
    BOOL                suppress_tz_refresh_b;
    BOOL                set_ntp_server_b;
    CHAR                ntp_server_c[64];
} CLOCK_SHELL_CONFIG_UPDATE_T;

typedef struct {
    BUILD_INFO_T        build_s;
    CLOCK_DATETIME_T    datetime_s;
    INT64               epoch_i64;
    UINT64              uptime_ms_u64;
    CLOCK_NET_STATE_T   net_s;
    SHELL_CONFIG_T      config_s;           /* wifi_pass_c is always masked/zeroed */
    BOOL                wifi_has_password_b;
    CHAR                active_slot_c[24];
    size_t              luau_heap_live_bytes;
    size_t              luau_heap_peak_bytes;
    size_t              luau_heap_limit_bytes;
    UINT32              luau_log_count_u32;
    CHAR                luau_logs_c[CLOCK_DIAG_LOG_BUF_BYTES];
    BOOL                storage_mounted_b;
    size_t              storage_total_bytes;
    size_t              storage_used_bytes;
    size_t              current_bundle_bytes;
    BOOL                has_last_good_b;
    size_t              free_heap_bytes;
    size_t              min_free_heap_bytes;
} CLOCK_DIAG_SNAPSHOT_T;

/*=============================================================================*/
/*][ GLOBAL : Exportable Function Prototypes ][================================*/
/*=============================================================================*/

extern STATUS_E CLOCK_ENGINE_post_event(const CLOCK_EVENT_T* p_event_s, TickType_t wait_ticks);
extern void     CLOCK_ENGINE_get_datetime(CLOCK_DATETIME_T* p_out_dt_s);
extern void     CLOCK_ENGINE_get_net_state(CLOCK_NET_STATE_T* p_out_state_s);
extern void     CLOCK_ENGINE_get_diag_snapshot(CLOCK_DIAG_SNAPSHOT_T* p_out_s);
extern STATUS_E CLOCK_ENGINE_apply_jp1_mode(SHELL_JP1_MODE_E mode_e);
extern STATUS_E CLOCK_ENGINE_refresh_timezone(void);
extern STATUS_E CLOCK_ENGINE_sync_time_ymdhms(const CLOCK_DATETIME_T* p_local_dt_s);
extern STATUS_E     CLOCK_ENGINE_request_portal(BOOL enabled_b, BOOL force_ap_b);
extern STATUS_E     CLOCK_ENGINE_request_net_sync(void);
extern STATUS_E     CLOCK_ENGINE_request_hostname_update(void);
extern const CHAR*  CLOCK_ENGINE_wifi_mode_to_str(CLOCK_WIFI_MODE_E mode_e);
extern void         CLOCK_ENGINE_seed_luau_state(void);

extern STATUS_E CLOCK_ENGINE_invoke_app_http(
    const CHAR* p_method_c,
    const CHAR* p_path_c,
    const CHAR* p_body_c,
    size_t body_len,
    UINT16* p_out_status_u16,
    CHAR* p_out_content_type_c,
    size_t ct_cap,
    CHAR** pp_out_body_c,
    size_t* p_out_body_len
);

extern STATUS_E CLOCK_ENGINE_apply_shell_config(
    const CLOCK_SHELL_CONFIG_UPDATE_T* p_upd_s,
    SHELL_CONFIG_T* p_out_saved_s
);

extern BOOL     CLOCK_ENGINE_is_valid_bundle_filename(const CHAR* p_filename_c);
extern STATUS_E CLOCK_ENGINE_bundle_begin(size_t total_bytes);
extern STATUS_E CLOCK_ENGINE_bundle_write_chunk(
    const CHAR* p_filename_c,
    size_t offset,
    const UINT8* p_data_u8,
    size_t len
);
extern STATUS_E CLOCK_ENGINE_bundle_commit(void);
extern STATUS_E CLOCK_ENGINE_bundle_rollback(void);
extern STATUS_E CLOCK_ENGINE_bundle_get_slot_file_info(CLOCK_BUNDLE_INFO_T* p_out_info_s);
extern STATUS_E CLOCK_ENGINE_bundle_read_active_slice(
    const CHAR* p_filename_c,
    size_t offset,
    UINT8* p_out_buf_u8,
    size_t buf_cap,
    size_t* p_out_read_len,
    size_t* p_out_total_size
);

extern BOOL     CLOCK_ENGINE_try_begin_ota(void);
extern void     CLOCK_ENGINE_end_ota(void);
extern BOOL     CLOCK_ENGINE_is_ota_in_progress(void);

extern const CHAR*  CLOCK_ENGINE_get_active_slot_name(void);

extern void     CLOCK_ENGINE_console_push(
    const CHAR* p_src_c,
    const CHAR* p_level_c,
    const CHAR* p_slot_c,
    const CHAR* p_msg_c
);
extern UINT32   CLOCK_ENGINE_console_read_since(
    UINT32 last_seq_u32,
    CLOCK_CONSOLE_ENTRY_T* p_out_entries_s,
    UINT32 max_entries_u32,
    UINT32* p_out_latest_seq_u32
);
extern void     CLOCK_ENGINE_console_set_engine_mirror(BOOL enabled_b);
extern BOOL     CLOCK_ENGINE_console_get_engine_mirror(void);
extern void     CLOCK_ENGINE_console_clear(void);

#ifdef __cplusplus
}
#endif

#endif
