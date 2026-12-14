/*==============================================================================
 *==============================================================================
 * NAME:
 *      shell_rpc.c
 *
 * PURPOSE:
 *      Transport-neutral JSON validator, command dispatcher, and response DTO
 *      builder shared between WebSerial (@WC_REQ) and Portal HTTP (/api/system).
 *
 * DEPENDENCIES:
 *      shell_rpc.h
 *      cJSON.h
 *      mbedtls/base64.h
 *      clock_events.h
 *      shell_config.h
 *
 *==============================================================================
 * (C) Andrew Bright 2026, github.com/e5h
 *==============================================================================
 *=============================================================================*/

/*=============================================================================*/
/*][ Include Files ][==========================================================*/
/*=============================================================================*/

#include "shell_rpc.h"

#include <stdlib.h>
#include <string.h>

#include "cJSON.h"
#include "mbedtls/base64.h"

#include "clock_events.h"
#include "shell_config.h"

/*=============================================================================*/
/*][ LOCAL : Helper Functions ][===============================================*/
/*=============================================================================*/

static void init_rpc_result(SHELL_RPC_RESULT_T* p_out_res_s)
{
    memset(p_out_res_s, 0, sizeof(*p_out_res_s));
    p_out_res_s->ok_b                = FALSE;
    p_out_res_s->http_status_u16     = 500u;
    p_out_res_s->p_http_status_str_c = "500 Internal Server Error";
    p_out_res_s->p_err_code_c        = "internal_error";
    p_out_res_s->p_resp_json         = NULL;
}

static STATUS_E set_rpc_error(
    SHELL_RPC_RESULT_T* p_out_res_s,
    UINT16 http_status_u16,
    const CHAR* p_err_code_c
)
{
    const CHAR* p_status_str_c       = SHELL_RPC_http_status_to_str(http_status_u16);
    p_out_res_s->ok_b                = FALSE;
    p_out_res_s->http_status_u16     = http_status_u16;
    p_out_res_s->p_http_status_str_c = (p_status_str_c != NULL) ? p_status_str_c : "500 Internal Server Error";
    p_out_res_s->p_err_code_c        = (p_err_code_c != NULL) ? p_err_code_c : "error";
    p_out_res_s->p_resp_json         = NULL;
    return STATUS_ERR;
}

static STATUS_E set_rpc_ok(SHELL_RPC_RESULT_T* p_out_res_s, cJSON* p_resp_json)
{
    if (p_resp_json == NULL)
    {
        return set_rpc_error(p_out_res_s, 500u, "out_of_memory");
    }

    p_out_res_s->ok_b                = TRUE;
    p_out_res_s->http_status_u16     = 200u;
    p_out_res_s->p_http_status_str_c = "200 OK";
    p_out_res_s->p_err_code_c        = NULL;
    p_out_res_s->p_resp_json         = p_resp_json;
    return STATUS_OK;
}

/*=============================================================================*/
/*][ GLOBAL : Function Definitions ][==========================================*/
/*=============================================================================*/

const CHAR* SHELL_RPC_http_status_to_str(UINT16 status_u16)
{
    switch (status_u16)
    {
        case 200u: return "200 OK";
        case 201u: return "201 Created";
        case 204u: return "204 No Content";
        case 400u: return "400 Bad Request";
        case 404u: return "404 Not Found";
        case 409u: return "409 Conflict";
        case 413u: return "413 Content Too Large";
        case 422u: return "422 Unprocessable Entity";
        case 500u: return "500 Internal Server Error";
        case 501u: return "501 Not Implemented";
        case 503u: return "503 Service Unavailable";
        case 504u: return "504 Gateway Timeout";
        default:   return NULL;
    }
}

void SHELL_RPC_result_cleanup(SHELL_RPC_RESULT_T* p_res_s)
{
    if (p_res_s != NULL && p_res_s->p_resp_json != NULL)
    {
        cJSON_Delete(p_res_s->p_resp_json);
        p_res_s->p_resp_json = NULL;
    }
}

BOOL SHELL_RPC_populate_time_json(
    cJSON* p_time_obj,
    INT64 epoch_i64,
    const CLOCK_DATETIME_T* p_dt_s
)
{
    if (p_time_obj == NULL || p_dt_s == NULL)
    {
        return FALSE;
    }

    if (cJSON_AddNumberToObject(p_time_obj, "epoch", (double)epoch_i64) == NULL ||
        cJSON_AddNumberToObject(p_time_obj, "year", (double)p_dt_s->year_i32) == NULL ||
        cJSON_AddNumberToObject(p_time_obj, "month", (double)p_dt_s->month_u8) == NULL ||
        cJSON_AddNumberToObject(p_time_obj, "day", (double)p_dt_s->day_u8) == NULL ||
        cJSON_AddNumberToObject(p_time_obj, "hour", (double)p_dt_s->hour_u8) == NULL ||
        cJSON_AddNumberToObject(p_time_obj, "min", (double)p_dt_s->min_u8) == NULL ||
        cJSON_AddNumberToObject(p_time_obj, "sec", (double)p_dt_s->sec_u8) == NULL ||
        cJSON_AddNumberToObject(p_time_obj, "wday", (double)p_dt_s->wday_u8) == NULL ||
        cJSON_AddBoolToObject(p_time_obj, "valid", (p_dt_s->valid_b == TRUE) ? 1 : 0) == NULL ||
        cJSON_AddBoolToObject(p_time_obj, "battery_low", (p_dt_s->battery_low_b == TRUE) ? 1 : 0) == NULL)
    {
        return FALSE;
    }

    return TRUE;
}

BOOL SHELL_RPC_populate_wifi_base_json(
    cJSON* p_wifi_obj,
    const CLOCK_NET_STATE_T* p_net_s
)
{
    if (p_wifi_obj == NULL || p_net_s == NULL)
    {
        return FALSE;
    }

    if (cJSON_AddStringToObject(p_wifi_obj, "mode", CLOCK_ENGINE_wifi_mode_to_str(p_net_s->mode_e)) == NULL ||
        cJSON_AddBoolToObject(p_wifi_obj, "sta_connected", (p_net_s->sta_connected_b == TRUE) ? 1 : 0) == NULL ||
        cJSON_AddBoolToObject(p_wifi_obj, "ap_active", (p_net_s->ap_active_b == TRUE) ? 1 : 0) == NULL ||
        cJSON_AddBoolToObject(p_wifi_obj, "portal_active", (p_net_s->portal_active_b == TRUE) ? 1 : 0) == NULL ||
        cJSON_AddStringToObject(p_wifi_obj, "ip", p_net_s->ip_c) == NULL)
    {
        return FALSE;
    }

    return TRUE;
}

BOOL SHELL_RPC_populate_config_json(
    cJSON* p_cfg_obj,
    const SHELL_CONFIG_T* p_cfg_s,
    BOOL has_password_b,
    BOOL include_wifi_creds_b
)
{
    if (p_cfg_obj == NULL || p_cfg_s == NULL)
    {
        return FALSE;
    }

    if (include_wifi_creds_b == TRUE)
    {
        if (cJSON_AddStringToObject(p_cfg_obj, "wifi_ssid", p_cfg_s->wifi_ssid_c) == NULL ||
            cJSON_AddBoolToObject(p_cfg_obj, "has_password", (has_password_b == TRUE) ? 1 : 0) == NULL)
        {
            return FALSE;
        }
    }

    if (cJSON_AddStringToObject(p_cfg_obj, "hostname", p_cfg_s->hostname_c) == NULL ||
        cJSON_AddStringToObject(p_cfg_obj, "jp1_mode", SHELL_CONFIG_jp1_mode_to_str(p_cfg_s->jp1_mode_e)) == NULL ||
        cJSON_AddStringToObject(p_cfg_obj, "tz_posix", p_cfg_s->tz_posix_c) == NULL ||
        cJSON_AddStringToObject(p_cfg_obj, "ntp_server", p_cfg_s->ntp_server_c) == NULL)
    {
        return FALSE;
    }

    return TRUE;
}

cJSON* SHELL_RPC_create_console_entry_json(
    const CLOCK_CONSOLE_ENTRY_T* p_ent_s,
    const CHAR* p_type_c
)
{
    if (p_ent_s == NULL)
    {
        return NULL;
    }

    cJSON* p_obj = cJSON_CreateObject();
    if (p_obj == NULL)
    {
        return NULL;
    }

    if (p_type_c != NULL && cJSON_AddStringToObject(p_obj, "type", p_type_c) == NULL)
    {
        cJSON_Delete(p_obj);
        return NULL;
    }

    if (cJSON_AddNumberToObject(p_obj, "seq", (double)p_ent_s->seq_u32) == NULL ||
        cJSON_AddNumberToObject(p_obj, "ts_ms", (double)p_ent_s->uptime_ms_u32) == NULL ||
        cJSON_AddStringToObject(p_obj, "src", p_ent_s->src_c) == NULL ||
        cJSON_AddStringToObject(p_obj, "level", p_ent_s->level_c) == NULL ||
        cJSON_AddStringToObject(p_obj, "slot", p_ent_s->slot_c) == NULL ||
        cJSON_AddStringToObject(p_obj, "msg", p_ent_s->msg_c) == NULL)
    {
        cJSON_Delete(p_obj);
        return NULL;
    }

    return p_obj;
}

void SHELL_RPC_normalize_app_path(
    const CHAR* p_raw_path_c,
    CHAR* p_out_c,
    size_t out_cap
)
{
    if (p_out_c == NULL || out_cap == 0u)
    {
        return;
    }

    memset(p_out_c, 0, out_cap);
    if (out_cap < 2u)
    {
        return;
    }

    const CHAR* p_src_c = (p_raw_path_c != NULL) ? p_raw_path_c : "/";
    if (strncmp(p_src_c, "/api/app", 8u) == 0 &&
        (p_src_c[8] == '\0' || p_src_c[8] == '/' || p_src_c[8] == '?'))
    {
        p_src_c += 8u;
    }
    else if (strncmp(p_src_c, "api/app", 7u) == 0 &&
             (p_src_c[7] == '\0' || p_src_c[7] == '/' || p_src_c[7] == '?'))
    {
        p_src_c += 7u;
    }

    size_t w = 0u;
    if (p_src_c[0] != '/')
    {
        p_out_c[w++] = '/';
    }

    for (size_t r = 0u; p_src_c[r] != '\0' && (w + 1u) < out_cap; r++)
    {
        p_out_c[w++] = p_src_c[r];
    }

    if (w == 0u)
    {
        p_out_c[0] = '/';
        w = 1u;
    }
    p_out_c[w] = '\0';
}

STATUS_E SHELL_RPC_exec_set_time(
    const cJSON* p_req_json,
    BOOL allow_sync_ntp_b,
    SHELL_RPC_RESULT_T* p_out_res_s
)
{
    if (p_out_res_s == NULL)
    {
        return STATUS_NULL_PTR;
    }
    init_rpc_result(p_out_res_s);

    if (!cJSON_IsObject(p_req_json))
    {
        return set_rpc_error(p_out_res_s, 400u, "invalid_payload");
    }

    const cJSON* p_epoch    = cJSON_GetObjectItemCaseSensitive(p_req_json, "epoch");
    const cJSON* p_sync_ntp = cJSON_GetObjectItemCaseSensitive(p_req_json, "sync_ntp");
    BOOL has_epoch_b        = (cJSON_IsNumber(p_epoch) && p_epoch->valuedouble > 0.0) ? TRUE : FALSE;
    BOOL want_sync_ntp_b    = (allow_sync_ntp_b == TRUE && cJSON_IsTrue(p_sync_ntp)) ? TRUE : FALSE;

    BOOL             has_ymdhms_b = FALSE;
    CLOCK_DATETIME_T local_dt_s   = {0};

    if (has_epoch_b == FALSE)
    {
        const cJSON* p_year  = cJSON_GetObjectItemCaseSensitive(p_req_json, "year");
        const cJSON* p_month = cJSON_GetObjectItemCaseSensitive(p_req_json, "month");
        const cJSON* p_day   = cJSON_GetObjectItemCaseSensitive(p_req_json, "day");
        const cJSON* p_hour  = cJSON_GetObjectItemCaseSensitive(p_req_json, "hour");
        const cJSON* p_min   = cJSON_GetObjectItemCaseSensitive(p_req_json, "min");
        const cJSON* p_sec   = cJSON_GetObjectItemCaseSensitive(p_req_json, "sec");

        if (cJSON_IsNumber(p_year) && cJSON_IsNumber(p_month) && cJSON_IsNumber(p_day) &&
            cJSON_IsNumber(p_hour) && cJSON_IsNumber(p_min))
        {
            INT32 y_i32  = (INT32)p_year->valuedouble;
            INT32 m_i32  = (INT32)p_month->valuedouble;
            INT32 d_i32  = (INT32)p_day->valuedouble;
            INT32 hr_i32 = (INT32)p_hour->valuedouble;
            INT32 mn_i32 = (INT32)p_min->valuedouble;
            INT32 sc_i32 = cJSON_IsNumber(p_sec) ? (INT32)p_sec->valuedouble : 0;

            if (y_i32 < 2024 || y_i32 > 2099 ||
                m_i32 < 1 || m_i32 > 12 ||
                d_i32 < 1 || d_i32 > 31 ||
                hr_i32 < 0 || hr_i32 > 23 ||
                mn_i32 < 0 || mn_i32 > 59 ||
                sc_i32 < 0 || sc_i32 > 59)
            {
                return set_rpc_error(p_out_res_s, 400u, "invalid_datetime_range");
            }

            local_dt_s.year_i32 = y_i32;
            local_dt_s.month_u8 = (UINT8)m_i32;
            local_dt_s.day_u8   = (UINT8)d_i32;
            local_dt_s.hour_u8  = (UINT8)hr_i32;
            local_dt_s.min_u8   = (UINT8)mn_i32;
            local_dt_s.sec_u8   = (UINT8)sc_i32;
            has_ymdhms_b        = TRUE;
        }
    }

    CLOCK_SHELL_CONFIG_UPDATE_T upd_s = {0};
    BOOL has_cfg_upd_b = FALSE;

    const cJSON* p_tz = cJSON_GetObjectItemCaseSensitive(p_req_json, "tz_posix");
    if (cJSON_IsString(p_tz) && p_tz->valuestring != NULL && p_tz->valuestring[0] != '\0')
    {
        upd_s.set_tz_posix_b        = TRUE;
        upd_s.suppress_tz_refresh_b = (has_epoch_b == TRUE || has_ymdhms_b == TRUE) ? TRUE : FALSE;
        strncpy(upd_s.tz_posix_c, p_tz->valuestring, sizeof(upd_s.tz_posix_c) - 1u);
        has_cfg_upd_b = TRUE;
    }

    const cJSON* p_ntp = cJSON_GetObjectItemCaseSensitive(p_req_json, "ntp_server");
    if (cJSON_IsString(p_ntp) && p_ntp->valuestring != NULL && p_ntp->valuestring[0] != '\0')
    {
        upd_s.set_ntp_server_b = TRUE;
        strncpy(upd_s.ntp_server_c, p_ntp->valuestring, sizeof(upd_s.ntp_server_c) - 1u);
        has_cfg_upd_b = TRUE;
    }

    if (has_epoch_b == FALSE &&
        has_ymdhms_b == FALSE &&
        want_sync_ntp_b == FALSE &&
        has_cfg_upd_b == FALSE)
    {
        return set_rpc_error(
            p_out_res_s,
            400u,
            (allow_sync_ntp_b == TRUE) ? "missing_epoch_or_sync" : "missing_epoch_or_ymdhms"
        );
    }

    if (has_cfg_upd_b == TRUE)
    {
        (void)CLOCK_ENGINE_apply_shell_config(&upd_s, NULL);
    }

    if (has_epoch_b == TRUE)
    {
        CLOCK_EVENT_T evt_s = {0};
        evt_s.type_e                                = CLOCK_EVT_TIME_SYNC;
        evt_s.data_u.time_sync_s.epoch_i64          = (INT64)p_epoch->valuedouble;
        evt_s.data_u.time_sync_s.update_rtc_b       = TRUE;
        evt_s.data_u.time_sync_s.use_local_ymdhms_b = FALSE;
        if (CLOCK_ENGINE_post_event(&evt_s, pdMS_TO_TICKS(100)) < STATUS_OK)
        {
            return set_rpc_error(p_out_res_s, 503u, "engine_queue_full");
        }
    }
    else if (has_ymdhms_b == TRUE)
    {
        if (CLOCK_ENGINE_sync_time_ymdhms(&local_dt_s) < STATUS_OK)
        {
            return set_rpc_error(p_out_res_s, 503u, "engine_queue_full");
        }
    }

    if (want_sync_ntp_b == TRUE)
    {
        if (CLOCK_ENGINE_request_net_sync() < STATUS_OK)
        {
            return set_rpc_error(p_out_res_s, 503u, "engine_queue_full");
        }
    }

    cJSON* p_resp = cJSON_CreateObject();
    if (p_resp == NULL || cJSON_AddBoolToObject(p_resp, "ok", 1) == NULL)
    {
        cJSON_Delete(p_resp);
        return set_rpc_error(p_out_res_s, 500u, "out_of_memory");
    }

    return set_rpc_ok(p_out_res_s, p_resp);
}

STATUS_E SHELL_RPC_exec_set_config(
    const cJSON* p_req_json,
    BOOL allow_wifi_creds_b,
    SHELL_RPC_RESULT_T* p_out_res_s
)
{
    if (p_out_res_s == NULL)
    {
        return STATUS_NULL_PTR;
    }
    init_rpc_result(p_out_res_s);

    if (!cJSON_IsObject(p_req_json))
    {
        return set_rpc_error(p_out_res_s, 400u, "invalid_payload");
    }

    CLOCK_SHELL_CONFIG_UPDATE_T upd_s = {0};

    if (allow_wifi_creds_b == TRUE)
    {
        const cJSON* p_ssid = cJSON_GetObjectItemCaseSensitive(p_req_json, "wifi_ssid");
        if (cJSON_IsString(p_ssid) && p_ssid->valuestring != NULL)
        {
            if (strlen(p_ssid->valuestring) > 32u)
            {
                return set_rpc_error(p_out_res_s, 400u, "ssid_too_long");
            }
            upd_s.set_wifi_ssid_b = TRUE;
            strncpy(upd_s.wifi_ssid_c, p_ssid->valuestring, sizeof(upd_s.wifi_ssid_c) - 1u);
        }

        const cJSON* p_pass = cJSON_GetObjectItemCaseSensitive(p_req_json, "wifi_pass");
        if (cJSON_IsString(p_pass) && p_pass->valuestring != NULL)
        {
            if (strlen(p_pass->valuestring) > 64u)
            {
                return set_rpc_error(p_out_res_s, 400u, "wifi_pass_too_long");
            }
            upd_s.set_wifi_pass_b = TRUE;
            strncpy(upd_s.wifi_pass_c, p_pass->valuestring, sizeof(upd_s.wifi_pass_c) - 1u);
        }
    }

    const cJSON* p_host = cJSON_GetObjectItemCaseSensitive(p_req_json, "hostname");
    if (cJSON_IsString(p_host) && p_host->valuestring != NULL)
    {
        upd_s.set_hostname_b = TRUE;
        strncpy(upd_s.hostname_c, p_host->valuestring, sizeof(upd_s.hostname_c) - 1u);
    }

    const cJSON* p_jp1 = cJSON_GetObjectItemCaseSensitive(p_req_json, "jp1_mode");
    if (cJSON_IsString(p_jp1) && p_jp1->valuestring != NULL)
    {
        if (strcmp(p_jp1->valuestring, "sensor") == 0)
        {
            upd_s.set_jp1_mode_b = TRUE;
            upd_s.jp1_mode_e     = SHELL_JP1_SENSOR;
        }
        else if (strcmp(p_jp1->valuestring, "button") == 0)
        {
            upd_s.set_jp1_mode_b = TRUE;
            upd_s.jp1_mode_e     = SHELL_JP1_BUTTON;
        }
        else
        {
            memset(upd_s.wifi_pass_c, 0, sizeof(upd_s.wifi_pass_c));
            return set_rpc_error(p_out_res_s, 400u, "invalid_jp1_mode");
        }
    }

    const cJSON* p_tz = cJSON_GetObjectItemCaseSensitive(p_req_json, "tz_posix");
    if (cJSON_IsString(p_tz) && p_tz->valuestring != NULL && p_tz->valuestring[0] != '\0')
    {
        upd_s.set_tz_posix_b = TRUE;
        strncpy(upd_s.tz_posix_c, p_tz->valuestring, sizeof(upd_s.tz_posix_c) - 1u);
    }

    const cJSON* p_ntp = cJSON_GetObjectItemCaseSensitive(p_req_json, "ntp_server");
    if (cJSON_IsString(p_ntp) && p_ntp->valuestring != NULL && p_ntp->valuestring[0] != '\0')
    {
        upd_s.set_ntp_server_b = TRUE;
        strncpy(upd_s.ntp_server_c, p_ntp->valuestring, sizeof(upd_s.ntp_server_c) - 1u);
    }

    SHELL_CONFIG_T saved_cfg_s = {0};
    STATUS_E apply_e = CLOCK_ENGINE_apply_shell_config(&upd_s, &saved_cfg_s);
    memset(upd_s.wifi_pass_c, 0, sizeof(upd_s.wifi_pass_c));

    if (apply_e < STATUS_OK)
    {
        memset(saved_cfg_s.wifi_pass_c, 0, sizeof(saved_cfg_s.wifi_pass_c));
        return set_rpc_error(p_out_res_s, 500u, "nvs_save_failed");
    }

    BOOL has_pass_b = (saved_cfg_s.wifi_pass_c[0] != '\0') ? TRUE : FALSE;
    memset(saved_cfg_s.wifi_pass_c, 0, sizeof(saved_cfg_s.wifi_pass_c));

    cJSON* p_resp = cJSON_CreateObject();
    if (p_resp == NULL ||
        cJSON_AddBoolToObject(p_resp, "ok", 1) == NULL ||
        SHELL_RPC_populate_config_json(p_resp, &saved_cfg_s, has_pass_b, allow_wifi_creds_b) != TRUE)
    {
        cJSON_Delete(p_resp);
        return set_rpc_error(p_out_res_s, 500u, "out_of_memory");
    }

    return set_rpc_ok(p_out_res_s, p_resp);
}

STATUS_E SHELL_RPC_exec_bundle_begin(
    const cJSON* p_req_json,
    SHELL_RPC_RESULT_T* p_out_res_s
)
{
    if (p_out_res_s == NULL)
    {
        return STATUS_NULL_PTR;
    }
    init_rpc_result(p_out_res_s);

    if (CLOCK_ENGINE_is_ota_in_progress() == TRUE)
    {
        return set_rpc_error(p_out_res_s, 409u, "ota_in_progress");
    }

    if (!cJSON_IsObject(p_req_json))
    {
        return set_rpc_error(p_out_res_s, 400u, "invalid_payload");
    }

    const cJSON* p_total = cJSON_GetObjectItemCaseSensitive(p_req_json, "total_bytes");
    if (!cJSON_IsNumber(p_total) || p_total->valuedouble <= 0.0)
    {
        return set_rpc_error(p_out_res_s, 400u, "invalid_total_bytes");
    }
    if (p_total->valuedouble > (double)CLOCK_BUNDLE_MAX_BYTES)
    {
        return set_rpc_error(p_out_res_s, 413u, "bundle_exceeds_64kb");
    }

    size_t total_bytes = (size_t)p_total->valuedouble;
    if (total_bytes == 0u)
    {
        return set_rpc_error(p_out_res_s, 400u, "invalid_total_bytes");
    }
    if (CLOCK_ENGINE_bundle_begin(total_bytes) < STATUS_OK)
    {
        if (CLOCK_ENGINE_is_ota_in_progress() == TRUE)
        {
            return set_rpc_error(p_out_res_s, 409u, "ota_in_progress");
        }
        return set_rpc_error(p_out_res_s, 500u, "staging_begin_failed");
    }

    cJSON* p_resp = cJSON_CreateObject();
    if (p_resp == NULL ||
        cJSON_AddBoolToObject(p_resp, "ok", 1) == NULL ||
        cJSON_AddNumberToObject(p_resp, "total_bytes", (double)total_bytes) == NULL)
    {
        cJSON_Delete(p_resp);
        return set_rpc_error(p_out_res_s, 500u, "out_of_memory");
    }

    return set_rpc_ok(p_out_res_s, p_resp);
}

STATUS_E SHELL_RPC_exec_bundle_chunk(
    const cJSON* p_req_json,
    SHELL_RPC_RESULT_T* p_out_res_s
)
{
    if (p_out_res_s == NULL)
    {
        return STATUS_NULL_PTR;
    }
    init_rpc_result(p_out_res_s);

    if (CLOCK_ENGINE_is_ota_in_progress() == TRUE)
    {
        return set_rpc_error(p_out_res_s, 409u, "ota_in_progress");
    }

    if (!cJSON_IsObject(p_req_json))
    {
        return set_rpc_error(p_out_res_s, 400u, "invalid_payload");
    }

    const cJSON* p_file   = cJSON_GetObjectItemCaseSensitive(p_req_json, "file");
    const cJSON* p_offset = cJSON_GetObjectItemCaseSensitive(p_req_json, "offset");
    const cJSON* p_b64    = cJSON_GetObjectItemCaseSensitive(p_req_json, "data_b64");

    if (!cJSON_IsString(p_file) || p_file->valuestring == NULL ||
        CLOCK_ENGINE_is_valid_bundle_filename(p_file->valuestring) != TRUE ||
        !cJSON_IsNumber(p_offset) ||
        p_offset->valuedouble < 0.0 ||
        p_offset->valuedouble > (double)CLOCK_BUNDLE_MAX_BYTES ||
        !cJSON_IsString(p_b64) || p_b64->valuestring == NULL)
    {
        return set_rpc_error(p_out_res_s, 400u, "invalid_chunk_args");
    }

    size_t b64_len      = strlen(p_b64->valuestring);
    size_t decoded_len  = 0u;
    UINT8* p_decoded_u8 = NULL;

    if (b64_len > 0u)
    {
        size_t max_decoded = ((b64_len / 4u) + 1u) * 3u;
        p_decoded_u8 = (UINT8*)malloc(max_decoded);
        if (p_decoded_u8 == NULL)
        {
            return set_rpc_error(p_out_res_s, 500u, "out_of_memory");
        }

        int rc = mbedtls_base64_decode(
            p_decoded_u8,
            max_decoded,
            &decoded_len,
            (const unsigned char*)p_b64->valuestring,
            b64_len
        );
        if (rc != 0)
        {
            free(p_decoded_u8);
            return set_rpc_error(p_out_res_s, 400u, "invalid_base64");
        }
    }

    STATUS_E wr_e = CLOCK_ENGINE_bundle_write_chunk(
        p_file->valuestring,
        (size_t)p_offset->valuedouble,
        p_decoded_u8,
        decoded_len
    );

    if (p_decoded_u8 != NULL)
    {
        free(p_decoded_u8);
    }

    if (wr_e < STATUS_OK)
    {
        if (CLOCK_ENGINE_is_ota_in_progress() == TRUE)
        {
            return set_rpc_error(p_out_res_s, 409u, "ota_in_progress");
        }
        return set_rpc_error(p_out_res_s, 400u, "staging_write_failed");
    }

    cJSON* p_resp = cJSON_CreateObject();
    if (p_resp == NULL ||
        cJSON_AddBoolToObject(p_resp, "ok", 1) == NULL ||
        cJSON_AddNumberToObject(p_resp, "written", (double)decoded_len) == NULL)
    {
        cJSON_Delete(p_resp);
        return set_rpc_error(p_out_res_s, 500u, "out_of_memory");
    }

    return set_rpc_ok(p_out_res_s, p_resp);
}

STATUS_E SHELL_RPC_exec_bundle_commit(SHELL_RPC_RESULT_T* p_out_res_s)
{
    if (p_out_res_s == NULL)
    {
        return STATUS_NULL_PTR;
    }
    init_rpc_result(p_out_res_s);

    if (CLOCK_ENGINE_is_ota_in_progress() == TRUE)
    {
        return set_rpc_error(p_out_res_s, 409u, "ota_in_progress");
    }

    STATUS_E commit_e = CLOCK_ENGINE_bundle_commit();
    if (commit_e == STATUS_QUEUE_ERROR)
    {
        return set_rpc_error(p_out_res_s, 503u, "engine_queue_full");
    }
    if (commit_e == STATUS_ERR_PARAM)
    {
        return set_rpc_error(p_out_res_s, 422u, "bundle_boot_rolled_back");
    }
    if (commit_e < STATUS_OK)
    {
        if (CLOCK_ENGINE_is_ota_in_progress() == TRUE)
        {
            return set_rpc_error(p_out_res_s, 409u, "ota_in_progress");
        }
        return set_rpc_error(p_out_res_s, 400u, "staging_commit_failed");
    }

    cJSON* p_resp = cJSON_CreateObject();
    if (p_resp == NULL ||
        cJSON_AddBoolToObject(p_resp, "ok", 1) == NULL ||
        cJSON_AddStringToObject(p_resp, "active_slot", CLOCK_ENGINE_get_active_slot_name()) == NULL)
    {
        cJSON_Delete(p_resp);
        return set_rpc_error(p_out_res_s, 500u, "out_of_memory");
    }

    return set_rpc_ok(p_out_res_s, p_resp);
}

STATUS_E SHELL_RPC_exec_bundle_rollback(SHELL_RPC_RESULT_T* p_out_res_s)
{
    if (p_out_res_s == NULL)
    {
        return STATUS_NULL_PTR;
    }
    init_rpc_result(p_out_res_s);

    if (CLOCK_ENGINE_is_ota_in_progress() == TRUE)
    {
        return set_rpc_error(p_out_res_s, 409u, "ota_in_progress");
    }

    STATUS_E rb_e = CLOCK_ENGINE_bundle_rollback();
    if (rb_e == STATUS_NO_CHANGE)
    {
        return set_rpc_error(p_out_res_s, 404u, "no_last_good_slot");
    }
    if (rb_e == STATUS_QUEUE_ERROR)
    {
        return set_rpc_error(p_out_res_s, 503u, "engine_queue_full");
    }
    if (rb_e < STATUS_OK)
    {
        if (CLOCK_ENGINE_is_ota_in_progress() == TRUE)
        {
            return set_rpc_error(p_out_res_s, 409u, "ota_in_progress");
        }
        return set_rpc_error(p_out_res_s, 500u, "rollback_failed");
    }

    cJSON* p_resp = cJSON_CreateObject();
    if (p_resp == NULL ||
        cJSON_AddBoolToObject(p_resp, "ok", 1) == NULL ||
        cJSON_AddStringToObject(p_resp, "active_slot", CLOCK_ENGINE_get_active_slot_name()) == NULL)
    {
        cJSON_Delete(p_resp);
        return set_rpc_error(p_out_res_s, 500u, "out_of_memory");
    }

    return set_rpc_ok(p_out_res_s, p_resp);
}
