/*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~
 * NAME:
 *      main.c
 *
 * PURPOSE:
 *      Hardware shell bootstrapper and single event-driven loop
 *      (task_clock_engine) for the Generic Word Clock.
 *
 * DEPENDENCIES:
 *      lib_includes.h
 *      clock_events.h
 *      luau_runtime.h
 *
 *~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*
 * (C) Andrew Bright 2023-2026, github.com/e5h
 *~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/

/*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/
/*][ Include Files ][*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/
/*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/

#include <stdarg.h>
#include <stdlib.h>
#include <sys/time.h>
#include "lib_includes.h"

#include "ambient.h"
#include "build_info.h"
#include "button.h"
#include "clock_events.h"
#include "fallback_clock_rom.h"
#include "indicator.h"
#include "luau_runtime.h"
#include "networking.h"
#include "rgb_rmt.h"
#include "rtc.h"
#include "serial_cmd.h"
#include "shell_config.h"
#include "storage.h"

#include "esp_heap_caps.h"
#include "esp_ota_ops.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "nvs_flash.h"

/*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/
/*][ LOCAL : Constants and Types ][*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/
/*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/

#define LOG_TAG                         "main"

#define CLOCK_ENGINE_TASK_STACK_BYTES   (16384)
#define CLOCK_ENGINE_TASK_PRIO          (5)

#define CLOCK_TIMER_20MS_PERIOD_US      (20000ULL)
#define CLOCK_TIMER_1SEC_PERIOD_US      (1000000ULL)

#define CLOCK_FRAME_ACTIVE_MS           (33u)
#define CLOCK_FRAME_IDLE_MS             (500u)
#define CLOCK_AMBIENT_INTERVAL_MS       (500ULL)
#define CLOCK_MAX_DRAIN_PER_CYCLE       (16)
#define CLOCK_MIN_VALID_EPOCH           (1704067200LL)  /* 2024-01-01T00:00:00Z */
#define CLOCK_APP_HTTP_MAX_BODY_BYTES   (32768u)
#define CLOCK_APP_HTTP_GATE_WAIT_MS     (10000u)
#define CLOCK_APP_HTTP_EXEC_WAIT_MS     (10000u)
#define CLOCK_APP_HTTP_QUEUE_WAIT_MS    (200u)
#define CLOCK_SCRIPT_RELOAD_WAIT_MS     (12000u)

_Static_assert(
    CLOCK_BUNDLE_MAX_BYTES == STORAGE_MAX_BUNDLE_BYTES,
    "CLOCK_BUNDLE_MAX_BYTES must match STORAGE_MAX_BUNDLE_BYTES"
);

typedef struct {
    SemaphoreHandle_t   gate_sem_s;
    SemaphoreHandle_t   done_sem_s;
    BOOL                waiting_b;
    BOOL                abandoned_b;
    BOOL                completed_b;
    STATUS_E            engine_status_e;
    void                (*on_cleanup_fn)(void);
} ENGINE_SYNC_GATE_T;

/*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/
/*][ LOCAL : Variables ][*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/
/*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/

static QueueHandle_t        engine_queue_s          = NULL;
static TaskHandle_t         task_clock_engine_s     = NULL;
static esp_timer_handle_t   timer_20ms_handle_s     = NULL;
static esp_timer_handle_t   timer_1sec_handle_s     = NULL;

static volatile BOOL        system_time_valid_b         = FALSE;
static BOOL                 engine_wants_frames_b       = FALSE;
static INT64                engine_last_render_us_i64   = 0;
static SHELL_JP1_MODE_E     engine_jp1_mode_e           = SHELL_JP1_BUTTON;
static UINT8                last_ambient_pct_u8     = 0xFFu;
static UINT64               last_ambient_ms_u64     = 0ULL;

static CLOCK_NET_STATE_T    cached_net_state_s      = {0};
static portMUX_TYPE         state_spinlock_s        = portMUX_INITIALIZER_UNLOCKED;

static ENGINE_SYNC_GATE_T   app_http_gate_s         = {0};
static CLOCK_APP_HTTP_REQ_T app_http_shared_req_s   = {0};
static CHAR                 app_http_method_c[16]   = {0};
static CHAR                 app_http_path_c[256]    = {0};
static CHAR*                p_app_http_req_body_c   = NULL;

static ENGINE_SYNC_GATE_T   script_reload_gate_s        = {0};
static BOOL                 script_reload_in_progress_b = FALSE;

static BOOL                 ota_in_progress_b       = FALSE;

static portMUX_TYPE             console_spinlock_s                      = portMUX_INITIALIZER_UNLOCKED;
static CLOCK_CONSOLE_ENTRY_T    console_ring_s[CLOCK_CONSOLE_RING_CAP]  = {{0}};
static UINT32                   console_head_u32                        = 0u;
static UINT32                   console_count_u32                       = 0u;
static UINT32                   console_next_seq_u32                    = 1u;
static volatile BOOL            console_engine_mirror_b                 = FALSE;
static vprintf_like_t           orig_vprintf_fn                         = NULL;
static volatile BOOL            vprintf_guard_b                         = FALSE;

/*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/
/*][ LOCAL : Function Definitions ][~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/
/*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/

static void sanitize_console_single_line(
    const CHAR* p_in_c,
    BOOL strip_ansi_b,
    CHAR* p_out_c,
    size_t out_cap
)
{
    if (p_out_c == NULL || out_cap == 0u)
    {
        return;
    }
    p_out_c[0] = '\0';
    if (p_in_c == NULL)
    {
        return;
    }

    size_t r = 0u;
    size_t w = 0u;
    size_t content_len = 0u;

    while (p_in_c[r] != '\0' && (w + 1u) < out_cap)
    {
        CHAR ch = p_in_c[r];
        if (strip_ansi_b == TRUE && ch == '\x1b')
        {
            if (p_in_c[r + 1u] == '[')
            {
                r += 2u;
                while (p_in_c[r] != '\0' &&
                       ((UINT8)p_in_c[r] < 0x40u || (UINT8)p_in_c[r] > 0x7Eu))
                {
                    r++;
                }
                if (p_in_c[r] != '\0')
                {
                    r++;
                }
            }
            else
            {
                r++;
            }
            continue;
        }

        if (ch == '\r' || ch == '\n')
        {
            if (w > 0u && p_out_c[w - 1u] != ' ' && (w + 1u) < out_cap)
            {
                p_out_c[w++] = ' ';
            }
            r++;
            continue;
        }

        p_out_c[w++] = ch;
        content_len  = w;
        r++;
    }

    /* Trim incomplete trailing UTF-8 multibyte sequence if truncated at out_cap - 1. */
    if (content_len > 0u && ((UINT8)p_out_c[content_len - 1u] & 0x80u) != 0u)
    {
        size_t lead_idx = content_len - 1u;
        size_t cont_steps = 0u;
        while (lead_idx > 0u &&
               cont_steps < 3u &&
               (((UINT8)p_out_c[lead_idx] & 0xC0u) == 0x80u))
        {
            lead_idx--;
            cont_steps++;
        }

        UINT8 lead_u8 = (UINT8)p_out_c[lead_idx];
        size_t expected_len = 0u;
        if ((lead_u8 & 0xE0u) == 0xC0u)
        {
            expected_len = 2u;
        }
        else if ((lead_u8 & 0xF0u) == 0xE0u)
        {
            expected_len = 3u;
        }
        else if ((lead_u8 & 0xF8u) == 0xF0u)
        {
            expected_len = 4u;
        }

        if (expected_len == 0u || (content_len - lead_idx) < expected_len)
        {
            content_len = lead_idx;
        }
    }

    p_out_c[content_len] = '\0';
}

static __attribute__((noinline)) void mirror_vprintf_to_console(const CHAR* p_fmt_c, va_list args)
{
    if (__atomic_exchange_n(&vprintf_guard_b, TRUE, __ATOMIC_ACQ_REL) != FALSE)
    {
        return;
    }

    CHAR raw_c[192] = {0};
    (void)vsnprintf(raw_c, sizeof(raw_c), p_fmt_c, args);

    CHAR clean_c[CLOCK_CONSOLE_MSG_BYTES] = {0};
    sanitize_console_single_line(raw_c, TRUE, clean_c, sizeof(clean_c));

    if (clean_c[0] != '\0' &&
        strncmp(clean_c, "@WC_", 4u) != 0 &&
        strstr(clean_c, "luau_rt: [luau]") == NULL &&
        strstr(clean_c, "luau_rt: [print]") == NULL)
    {
        const CHAR* p_level_c = "info";
        if (clean_c[0] == 'E')
        {
            p_level_c = "error";
        }
        else if (clean_c[0] == 'W')
        {
            p_level_c = "warn";
        }
        CLOCK_ENGINE_console_push("engine", p_level_c, "shell", clean_c);
    }

    __atomic_store_n(&vprintf_guard_b, FALSE, __ATOMIC_RELEASE);
}

static int console_vprintf_tee(const char* p_fmt_c, va_list args)
{
    int written = 0;
    BOOL locked_b = FALSE;
    if (orig_vprintf_fn != NULL)
    {
        locked_b = SERIAL_CMD_lock_tx(500u);
        if (locked_b == TRUE)
        {
            va_list args_copy;
            va_copy(args_copy, args);
            written = orig_vprintf_fn(p_fmt_c, args_copy);
            va_end(args_copy);
            SERIAL_CMD_unlock_tx();
        }
    }

    if ((console_engine_mirror_b == TRUE || locked_b == FALSE) && p_fmt_c != NULL && !xPortInIsrContext())
    {
        va_list mirror_args;
        va_copy(mirror_args, args);
        mirror_vprintf_to_console(p_fmt_c, mirror_args);
        va_end(mirror_args);
    }

    return written;
}

static INT64 utc_tm_to_epoch(const struct tm* p_utc_tm_s)
{
    INT64 year_i64  = (INT64)p_utc_tm_s->tm_year + 1900LL;
    INT64 month_i64 = (INT64)p_utc_tm_s->tm_mon + 1LL;
    INT64 day_i64   = (INT64)p_utc_tm_s->tm_mday;

    year_i64 -= (month_i64 <= 2LL) ? 1LL : 0LL;
    INT64 era_i64 = (year_i64 >= 0LL ? year_i64 : (year_i64 - 399LL)) / 400LL;
    UINT64 yoe_u64 = (UINT64)(year_i64 - (era_i64 * 400LL));
    UINT64 doy_u64 = ((153ULL * (UINT64)(month_i64 + (month_i64 > 2LL ? -3LL : 9LL)) + 2ULL) / 5ULL) + (UINT64)day_i64 - 1ULL;
    UINT64 doe_u64 = (yoe_u64 * 365ULL) + (yoe_u64 / 4ULL) - (yoe_u64 / 100ULL) + doy_u64;
    INT64 days_since_1970_i64 = (era_i64 * 146097LL) + (INT64)doe_u64 - 719468LL;

    return (days_since_1970_i64 * 86400LL)
         + ((INT64)p_utc_tm_s->tm_hour * 3600LL)
         + ((INT64)p_utc_tm_s->tm_min * 60LL)
         + (INT64)p_utc_tm_s->tm_sec;
}

static void apply_timezone_from_config(const CHAR* p_tz_posix_c)
{
    const CHAR* p_tz_c = (p_tz_posix_c != NULL && p_tz_posix_c[0] != '\0')
        ? p_tz_posix_c
        : SHELL_DEFAULT_TZ_POSIX;

    setenv("TZ", p_tz_c, 1);
    tzset();
}

static void init_system_clock_from_rtc_or_fallback(const SHELL_CONFIG_T* p_cfg_s)
{
    apply_timezone_from_config(p_cfg_s->tz_posix_c);

    struct tm utc_tm_s = {0};
    STATUS_E rtc_status_e = RTC_get_time(&utc_tm_s);
    BOOL battery_low_b = RTC_is_battery_low();

    if (rtc_status_e >= STATUS_OK && battery_low_b == FALSE)
    {
        INT64 rtc_epoch_i64 = utc_tm_to_epoch(&utc_tm_s);
        if (rtc_epoch_i64 >= CLOCK_MIN_VALID_EPOCH)
        {
            struct timeval tv_s = {
                .tv_sec  = (time_t)rtc_epoch_i64,
                .tv_usec = 0,
            };
            settimeofday(&tv_s, NULL);
            system_time_valid_b = TRUE;
            ESP_LOGI(LOG_TAG, "System clock synced from PCF85263A UTC RTC (epoch=%lld).", (long long)rtc_epoch_i64);
            return;
        }
    }

    if (p_cfg_s->last_saved_epoch_i64 >= CLOCK_MIN_VALID_EPOCH)
    {
        struct timeval tv_s = {
            .tv_sec  = (time_t)p_cfg_s->last_saved_epoch_i64,
            .tv_usec = 0,
        };
        settimeofday(&tv_s, NULL);
        system_time_valid_b = TRUE;
        ESP_LOGW(
            LOG_TAG,
            "RTC OS/invalid (status=%d, batt_low=%d); restored fallback NVS epoch=%lld.",
            (int)rtc_status_e,
            (int)battery_low_b,
            (long long)p_cfg_s->last_saved_epoch_i64
        );
        return;
    }

    system_time_valid_b = FALSE;
    ESP_LOGW(
        LOG_TAG,
        "No valid RTC time (status=%d, batt_low=%d) and no saved fallback epoch.",
        (int)rtc_status_e,
        (int)battery_low_b
    );
}

static void init_default_net_state(const SHELL_CONFIG_T* p_cfg_s)
{
    CLOCK_NET_STATE_T net_s = {0};
    net_s.mode_e                    = CLOCK_WIFI_OFF;
    net_s.sta_connected_b           = FALSE;
    net_s.ap_active_b               = FALSE;
    net_s.portal_active_b           = FALSE;
    net_s.ip_c[0]                   = '\0';
    strncpy(net_s.ssid_c, p_cfg_s->wifi_ssid_c, sizeof(net_s.ssid_c) - 1u);
    net_s.has_saved_credentials_b   = (p_cfg_s->wifi_ssid_c[0] != '\0') ? TRUE : FALSE;
    net_s.jp1_mode_e                = p_cfg_s->jp1_mode_e;

    portENTER_CRITICAL(&state_spinlock_s);
    cached_net_state_s = net_s;
    portEXIT_CRITICAL(&state_spinlock_s);
}

static STATUS_E switch_jp1_hardware_mode(SHELL_JP1_MODE_E mode_e)
{
    STATUS_E status_e = STATUS_OK;

    if (mode_e == SHELL_JP1_SENSOR)
    {
        BUTTON_set_light_pin_enabled(FALSE);
        status_e = AMBIENT_init();
    }
    else
    {
        (void)AMBIENT_deinit();
        BUTTON_set_light_pin_enabled(TRUE);
    }

    engine_jp1_mode_e = (mode_e == SHELL_JP1_SENSOR) ? SHELL_JP1_SENSOR : SHELL_JP1_BUTTON;

    portENTER_CRITICAL(&state_spinlock_s);
    cached_net_state_s.jp1_mode_e = engine_jp1_mode_e;
    portEXIT_CRITICAL(&state_spinlock_s);

    return status_e;
}

static void sample_and_push_ambient_now(BOOL force_push_b)
{
    if (engine_jp1_mode_e != SHELL_JP1_SENSOR || AMBIENT_is_initialized() != TRUE)
    {
        return;
    }

    last_ambient_ms_u64 = TIMER_GetTickMs();

    UINT8 pct_u8 = 0u;
    UINT16 raw_u16 = 0u;
    if (AMBIENT_sample_brightness_pct(&pct_u8, &raw_u16) >= STATUS_OK)
    {
        if (force_push_b == TRUE || pct_u8 != last_ambient_pct_u8)
        {
            last_ambient_pct_u8 = pct_u8;
            (void)LUAU_RUNTIME_on_ambient(pct_u8);
        }
    }
}

static void timer_20ms_callback(void* p_arg)
{
    (void)p_arg;

    TIMER_TickMsUpdate();
    UINT64 now_ms_u64 = TIMER_GetTickMs();

    (void)BUTTON_poll();
    (void)BUTTON_update_state_machine();

    BUTTON_EVENT_T btn_evt_s = {0};
    while (BUTTON_pop_event(&btn_evt_s) == TRUE)
    {
        if (engine_queue_s != NULL)
        {
            CLOCK_EVENT_T evt_s = {0};
            evt_s.type_e = CLOCK_EVT_BUTTON;
            evt_s.data_u.button_s = btn_evt_s;
            (void)xQueueSend(engine_queue_s, &evt_s, 0);
        }
    }

    INDICATOR_tick_20ms(now_ms_u64);
}

static void timer_1sec_callback(void* p_arg)
{
    (void)p_arg;

    if (engine_queue_s != NULL)
    {
        CLOCK_EVENT_T evt_s = {0};
        evt_s.type_e = CLOCK_EVT_TICK_1S;
        (void)xQueueSend(engine_queue_s, &evt_s, 0);
    }
}

static void handle_time_sync_event(
    INT64 epoch_i64,
    BOOL update_rtc_b,
    BOOL use_local_ymdhms_b,
    const CLOCK_DATETIME_T* p_local_ymdhms_s
)
{
    SHELL_CONFIG_T cfg_s = {0};
    SHELL_CONFIG_copy(&cfg_s);
    apply_timezone_from_config(cfg_s.tz_posix_c);

    if (use_local_ymdhms_b == TRUE && p_local_ymdhms_s != NULL)
    {
        struct tm local_tm_s = {0};
        local_tm_s.tm_year  = (int)(p_local_ymdhms_s->year_i32 - 1900);
        local_tm_s.tm_mon   = (int)p_local_ymdhms_s->month_u8 - 1;
        local_tm_s.tm_mday  = (int)p_local_ymdhms_s->day_u8;
        local_tm_s.tm_hour  = (int)p_local_ymdhms_s->hour_u8;
        local_tm_s.tm_min   = (int)p_local_ymdhms_s->min_u8;
        local_tm_s.tm_sec   = (int)p_local_ymdhms_s->sec_u8;
        local_tm_s.tm_isdst = -1;

        time_t resolved_epoch = mktime(&local_tm_s);
        if (resolved_epoch <= 0)
        {
            return;
        }
        epoch_i64 = (INT64)resolved_epoch;
    }

    if (epoch_i64 <= 0 && update_rtc_b == FALSE)
    {
        /* Timezone-only refresh: tzset() has been updated on the engine thread. */
        return;
    }

    struct timeval tv_s = {
        .tv_sec  = (time_t)epoch_i64,
        .tv_usec = 0,
    };
    settimeofday(&tv_s, NULL);
    system_time_valid_b = (epoch_i64 >= CLOCK_MIN_VALID_EPOCH) ? TRUE : FALSE;

    if (update_rtc_b == TRUE && system_time_valid_b == TRUE)
    {
        time_t now_epoch = (time_t)epoch_i64;
        struct tm utc_tm_s = {0};
        gmtime_r(&now_epoch, &utc_tm_s);
        (void)RTC_set_time(&utc_tm_s);
        (void)SHELL_CONFIG_save_epoch(epoch_i64);
    }
}

static void sync_gate_init(ENGINE_SYNC_GATE_T* p_gate_s, void (*on_cleanup_fn)(void))
{
    configASSERT(p_gate_s != NULL);
    memset(p_gate_s, 0, sizeof(*p_gate_s));
    p_gate_s->gate_sem_s      = xSemaphoreCreateBinary();
    p_gate_s->done_sem_s      = xSemaphoreCreateBinary();
    p_gate_s->engine_status_e = STATUS_OK;
    p_gate_s->on_cleanup_fn   = on_cleanup_fn;
    configASSERT(p_gate_s->gate_sem_s != NULL && p_gate_s->done_sem_s != NULL);
    xSemaphoreGive(p_gate_s->gate_sem_s);
}

static STATUS_E sync_gate_acquire(ENGINE_SYNC_GATE_T* p_gate_s, UINT32 wait_ms_u32)
{
    if (p_gate_s == NULL ||
        p_gate_s->gate_sem_s == NULL ||
        p_gate_s->done_sem_s == NULL ||
        engine_queue_s == NULL)
    {
        return STATUS_ERR;
    }

    if (xSemaphoreTake(p_gate_s->gate_sem_s, pdMS_TO_TICKS(wait_ms_u32)) != pdTRUE)
    {
        return STATUS_QUEUE_ERROR;
    }

    return STATUS_OK;
}

static void sync_gate_release(ENGINE_SYNC_GATE_T* p_gate_s)
{
    if (p_gate_s != NULL && p_gate_s->gate_sem_s != NULL)
    {
        xSemaphoreGive(p_gate_s->gate_sem_s);
    }
}

static BOOL sync_gate_is_abandoned(const ENGINE_SYNC_GATE_T* p_gate_s)
{
    if (p_gate_s == NULL)
    {
        return FALSE;
    }

    BOOL abandoned_b = FALSE;
    portENTER_CRITICAL(&state_spinlock_s);
    abandoned_b = p_gate_s->abandoned_b;
    portEXIT_CRITICAL(&state_spinlock_s);
    return abandoned_b;
}

static STATUS_E sync_gate_post_and_wait(
    ENGINE_SYNC_GATE_T* p_gate_s,
    const CLOCK_EVENT_T* p_evt_s,
    TickType_t queue_wait_ticks,
    UINT32 exec_wait_ms_u32,
    STATUS_E* p_out_engine_status_e
)
{
    if (p_gate_s == NULL || p_evt_s == NULL)
    {
        return STATUS_NULL_PTR;
    }

    if (p_out_engine_status_e != NULL)
    {
        *p_out_engine_status_e = STATUS_ERR;
    }

    (void)xSemaphoreTake(p_gate_s->done_sem_s, 0);

    portENTER_CRITICAL(&state_spinlock_s);
    p_gate_s->waiting_b       = TRUE;
    p_gate_s->abandoned_b     = FALSE;
    p_gate_s->completed_b     = FALSE;
    p_gate_s->engine_status_e = STATUS_ERR;
    portEXIT_CRITICAL(&state_spinlock_s);

    if (CLOCK_ENGINE_post_event(p_evt_s, queue_wait_ticks) < STATUS_OK)
    {
        portENTER_CRITICAL(&state_spinlock_s);
        p_gate_s->waiting_b = FALSE;
        portEXIT_CRITICAL(&state_spinlock_s);

        if (p_gate_s->on_cleanup_fn != NULL)
        {
            p_gate_s->on_cleanup_fn();
        }
        sync_gate_release(p_gate_s);
        return STATUS_QUEUE_ERROR;
    }

    BaseType_t sem_ok = xSemaphoreTake(p_gate_s->done_sem_s, pdMS_TO_TICKS(exec_wait_ms_u32));

    BOOL     completed_b     = FALSE;
    STATUS_E engine_status_e = STATUS_ERR;

    portENTER_CRITICAL(&state_spinlock_s);
    if (sem_ok == pdTRUE || p_gate_s->completed_b == TRUE)
    {
        completed_b           = TRUE;
        engine_status_e       = p_gate_s->engine_status_e;
        p_gate_s->completed_b = FALSE;
        p_gate_s->abandoned_b = FALSE;
    }
    else
    {
        /* Keep gate_sem_s held until task_clock_engine runs sync_gate_complete_on_engine. */
        p_gate_s->abandoned_b = TRUE;
    }
    portEXIT_CRITICAL(&state_spinlock_s);

    if (completed_b != TRUE)
    {
        return STATUS_ERR;
    }

    if (sem_ok != pdTRUE)
    {
        /* task_clock_engine already committed completion under state_spinlock_s;
         * drain its paired xSemaphoreGive(done_sem_s) before reopening gate. */
        (void)xSemaphoreTake(p_gate_s->done_sem_s, portMAX_DELAY);
    }

    if (p_out_engine_status_e != NULL)
    {
        *p_out_engine_status_e = engine_status_e;
    }

    return STATUS_OK;
}

static void sync_gate_complete_on_engine(
    ENGINE_SYNC_GATE_T* p_gate_s,
    STATUS_E engine_status_e
)
{
    if (p_gate_s == NULL)
    {
        return;
    }

    BOOL notify_done_b       = FALSE;
    BOOL release_abandoned_b = FALSE;

    portENTER_CRITICAL(&state_spinlock_s);
    if (p_gate_s->waiting_b == TRUE)
    {
        p_gate_s->waiting_b       = FALSE;
        p_gate_s->engine_status_e = engine_status_e;
        if (p_gate_s->abandoned_b == TRUE)
        {
            release_abandoned_b   = TRUE;
            p_gate_s->abandoned_b = FALSE;
            p_gate_s->completed_b = FALSE;
        }
        else
        {
            notify_done_b         = TRUE;
            p_gate_s->completed_b = TRUE;
        }
    }
    portEXIT_CRITICAL(&state_spinlock_s);

    if (release_abandoned_b == TRUE)
    {
        if (p_gate_s->on_cleanup_fn != NULL)
        {
            p_gate_s->on_cleanup_fn();
        }
        sync_gate_release(p_gate_s);
    }
    else if (notify_done_b == TRUE && p_gate_s->done_sem_s != NULL)
    {
        xSemaphoreGive(p_gate_s->done_sem_s);
    }
}

static void cleanup_app_http_gate_payload(void)
{
    if (p_app_http_req_body_c != NULL)
    {
        free(p_app_http_req_body_c);
        p_app_http_req_body_c = NULL;
    }
    if (app_http_shared_req_s.p_resp_body_c != NULL)
    {
        free(app_http_shared_req_s.p_resp_body_c);
        app_http_shared_req_s.p_resp_body_c = NULL;
        app_http_shared_req_s.resp_body_len = 0u;
    }
}

static void cleanup_script_reload_gate_state(void)
{
    portENTER_CRITICAL(&state_spinlock_s);
    script_reload_in_progress_b = FALSE;
    portEXIT_CRITICAL(&state_spinlock_s);
}

static void handle_app_http_event_on_engine(CLOCK_APP_HTTP_REQ_T* p_req_s)
{
    if (p_req_s == NULL)
    {
        return;
    }

    STATUS_E http_e = STATUS_ERR;
    if (sync_gate_is_abandoned(&app_http_gate_s) != TRUE)
    {
        http_e = LUAU_RUNTIME_on_http(p_req_s);
    }

    sync_gate_complete_on_engine(&app_http_gate_s, http_e);
}

static STATUS_E perform_script_reload_on_engine(BOOL rollback_b)
{
    STATUS_E rel_e = LUAU_RUNTIME_reload(rollback_b);
    if (rel_e >= STATUS_OK)
    {
        CLOCK_ENGINE_seed_luau_state();
        (void)LUAU_RUNTIME_on_render(0.0f, &engine_wants_frames_b);
        engine_last_render_us_i64 = esp_timer_get_time();
    }
    return rel_e;
}

static STATUS_E acquire_script_reload_gate(void)
{
    if (CLOCK_ENGINE_is_ota_in_progress() == TRUE)
    {
        return STATUS_ERR;
    }

    STATUS_E gate_e = sync_gate_acquire(&script_reload_gate_s, CLOCK_SCRIPT_RELOAD_WAIT_MS);
    if (gate_e < STATUS_OK)
    {
        return gate_e;
    }

    BOOL ota_busy_b = FALSE;
    portENTER_CRITICAL(&state_spinlock_s);
    if (ota_in_progress_b == TRUE)
    {
        ota_busy_b = TRUE;
    }
    else
    {
        script_reload_in_progress_b = TRUE;
    }
    portEXIT_CRITICAL(&state_spinlock_s);

    if (ota_busy_b == TRUE)
    {
        sync_gate_release(&script_reload_gate_s);
        return STATUS_ERR;
    }

    return STATUS_OK;
}

static void release_script_reload_gate(void)
{
    cleanup_script_reload_gate_state();
    sync_gate_release(&script_reload_gate_s);
}

static void handle_script_reload_event_on_engine(BOOL rollback_b, BOOL sync_waiter_b)
{
    STATUS_E rel_e = perform_script_reload_on_engine(rollback_b);
    if (sync_waiter_b == TRUE)
    {
        sync_gate_complete_on_engine(&script_reload_gate_s, rel_e);
    }
}

static STATUS_E execute_synchronous_script_reload_locked(BOOL rollback_b, const CHAR** pp_out_active_slot_c)
{
    if (pp_out_active_slot_c != NULL)
    {
        *pp_out_active_slot_c = "uninitialized";
    }

    CLOCK_EVENT_T evt_s = {0};
    evt_s.type_e                                = CLOCK_EVT_SCRIPT_RELOAD;
    evt_s.data_u.script_reload_s.rollback_b     = rollback_b;
    evt_s.data_u.script_reload_s.sync_waiter_b  = TRUE;

    STATUS_E rel_status_e = STATUS_ERR;
    STATUS_E wait_e = sync_gate_post_and_wait(
        &script_reload_gate_s,
        &evt_s,
        pdMS_TO_TICKS(250),
        CLOCK_SCRIPT_RELOAD_WAIT_MS,
        &rel_status_e
    );
    if (wait_e < STATUS_OK)
    {
        return wait_e;
    }

    if (pp_out_active_slot_c != NULL)
    {
        *pp_out_active_slot_c = CLOCK_ENGINE_get_active_slot_name();
    }

    release_script_reload_gate();
    return rel_status_e;
}

static void dispatch_clock_event(const CLOCK_EVENT_T* p_evt_s)
{
    switch (p_evt_s->type_e)
    {
        case CLOCK_EVT_TICK_1S:
        {
            CLOCK_DATETIME_T now_dt_s = {0};
            CLOCK_ENGINE_get_datetime(&now_dt_s);
            (void)LUAU_RUNTIME_on_tick(&now_dt_s);
            break;
        }

        case CLOCK_EVT_BUTTON:
            (void)LUAU_RUNTIME_on_button(
                p_evt_s->data_u.button_s.button_e,
                p_evt_s->data_u.button_s.event_e
            );
            break;

        case CLOCK_EVT_AMBIENT:
            (void)LUAU_RUNTIME_on_ambient(p_evt_s->data_u.ambient_s.brightness_pct_u8);
            break;

        case CLOCK_EVT_WIFI_STATE:
        {
            CLOCK_NET_STATE_T net_s = p_evt_s->data_u.wifi_state_s;
            net_s.jp1_mode_e = engine_jp1_mode_e;

            portENTER_CRITICAL(&state_spinlock_s);
            cached_net_state_s = net_s;
            portEXIT_CRITICAL(&state_spinlock_s);

            (void)LUAU_RUNTIME_on_net_state(&net_s);
            break;
        }

        case CLOCK_EVT_TIME_SYNC:
        {
            handle_time_sync_event(
                p_evt_s->data_u.time_sync_s.epoch_i64,
                p_evt_s->data_u.time_sync_s.update_rtc_b,
                p_evt_s->data_u.time_sync_s.use_local_ymdhms_b,
                &p_evt_s->data_u.time_sync_s.local_ymdhms_s
            );
            CLOCK_DATETIME_T now_dt_s = {0};
            CLOCK_ENGINE_get_datetime(&now_dt_s);
            (void)LUAU_RUNTIME_on_tick(&now_dt_s);
            break;
        }

        case CLOCK_EVT_SCRIPT_RELOAD:
            handle_script_reload_event_on_engine(
                p_evt_s->data_u.script_reload_s.rollback_b,
                p_evt_s->data_u.script_reload_s.sync_waiter_b
            );
            break;

        case CLOCK_EVT_APP_HTTP_REQ:
            handle_app_http_event_on_engine(p_evt_s->data_u.p_http_req_s);
            break;

        case CLOCK_EVT_SET_JP1_MODE:
        {
            (void)switch_jp1_hardware_mode(p_evt_s->data_u.jp1_mode_e);

            CLOCK_NET_STATE_T net_s = {0};
            CLOCK_ENGINE_get_net_state(&net_s);
            (void)LUAU_RUNTIME_on_net_state(&net_s);

            if (engine_jp1_mode_e == SHELL_JP1_SENSOR)
            {
                last_ambient_pct_u8 = 0xFFu;
                sample_and_push_ambient_now(TRUE);
            }
            break;
        }

        case CLOCK_EVT_NET_REQUEST:
        {
            if (p_evt_s->data_u.net_req_s.req_type_e == CLOCK_NET_REQ_SET_PORTAL)
            {
                (void)NETWORKING_set_portal(
                    p_evt_s->data_u.net_req_s.enabled_b,
                    p_evt_s->data_u.net_req_s.force_ap_b
                );
            }
            else if (p_evt_s->data_u.net_req_s.req_type_e == CLOCK_NET_REQ_SYNC)
            {
                (void)NETWORKING_request_ntp_sync();
            }
            else if (p_evt_s->data_u.net_req_s.req_type_e == CLOCK_NET_REQ_UPDATE_HOSTNAME)
            {
                SHELL_CONFIG_T cfg_s = {0};
                SHELL_CONFIG_copy(&cfg_s);
                (void)NETWORKING_update_hostname(cfg_s.hostname_c);
            }
            break;
        }

        default:
            break;
    }
}

static void task_clock_engine(void* p_params)
{
    (void)p_params;

    engine_wants_frames_b = FALSE;
    (void)LUAU_RUNTIME_init();
    CLOCK_ENGINE_seed_luau_state();
    (void)LUAU_RUNTIME_on_render(0.0f, &engine_wants_frames_b);

    /* Confirm clean boot to ESP-IDF OTA bootloader when rollback is enabled. */
    (void)esp_ota_mark_app_valid_cancel_rollback();

    engine_last_render_us_i64 = esp_timer_get_time();

    for (;;)
    {
        TickType_t frame_timeout_ticks = (engine_wants_frames_b == TRUE)
            ? pdMS_TO_TICKS(CLOCK_FRAME_ACTIVE_MS)
            : pdMS_TO_TICKS(CLOCK_FRAME_IDLE_MS);

        CLOCK_EVENT_T event_s = {0};
        if (xQueueReceive(engine_queue_s, &event_s, frame_timeout_ticks) == pdTRUE)
        {
            dispatch_clock_event(&event_s);

            for (INT32 drained_i32 = 0; drained_i32 < CLOCK_MAX_DRAIN_PER_CYCLE; drained_i32++)
            {
                if (xQueueReceive(engine_queue_s, &event_s, 0) != pdTRUE)
                {
                    break;
                }
                dispatch_clock_event(&event_s);
            }
        }

        if (engine_jp1_mode_e == SHELL_JP1_SENSOR && AMBIENT_is_initialized() == TRUE)
        {
            UINT64 now_ms_u64 = TIMER_GetTickMs();
            if ((now_ms_u64 - last_ambient_ms_u64) >= CLOCK_AMBIENT_INTERVAL_MS)
            {
                sample_and_push_ambient_now(FALSE);
            }
        }

        INT64 now_us_i64 = esp_timer_get_time();
        INT64 delta_us_i64 = now_us_i64 - engine_last_render_us_i64;
        engine_last_render_us_i64 = now_us_i64;
        if (delta_us_i64 < 0)
        {
            delta_us_i64 = 0;
        }

        FLOAT32 dt_sec_f32 = (FLOAT32)delta_us_i64 / 1000000.0f;
        if (dt_sec_f32 > 1.0f)
        {
            dt_sec_f32 = 1.0f;
        }

        (void)LUAU_RUNTIME_on_render(dt_sec_f32, &engine_wants_frames_b);
    }
}

/*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/
/*][ GLOBAL : Function Definitions ][*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/
/*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/

STATUS_E CLOCK_ENGINE_post_event(const CLOCK_EVENT_T* p_event_s, TickType_t wait_ticks)
{
    if (p_event_s == NULL)
    {
        return STATUS_NULL_PTR;
    }
    if (engine_queue_s == NULL)
    {
        return STATUS_QUEUE_ERROR;
    }

    return (xQueueSend(engine_queue_s, p_event_s, wait_ticks) == pdTRUE)
        ? STATUS_OK
        : STATUS_QUEUE_ERROR;
}

void CLOCK_ENGINE_get_datetime(CLOCK_DATETIME_T* p_out_dt_s)
{
    if (p_out_dt_s == NULL)
    {
        return;
    }

    time_t now_epoch = 0;
    time(&now_epoch);

    struct tm local_tm_s = {0};
    localtime_r(&now_epoch, &local_tm_s);

    p_out_dt_s->year_i32      = (INT32)(local_tm_s.tm_year + 1900);
    p_out_dt_s->month_u8      = (UINT8)(local_tm_s.tm_mon + 1);
    p_out_dt_s->day_u8        = (UINT8)local_tm_s.tm_mday;
    p_out_dt_s->hour_u8       = (UINT8)local_tm_s.tm_hour;
    p_out_dt_s->min_u8        = (UINT8)local_tm_s.tm_min;
    p_out_dt_s->sec_u8        = (UINT8)local_tm_s.tm_sec;
    p_out_dt_s->wday_u8       = (UINT8)local_tm_s.tm_wday;
    p_out_dt_s->valid_b       = system_time_valid_b;
    p_out_dt_s->battery_low_b = RTC_is_battery_low();
}

void CLOCK_ENGINE_get_net_state(CLOCK_NET_STATE_T* p_out_state_s)
{
    if (p_out_state_s == NULL)
    {
        return;
    }

    portENTER_CRITICAL(&state_spinlock_s);
    *p_out_state_s = cached_net_state_s;
    portEXIT_CRITICAL(&state_spinlock_s);

    SHELL_CONFIG_T cfg_s = {0};
    SHELL_CONFIG_copy(&cfg_s);
    p_out_state_s->has_saved_credentials_b = (cfg_s.wifi_ssid_c[0] != '\0') ? TRUE : FALSE;
    if (p_out_state_s->sta_connected_b == FALSE && p_out_state_s->ap_active_b == FALSE)
    {
        memset(p_out_state_s->ssid_c, 0, sizeof(p_out_state_s->ssid_c));
        strncpy(p_out_state_s->ssid_c, cfg_s.wifi_ssid_c, sizeof(p_out_state_s->ssid_c) - 1u);
    }
}

void CLOCK_ENGINE_get_diag_snapshot(CLOCK_DIAG_SNAPSHOT_T* p_out_s)
{
    if (p_out_s == NULL)
    {
        return;
    }

    memset(p_out_s, 0, sizeof(*p_out_s));

    const BUILD_INFO_T* p_build_s = BUILD_INFO_get();
    if (p_build_s != NULL)
    {
        p_out_s->build_s = *p_build_s;
    }

    time_t now_epoch = 0;
    time(&now_epoch);
    p_out_s->epoch_i64     = (INT64)now_epoch;
    p_out_s->uptime_ms_u64 = TIMER_GetTickMs();

    CLOCK_ENGINE_get_datetime(&p_out_s->datetime_s);
    CLOCK_ENGINE_get_net_state(&p_out_s->net_s);

    SHELL_CONFIG_copy(&p_out_s->config_s);
    p_out_s->wifi_has_password_b = (p_out_s->config_s.wifi_pass_c[0] != '\0') ? TRUE : FALSE;
    memset(p_out_s->config_s.wifi_pass_c, 0, sizeof(p_out_s->config_s.wifi_pass_c));

    const CHAR* p_slot_c = LUAU_RUNTIME_get_active_slot_name();
    if (p_slot_c != NULL)
    {
        strncpy(p_out_s->active_slot_c, p_slot_c, sizeof(p_out_s->active_slot_c) - 1u);
    }

    LUAU_RUNTIME_get_heap_usage(
        &p_out_s->luau_heap_live_bytes,
        &p_out_s->luau_heap_peak_bytes,
        &p_out_s->luau_heap_limit_bytes
    );

    size_t log_bytes = LUAU_RUNTIME_get_recent_logs(p_out_s->luau_logs_c, sizeof(p_out_s->luau_logs_c));
    if (log_bytes > 0u)
    {
        UINT32 lines_u32 = 1u;
        for (size_t idx = 0u; idx < log_bytes; idx++)
        {
            if (p_out_s->luau_logs_c[idx] == '\n')
            {
                lines_u32++;
            }
        }
        p_out_s->luau_log_count_u32 = lines_u32;
    }

    p_out_s->storage_mounted_b = STORAGE_is_mounted();
    if (p_out_s->storage_mounted_b == TRUE)
    {
        (void)STORAGE_get_info(&p_out_s->storage_total_bytes, &p_out_s->storage_used_bytes);
        (void)STORAGE_get_slot_bundle_size(STORAGE_SLOT_CURRENT, &p_out_s->current_bundle_bytes);
        p_out_s->has_last_good_b = STORAGE_slot_has_entry(STORAGE_SLOT_LAST_GOOD);
    }

    p_out_s->free_heap_bytes     = esp_get_free_heap_size();
    p_out_s->min_free_heap_bytes = esp_get_minimum_free_heap_size();
}

STATUS_E CLOCK_ENGINE_refresh_timezone(void)
{
    CLOCK_EVENT_T evt_s = {0};
    evt_s.type_e                                = CLOCK_EVT_TIME_SYNC;
    evt_s.data_u.time_sync_s.epoch_i64          = 0;
    evt_s.data_u.time_sync_s.update_rtc_b       = FALSE;
    evt_s.data_u.time_sync_s.use_local_ymdhms_b = FALSE;
    return CLOCK_ENGINE_post_event(&evt_s, pdMS_TO_TICKS(100));
}

STATUS_E CLOCK_ENGINE_sync_time_ymdhms(const CLOCK_DATETIME_T* p_local_dt_s)
{
    if (p_local_dt_s == NULL)
    {
        return STATUS_NULL_PTR;
    }

    CLOCK_EVENT_T evt_s = {0};
    evt_s.type_e                                = CLOCK_EVT_TIME_SYNC;
    evt_s.data_u.time_sync_s.epoch_i64          = 0;
    evt_s.data_u.time_sync_s.update_rtc_b       = TRUE;
    evt_s.data_u.time_sync_s.use_local_ymdhms_b = TRUE;
    evt_s.data_u.time_sync_s.local_ymdhms_s     = *p_local_dt_s;
    return CLOCK_ENGINE_post_event(&evt_s, pdMS_TO_TICKS(100));
}

STATUS_E CLOCK_ENGINE_invoke_app_http(
    const CHAR* p_method_c,
    const CHAR* p_path_c,
    const CHAR* p_body_c,
    size_t body_len,
    UINT16* p_out_status_u16,
    CHAR* p_out_content_type_c,
    size_t ct_cap,
    CHAR** pp_out_body_c,
    size_t* p_out_body_len
)
{
    if (p_method_c == NULL || p_path_c == NULL ||
        p_out_status_u16 == NULL || p_out_content_type_c == NULL || ct_cap == 0u ||
        pp_out_body_c == NULL || p_out_body_len == NULL)
    {
        return STATUS_NULL_PTR;
    }

    *p_out_status_u16 = 500u;
    (void)snprintf(p_out_content_type_c, ct_cap, "application/json");
    *pp_out_body_c  = NULL;
    *p_out_body_len = 0u;

    if (body_len > CLOCK_APP_HTTP_MAX_BODY_BYTES || (body_len > 0u && p_body_c == NULL))
    {
        *p_out_status_u16 = 413u;
        return STATUS_ERR_PARAM;
    }

    if (task_clock_engine_s != NULL && xTaskGetCurrentTaskHandle() == task_clock_engine_s)
    {
        CLOCK_APP_HTTP_REQ_T local_req_s = {0};
        local_req_s.p_method_c      = p_method_c;
        local_req_s.p_path_c        = p_path_c;
        local_req_s.p_body_c        = (p_body_c != NULL) ? p_body_c : "";
        local_req_s.body_len        = body_len;
        local_req_s.resp_status_u16 = 500u;
        (void)snprintf(
            local_req_s.resp_content_type_c,
            sizeof(local_req_s.resp_content_type_c),
            "application/json"
        );

        STATUS_E http_e = LUAU_RUNTIME_on_http(&local_req_s);
        *p_out_status_u16 = local_req_s.resp_status_u16;
        if (local_req_s.resp_content_type_c[0] != '\0')
        {
            (void)snprintf(p_out_content_type_c, ct_cap, "%s", local_req_s.resp_content_type_c);
        }
        *pp_out_body_c  = local_req_s.p_resp_body_c;
        *p_out_body_len = local_req_s.resp_body_len;
        return (local_req_s.p_resp_body_c != NULL) ? STATUS_OK : http_e;
    }

    STATUS_E gate_e = sync_gate_acquire(&app_http_gate_s, CLOCK_APP_HTTP_GATE_WAIT_MS);
    if (gate_e < STATUS_OK)
    {
        if (gate_e == STATUS_QUEUE_ERROR)
        {
            *p_out_status_u16 = 503u;
        }
        return gate_e;
    }

    memset(&app_http_shared_req_s, 0, sizeof(app_http_shared_req_s));

    memset(app_http_method_c, 0, sizeof(app_http_method_c));
    strncpy(app_http_method_c, p_method_c, sizeof(app_http_method_c) - 1u);

    memset(app_http_path_c, 0, sizeof(app_http_path_c));
    strncpy(app_http_path_c, p_path_c, sizeof(app_http_path_c) - 1u);

    p_app_http_req_body_c = NULL;
    if (body_len > 0u)
    {
        p_app_http_req_body_c = (CHAR*)malloc(body_len + 1u);
        if (p_app_http_req_body_c == NULL)
        {
            sync_gate_release(&app_http_gate_s);
            *p_out_status_u16 = 500u;
            return STATUS_ERR;
        }
        memcpy(p_app_http_req_body_c, p_body_c, body_len);
        p_app_http_req_body_c[body_len] = '\0';
    }

    app_http_shared_req_s.p_method_c      = app_http_method_c;
    app_http_shared_req_s.p_path_c        = app_http_path_c;
    app_http_shared_req_s.p_body_c        = (p_app_http_req_body_c != NULL) ? p_app_http_req_body_c : "";
    app_http_shared_req_s.body_len        = body_len;
    app_http_shared_req_s.resp_status_u16 = 500u;
    (void)snprintf(
        app_http_shared_req_s.resp_content_type_c,
        sizeof(app_http_shared_req_s.resp_content_type_c),
        "application/json"
    );

    CLOCK_EVENT_T evt_s = {0};
    evt_s.type_e              = CLOCK_EVT_APP_HTTP_REQ;
    evt_s.data_u.p_http_req_s = &app_http_shared_req_s;

    STATUS_E wait_e = sync_gate_post_and_wait(
        &app_http_gate_s,
        &evt_s,
        pdMS_TO_TICKS(CLOCK_APP_HTTP_QUEUE_WAIT_MS),
        CLOCK_APP_HTTP_EXEC_WAIT_MS,
        NULL
    );
    if (wait_e == STATUS_QUEUE_ERROR)
    {
        *p_out_status_u16 = 503u;
        return STATUS_QUEUE_ERROR;
    }
    if (wait_e < STATUS_OK)
    {
        *p_out_status_u16 = 504u;
        return STATUS_ERR;
    }

    if (p_app_http_req_body_c != NULL)
    {
        free(p_app_http_req_body_c);
        p_app_http_req_body_c = NULL;
    }

    *p_out_status_u16 = app_http_shared_req_s.resp_status_u16;
    if (app_http_shared_req_s.resp_content_type_c[0] != '\0')
    {
        (void)snprintf(p_out_content_type_c, ct_cap, "%s", app_http_shared_req_s.resp_content_type_c);
    }
    *pp_out_body_c  = app_http_shared_req_s.p_resp_body_c;
    *p_out_body_len = app_http_shared_req_s.resp_body_len;

    app_http_shared_req_s.p_resp_body_c = NULL;
    app_http_shared_req_s.resp_body_len = 0u;

    sync_gate_release(&app_http_gate_s);
    return STATUS_OK;
}

STATUS_E CLOCK_ENGINE_apply_jp1_mode(SHELL_JP1_MODE_E mode_e)
{
    SHELL_JP1_MODE_E normalized_e = (mode_e == SHELL_JP1_SENSOR) ? SHELL_JP1_SENSOR : SHELL_JP1_BUTTON;

    /* If called from another task after engine startup, serialize via engine_queue. */
    if (task_clock_engine_s != NULL && xTaskGetCurrentTaskHandle() != task_clock_engine_s)
    {
        CLOCK_EVENT_T evt_s = {0};
        evt_s.type_e            = CLOCK_EVT_SET_JP1_MODE;
        evt_s.data_u.jp1_mode_e = normalized_e;
        return CLOCK_ENGINE_post_event(&evt_s, pdMS_TO_TICKS(100));
    }

    return switch_jp1_hardware_mode(normalized_e);
}

STATUS_E CLOCK_ENGINE_request_portal(BOOL enabled_b, BOOL force_ap_b)
{
    CLOCK_EVENT_T evt_s = {0};
    evt_s.type_e                        = CLOCK_EVT_NET_REQUEST;
    evt_s.data_u.net_req_s.req_type_e   = CLOCK_NET_REQ_SET_PORTAL;
    evt_s.data_u.net_req_s.enabled_b    = (enabled_b == TRUE) ? TRUE : FALSE;
    evt_s.data_u.net_req_s.force_ap_b   = (force_ap_b == TRUE) ? TRUE : FALSE;
    return CLOCK_ENGINE_post_event(&evt_s, 0);
}

STATUS_E CLOCK_ENGINE_request_net_sync(void)
{
    CLOCK_EVENT_T evt_s = {0};
    evt_s.type_e                        = CLOCK_EVT_NET_REQUEST;
    evt_s.data_u.net_req_s.req_type_e   = CLOCK_NET_REQ_SYNC;
    return CLOCK_ENGINE_post_event(&evt_s, 0);
}

STATUS_E CLOCK_ENGINE_request_hostname_update(void)
{
    CLOCK_EVENT_T evt_s = {0};
    evt_s.type_e                        = CLOCK_EVT_NET_REQUEST;
    evt_s.data_u.net_req_s.req_type_e   = CLOCK_NET_REQ_UPDATE_HOSTNAME;
    return CLOCK_ENGINE_post_event(&evt_s, pdMS_TO_TICKS(100));
}

const CHAR* CLOCK_ENGINE_wifi_mode_to_str(CLOCK_WIFI_MODE_E mode_e)
{
    switch (mode_e)
    {
        case CLOCK_WIFI_OFF:        return "off";
        case CLOCK_WIFI_CONNECTING: return "connecting";
        case CLOCK_WIFI_CONNECTED:  return "connected";
        case CLOCK_WIFI_AP_PORTAL:  return "ap_portal";
        case CLOCK_WIFI_ERROR:      return "error";
        default:                    return "off";
    }
}

STATUS_E CLOCK_ENGINE_apply_shell_config(
    const CLOCK_SHELL_CONFIG_UPDATE_T* p_upd_s,
    SHELL_CONFIG_T* p_out_saved_s
)
{
    if (p_upd_s == NULL)
    {
        return STATUS_NULL_PTR;
    }

    SHELL_CONFIG_T old_cfg_s = {0};
    SHELL_CONFIG_copy(&old_cfg_s);
    SHELL_CONFIG_T new_cfg_s = old_cfg_s;

    if (p_upd_s->set_wifi_ssid_b == TRUE)
    {
        memset(new_cfg_s.wifi_ssid_c, 0, sizeof(new_cfg_s.wifi_ssid_c));
        strncpy(new_cfg_s.wifi_ssid_c, p_upd_s->wifi_ssid_c, sizeof(new_cfg_s.wifi_ssid_c) - 1u);
    }

    if (p_upd_s->set_wifi_pass_b == TRUE)
    {
        memset(new_cfg_s.wifi_pass_c, 0, sizeof(new_cfg_s.wifi_pass_c));
        strncpy(new_cfg_s.wifi_pass_c, p_upd_s->wifi_pass_c, sizeof(new_cfg_s.wifi_pass_c) - 1u);
    }

    if (p_upd_s->set_hostname_b == TRUE)
    {
        SHELL_CONFIG_sanitize_hostname(
            p_upd_s->hostname_c,
            new_cfg_s.hostname_c,
            sizeof(new_cfg_s.hostname_c)
        );
    }

    if (p_upd_s->set_jp1_mode_b == TRUE)
    {
        new_cfg_s.jp1_mode_e = (p_upd_s->jp1_mode_e == SHELL_JP1_SENSOR)
            ? SHELL_JP1_SENSOR
            : SHELL_JP1_BUTTON;
    }

    if (p_upd_s->set_tz_posix_b == TRUE && p_upd_s->tz_posix_c[0] != '\0')
    {
        memset(new_cfg_s.tz_posix_c, 0, sizeof(new_cfg_s.tz_posix_c));
        strncpy(new_cfg_s.tz_posix_c, p_upd_s->tz_posix_c, sizeof(new_cfg_s.tz_posix_c) - 1u);
    }

    if (p_upd_s->set_ntp_server_b == TRUE && p_upd_s->ntp_server_c[0] != '\0')
    {
        memset(new_cfg_s.ntp_server_c, 0, sizeof(new_cfg_s.ntp_server_c));
        strncpy(new_cfg_s.ntp_server_c, p_upd_s->ntp_server_c, sizeof(new_cfg_s.ntp_server_c) - 1u);
    }

    STATUS_E save_e = SHELL_CONFIG_save(&new_cfg_s);
    if (save_e < STATUS_OK && save_e != STATUS_NO_CHANGE)
    {
        return save_e;
    }

    if (strcmp(old_cfg_s.hostname_c, new_cfg_s.hostname_c) != 0)
    {
        (void)CLOCK_ENGINE_request_hostname_update();
    }
    if (old_cfg_s.jp1_mode_e != new_cfg_s.jp1_mode_e)
    {
        (void)CLOCK_ENGINE_apply_jp1_mode(new_cfg_s.jp1_mode_e);
    }
    if (p_upd_s->suppress_tz_refresh_b != TRUE &&
        strcmp(old_cfg_s.tz_posix_c, new_cfg_s.tz_posix_c) != 0)
    {
        (void)CLOCK_ENGINE_refresh_timezone();
    }

    if (p_out_saved_s != NULL)
    {
        *p_out_saved_s = new_cfg_s;
    }

    return STATUS_OK;
}

BOOL CLOCK_ENGINE_is_ota_in_progress(void)
{
    BOOL active_b = FALSE;
    portENTER_CRITICAL(&state_spinlock_s);
    active_b = ota_in_progress_b;
    portEXIT_CRITICAL(&state_spinlock_s);
    return active_b;
}

BOOL CLOCK_ENGINE_try_begin_ota(void)
{
    STORAGE_lock();
    BOOL staging_b = STORAGE_is_staging_active();
    BOOL acquired_b = FALSE;

    portENTER_CRITICAL(&state_spinlock_s);
    if (ota_in_progress_b == FALSE && script_reload_in_progress_b == FALSE && staging_b == FALSE)
    {
        ota_in_progress_b = TRUE;
        acquired_b = TRUE;
    }
    portEXIT_CRITICAL(&state_spinlock_s);

    STORAGE_unlock();
    return acquired_b;
}

void CLOCK_ENGINE_end_ota(void)
{
    portENTER_CRITICAL(&state_spinlock_s);
    ota_in_progress_b = FALSE;
    portEXIT_CRITICAL(&state_spinlock_s);
}

BOOL CLOCK_ENGINE_is_valid_bundle_filename(const CHAR* p_filename_c)
{
    return STORAGE_is_valid_bundle_filename(p_filename_c);
}

STATUS_E CLOCK_ENGINE_bundle_begin(size_t total_bytes)
{
    STORAGE_lock();
    BOOL busy_b = FALSE;
    portENTER_CRITICAL(&state_spinlock_s);
    busy_b = (ota_in_progress_b == TRUE || script_reload_in_progress_b == TRUE) ? TRUE : FALSE;
    portEXIT_CRITICAL(&state_spinlock_s);

    if (busy_b == TRUE)
    {
        STORAGE_unlock();
        return STATUS_ERR;
    }
    STATUS_E status_e = STORAGE_staging_begin(total_bytes);
    STORAGE_unlock();
    return status_e;
}

STATUS_E CLOCK_ENGINE_bundle_write_chunk(
    const CHAR* p_filename_c,
    size_t offset,
    const UINT8* p_data_u8,
    size_t len
)
{
    if (CLOCK_ENGINE_is_ota_in_progress() == TRUE)
    {
        return STATUS_ERR;
    }
    return STORAGE_staging_write_chunk(p_filename_c, offset, p_data_u8, len);
}

STATUS_E CLOCK_ENGINE_bundle_commit(void)
{
    if (task_clock_engine_s != NULL && xTaskGetCurrentTaskHandle() == task_clock_engine_s)
    {
        if (CLOCK_ENGINE_is_ota_in_progress() == TRUE)
        {
            return STATUS_ERR;
        }
        STATUS_E commit_e = STORAGE_commit_staging_to_current();
        if (commit_e < STATUS_OK)
        {
            return commit_e;
        }
        STATUS_E rel_e = perform_script_reload_on_engine(FALSE);
        if (rel_e < STATUS_OK)
        {
            return rel_e;
        }
        return (strcmp(CLOCK_ENGINE_get_active_slot_name(), "app_current") == 0)
            ? STATUS_OK
            : STATUS_ERR_PARAM;
    }

    STATUS_E gate_e = acquire_script_reload_gate();
    if (gate_e < STATUS_OK)
    {
        return gate_e;
    }

    STATUS_E commit_e = STORAGE_commit_staging_to_current();
    if (commit_e < STATUS_OK)
    {
        release_script_reload_gate();
        return commit_e;
    }

    const CHAR* p_active_slot_c = "uninitialized";
    STATUS_E rel_e = execute_synchronous_script_reload_locked(FALSE, &p_active_slot_c);
    if (rel_e < STATUS_OK)
    {
        return rel_e;
    }

    if (strcmp(p_active_slot_c, "app_current") != 0)
    {
        return STATUS_ERR_PARAM;
    }

    return STATUS_OK;
}

STATUS_E CLOCK_ENGINE_bundle_rollback(void)
{
    if (task_clock_engine_s != NULL && xTaskGetCurrentTaskHandle() == task_clock_engine_s)
    {
        if (CLOCK_ENGINE_is_ota_in_progress() == TRUE)
        {
            return STATUS_ERR;
        }
        if (STORAGE_slot_has_entry(STORAGE_SLOT_LAST_GOOD) != TRUE)
        {
            return STATUS_NO_CHANGE;
        }
        return perform_script_reload_on_engine(TRUE);
    }

    STATUS_E gate_e = acquire_script_reload_gate();
    if (gate_e < STATUS_OK)
    {
        return gate_e;
    }

    if (STORAGE_slot_has_entry(STORAGE_SLOT_LAST_GOOD) != TRUE)
    {
        release_script_reload_gate();
        return STATUS_NO_CHANGE;
    }

    return execute_synchronous_script_reload_locked(TRUE, NULL);
}

STATUS_E CLOCK_ENGINE_bundle_get_slot_file_info(CLOCK_BUNDLE_INFO_T* p_out_info_s)
{
    if (p_out_info_s == NULL)
    {
        return STATUS_NULL_PTR;
    }

    memset(p_out_info_s, 0, sizeof(*p_out_info_s));

    static const CHAR* k_names_c[CLOCK_NUM_BUNDLE_FILES] = {
        "layout.luau",
        "settings_schema.luau",
        "clock.luau",
    };

    const CHAR* p_slot_c = LUAU_RUNTIME_get_active_slot_name();
    if (p_slot_c != NULL)
    {
        strncpy(p_out_info_s->active_slot_c, p_slot_c, sizeof(p_out_info_s->active_slot_c) - 1u);
    }

    p_out_info_s->has_current_b   = STORAGE_slot_has_entry(STORAGE_SLOT_CURRENT);
    p_out_info_s->has_last_good_b = STORAGE_slot_has_entry(STORAGE_SLOT_LAST_GOOD);

    STORAGE_SLOT_E target_slot_e = STORAGE_SLOT_CURRENT;
    BOOL use_fs_slot_b = FALSE;

    if (strcmp(p_out_info_s->active_slot_c, "app_current") == 0 && p_out_info_s->has_current_b == TRUE)
    {
        target_slot_e = STORAGE_SLOT_CURRENT;
        use_fs_slot_b = TRUE;
    }
    else if (strcmp(p_out_info_s->active_slot_c, "app_last_good") == 0 && p_out_info_s->has_last_good_b == TRUE)
    {
        target_slot_e = STORAGE_SLOT_LAST_GOOD;
        use_fs_slot_b = TRUE;
    }
    else if (p_out_info_s->has_current_b == TRUE && strcmp(p_out_info_s->active_slot_c, "rom_fallback") != 0)
    {
        target_slot_e = STORAGE_SLOT_CURRENT;
        use_fs_slot_b = TRUE;
    }

    p_out_info_s->is_rom_fallback_b = (use_fs_slot_b == TRUE) ? FALSE : TRUE;

    for (size_t i = 0u; i < CLOCK_NUM_BUNDLE_FILES; i++)
    {
        strncpy(p_out_info_s->files_s[i].name_c, k_names_c[i], sizeof(p_out_info_s->files_s[i].name_c) - 1u);
        if (use_fs_slot_b == TRUE)
        {
            size_t fsize = 0u;
            if (STORAGE_get_bundle_file_size(target_slot_e, k_names_c[i], &fsize) >= STATUS_OK)
            {
                p_out_info_s->files_s[i].present_b  = TRUE;
                p_out_info_s->files_s[i].size_bytes = fsize;
            }
        }
        else if (strcmp(k_names_c[i], "clock.luau") == 0)
        {
            p_out_info_s->files_s[i].present_b  = TRUE;
            p_out_info_s->files_s[i].size_bytes = FALLBACK_CLOCK_LUAU_LEN;
        }
    }

    return STATUS_OK;
}

STATUS_E CLOCK_ENGINE_bundle_read_active_slice(
    const CHAR* p_filename_c,
    size_t offset,
    UINT8* p_out_buf_u8,
    size_t buf_cap,
    size_t* p_out_read_len,
    size_t* p_out_total_size
)
{
    if (p_out_buf_u8 == NULL || buf_cap == 0u || p_out_read_len == NULL)
    {
        return STATUS_NULL_PTR;
    }
    *p_out_read_len = 0u;
    if (p_out_total_size != NULL)
    {
        *p_out_total_size = 0u;
    }

    if (STORAGE_is_valid_bundle_filename(p_filename_c) == FALSE)
    {
        return STATUS_ERR_PARAM;
    }

    const CHAR* p_slot_c = LUAU_RUNTIME_get_active_slot_name();
    BOOL has_cur_b  = STORAGE_slot_has_entry(STORAGE_SLOT_CURRENT);
    BOOL has_good_b = STORAGE_slot_has_entry(STORAGE_SLOT_LAST_GOOD);

    if (p_slot_c != NULL && strcmp(p_slot_c, "app_current") == 0 && has_cur_b == TRUE)
    {
        return STORAGE_read_bundle_file_slice(
            STORAGE_SLOT_CURRENT,
            p_filename_c,
            offset,
            p_out_buf_u8,
            buf_cap,
            p_out_read_len,
            p_out_total_size
        );
    }

    if (p_slot_c != NULL && strcmp(p_slot_c, "app_last_good") == 0 && has_good_b == TRUE)
    {
        return STORAGE_read_bundle_file_slice(
            STORAGE_SLOT_LAST_GOOD,
            p_filename_c,
            offset,
            p_out_buf_u8,
            buf_cap,
            p_out_read_len,
            p_out_total_size
        );
    }

    if (strcmp(p_filename_c, "clock.luau") != 0)
    {
        return STATUS_ERR;
    }

    if (p_out_total_size != NULL)
    {
        *p_out_total_size = FALLBACK_CLOCK_LUAU_LEN;
    }
    if (offset >= FALLBACK_CLOCK_LUAU_LEN)
    {
        return STATUS_OK;
    }

    size_t avail = FALLBACK_CLOCK_LUAU_LEN - offset;
    size_t to_copy = (avail < buf_cap) ? avail : buf_cap;
    memcpy(p_out_buf_u8, FALLBACK_CLOCK_LUAU_SRC + offset, to_copy);
    *p_out_read_len = to_copy;
    return STATUS_OK;
}

void CLOCK_ENGINE_seed_luau_state(void)
{
    last_ambient_pct_u8 = 0xFFu;

    CLOCK_NET_STATE_T net_s = {0};
    CLOCK_ENGINE_get_net_state(&net_s);
    (void)LUAU_RUNTIME_on_net_state(&net_s);

    CLOCK_DATETIME_T now_dt_s = {0};
    CLOCK_ENGINE_get_datetime(&now_dt_s);
    (void)LUAU_RUNTIME_on_tick(&now_dt_s);

    sample_and_push_ambient_now(TRUE);
}

const CHAR* CLOCK_ENGINE_get_active_slot_name(void)
{
    const CHAR* p_slot_c = LUAU_RUNTIME_get_active_slot_name();
    return (p_slot_c != NULL) ? p_slot_c : "uninitialized";
}

void CLOCK_ENGINE_console_push(
    const CHAR* p_src_c,
    const CHAR* p_level_c,
    const CHAR* p_slot_c,
    const CHAR* p_msg_c
)
{
    CLOCK_CONSOLE_ENTRY_T entry_s = {0};
    entry_s.uptime_ms_u32 = (UINT32)(esp_timer_get_time() / 1000LL);

    const CHAR* p_safe_src_c   = (p_src_c != NULL && p_src_c[0] != '\0') ? p_src_c : "luau";
    const CHAR* p_safe_level_c = (p_level_c != NULL && p_level_c[0] != '\0') ? p_level_c : "info";
    const CHAR* p_safe_slot_c  = (p_slot_c != NULL && p_slot_c[0] != '\0') ? p_slot_c : "shell";

    strncpy(entry_s.src_c, p_safe_src_c, sizeof(entry_s.src_c) - 1u);
    strncpy(entry_s.level_c, p_safe_level_c, sizeof(entry_s.level_c) - 1u);
    strncpy(entry_s.slot_c, p_safe_slot_c, sizeof(entry_s.slot_c) - 1u);
    sanitize_console_single_line(p_msg_c, FALSE, entry_s.msg_c, sizeof(entry_s.msg_c));

    portENTER_CRITICAL(&console_spinlock_s);
    entry_s.seq_u32 = console_next_seq_u32++;
    if (console_next_seq_u32 == 0u)
    {
        console_next_seq_u32 = 1u;
    }
    console_ring_s[console_head_u32] = entry_s;
    console_head_u32 = (console_head_u32 + 1u) % CLOCK_CONSOLE_RING_CAP;
    if (console_count_u32 < CLOCK_CONSOLE_RING_CAP)
    {
        console_count_u32++;
    }
    portEXIT_CRITICAL(&console_spinlock_s);
}

UINT32 CLOCK_ENGINE_console_read_since(
    UINT32 last_seq_u32,
    CLOCK_CONSOLE_ENTRY_T* p_out_entries_s,
    UINT32 max_entries_u32,
    UINT32* p_out_latest_seq_u32
)
{
    UINT32 copied_u32 = 0u;

    portENTER_CRITICAL(&console_spinlock_s);
    UINT32 latest_u32 = (console_next_seq_u32 > 1u) ? (console_next_seq_u32 - 1u) : 0u;
    if (p_out_latest_seq_u32 != NULL)
    {
        *p_out_latest_seq_u32 = latest_u32;
    }

    if (p_out_entries_s != NULL && max_entries_u32 > 0u && console_count_u32 > 0u)
    {
        UINT32 start_u32 = (console_head_u32 + CLOCK_CONSOLE_RING_CAP - console_count_u32) % CLOCK_CONSOLE_RING_CAP;
        for (UINT32 i = 0u; i < console_count_u32; i++)
        {
            UINT32 idx_u32 = (start_u32 + i) % CLOCK_CONSOLE_RING_CAP;
            if (console_ring_s[idx_u32].seq_u32 > last_seq_u32)
            {
                p_out_entries_s[copied_u32++] = console_ring_s[idx_u32];
                if (copied_u32 >= max_entries_u32)
                {
                    break;
                }
            }
        }
    }
    portEXIT_CRITICAL(&console_spinlock_s);

    return copied_u32;
}

void CLOCK_ENGINE_console_set_engine_mirror(BOOL enabled_b)
{
    console_engine_mirror_b = (enabled_b == TRUE) ? TRUE : FALSE;
}

BOOL CLOCK_ENGINE_console_get_engine_mirror(void)
{
    return console_engine_mirror_b;
}

void CLOCK_ENGINE_console_clear(void)
{
    portENTER_CRITICAL(&console_spinlock_s);
    console_head_u32  = 0u;
    console_count_u32 = 0u;
    portEXIT_CRITICAL(&console_spinlock_s);
}

void app_main(void)
{
    /* Pull GPIO7 low immediately so Q1 level shifter does not glitch WS2812B strip. */
    RGB_LED_pin_preinit_low();

    orig_vprintf_fn = esp_log_set_vprintf(&console_vprintf_tee);
    if (orig_vprintf_fn == NULL)
    {
        orig_vprintf_fn = &vprintf;
    }

    esp_err_t nvs_err = nvs_flash_init();
    if (nvs_err == ESP_ERR_NVS_NO_FREE_PAGES || nvs_err == ESP_ERR_NVS_NEW_VERSION_FOUND)
    {
        ESP_ERROR_CHECK(nvs_flash_erase());
        nvs_err = nvs_flash_init();
    }
    ESP_ERROR_CHECK(nvs_err);

    (void)SHELL_CONFIG_init();
    SHELL_CONFIG_T cfg_s = {0};
    SHELL_CONFIG_copy(&cfg_s);

    BUILD_INFO_log_banner();

    (void)STORAGE_init();

    engine_queue_s = xQueueCreate(CLOCK_ENGINE_QUEUE_DEPTH, sizeof(CLOCK_EVENT_T));
    configASSERT(engine_queue_s != NULL);

    sync_gate_init(&app_http_gate_s, &cleanup_app_http_gate_payload);
    sync_gate_init(&script_reload_gate_s, &cleanup_script_reload_gate_state);

    init_default_net_state(&cfg_s);
    (void)NETWORKING_init();

    (void)RGB_LED_Init();
    (void)INDICATOR_init();

    (void)RTC_init(PCF85263A_ADDR_7BIT);
    init_system_clock_from_rtc_or_fallback(&cfg_s);

    /* Configure LIGHT pin ownership before initializing button GPIOs once at boot. */
    BUTTON_set_light_pin_enabled((cfg_s.jp1_mode_e == SHELL_JP1_SENSOR) ? FALSE : TRUE);
    (void)BUTTON_init();
    (void)switch_jp1_hardware_mode(cfg_s.jp1_mode_e);

    esp_timer_create_args_t timer_20ms_args_s = {0};
    timer_20ms_args_s.callback = &timer_20ms_callback;
    timer_20ms_args_s.name     = "wc_20ms";
    ESP_ERROR_CHECK(esp_timer_create(&timer_20ms_args_s, &timer_20ms_handle_s));
    ESP_ERROR_CHECK(esp_timer_start_periodic(timer_20ms_handle_s, CLOCK_TIMER_20MS_PERIOD_US));

    esp_timer_create_args_t timer_1sec_args_s = {0};
    timer_1sec_args_s.callback = &timer_1sec_callback;
    timer_1sec_args_s.name     = "wc_1sec";
    ESP_ERROR_CHECK(esp_timer_create(&timer_1sec_args_s, &timer_1sec_handle_s));
    ESP_ERROR_CHECK(esp_timer_start_periodic(timer_1sec_handle_s, CLOCK_TIMER_1SEC_PERIOD_US));

    BaseType_t task_ok = xTaskCreate(
        &task_clock_engine,
        "clock_engine",
        CLOCK_ENGINE_TASK_STACK_BYTES,
        NULL,
        CLOCK_ENGINE_TASK_PRIO,
        &task_clock_engine_s
    );
    configASSERT(task_ok == pdPASS);

    (void)SERIAL_CMD_init();
}
