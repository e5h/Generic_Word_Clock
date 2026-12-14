/*==============================================================================
 *==============================================================================
 * NAME:
 *      portal_http.c
 *
 * PURPOSE:
 *      On-demand esp_http_server implementation serving PORTAL_UI_HTML, captive
 *      portal redirects, /api/system/ hardware configuration & A/B script
 *      management, /ws/console live WebSocket log streaming, LAN CORS preflight
 *      & response headers, streaming /api/ota updates, and /api/app/ Luau
 *      forwarding.
 *
 * DEPENDENCIES:
 *      portal_http.h
 *      portal_ui.h
 *      clock_events.h
 *      networking.h
 *      shell_config.h
 *      shell_rpc.h
 *
 *==============================================================================
 * (C) Andrew Bright 2026, github.com/e5h
 *==============================================================================
 *=============================================================================*/

/*=============================================================================*/
/*][ Include Files ][==========================================================*/
/*=============================================================================*/

#include "portal_http.h"
#include "portal_ui.h"

#include <stdlib.h>
#include <strings.h>

#include "cJSON.h"
#include "esp_app_desc.h"
#include "esp_app_format.h"
#include "esp_http_server.h"
#include "esp_ota_ops.h"
#include "esp_partition.h"
#include "esp_system.h"
#include "esp_timer.h"

#include "clock_events.h"
#include "networking.h"
#include "shell_config.h"
#include "shell_rpc.h"

/*=============================================================================*/
/*][ LOCAL : Constants and Types ][============================================*/
/*=============================================================================*/

#define LOG_TAG                         "portal_http"

#define PORTAL_HTTP_STACK_BYTES         (7168u)
#define PORTAL_HTTP_MAX_URI_HANDLERS    (32u)
#define PORTAL_HTTP_MAX_OPEN_SOCKETS    (5u)

#define PORTAL_MAX_SMALL_JSON_BYTES     (2048u)
#define PORTAL_MAX_CHUNK_JSON_BYTES     (8192u)
#define PORTAL_MAX_APP_JSON_BYTES       (32768u)
#define PORTAL_STREAM_SLICE_BYTES       (1024u)
#define PORTAL_OTA_CHUNK_BYTES          (2048u)
#define PORTAL_OTA_MIN_HDR_BYTES        (sizeof(esp_image_header_t) + sizeof(esp_image_segment_header_t) + sizeof(esp_app_desc_t))
#define PORTAL_OTA_REBOOT_DELAY_US      (600000ULL)

#define PORTAL_MAX_WS_CLIENTS           (4u)
#define PORTAL_WS_DRAIN_PERIOD_US       (100000ULL)
#define PORTAL_WS_MAX_RX_BYTES          (512u)
#define PORTAL_WS_DRAIN_BATCH           (4u)
#define PORTAL_WS_MAX_BATCHES_PER_TICK  (4u)

typedef struct {
    BOOL    active_b;
    int     fd_i32;
    UINT32  last_seq_u32;
    BOOL    needs_hello_b;
} PORTAL_WS_CLIENT_T;

/*=============================================================================*/
/*][ LOCAL : Variables ][======================================================*/
/*=============================================================================*/

static httpd_handle_t       http_server_s                       = NULL;
static esp_timer_handle_t   ota_reboot_timer_s                  = NULL;

static SemaphoreHandle_t    ws_mutex_s                          = NULL;
static esp_timer_handle_t   ws_drain_timer_s                    = NULL;
static PORTAL_WS_CLIENT_T   ws_clients_s[PORTAL_MAX_WS_CLIENTS] = {{0}};
static volatile BOOL        ws_work_queued_b                    = FALSE;
static volatile BOOL        ws_stopping_b                       = FALSE;

/*=============================================================================*/
/*][ LOCAL : Helper Functions ][===============================================*/
/*=============================================================================*/

static void ota_reboot_timer_cb(void* p_arg)
{
    (void)p_arg;
    esp_restart();
}

static void set_cors_headers(httpd_req_t* p_req_s)
{
    (void)httpd_resp_set_hdr(p_req_s, "Access-Control-Allow-Origin", "*");
    (void)httpd_resp_set_hdr(p_req_s, "Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    (void)httpd_resp_set_hdr(p_req_s, "Access-Control-Allow-Headers", "Content-Type");
    (void)httpd_resp_set_hdr(p_req_s, "Access-Control-Allow-Private-Network", "true");
}

static esp_err_t send_json_response(httpd_req_t* p_req_s, const CHAR* p_status_c, cJSON* p_root)
{
    httpd_resp_set_status(p_req_s, p_status_c);
    httpd_resp_set_type(p_req_s, "application/json");
    httpd_resp_set_hdr(p_req_s, "Cache-Control", "no-store");
    set_cors_headers(p_req_s);

    CHAR* p_text_c = cJSON_PrintUnformatted(p_root);
    if (p_text_c == NULL)
    {
        return httpd_resp_sendstr(p_req_s, "{\"ok\":false,\"error\":\"json_oom\"}");
    }

    esp_err_t err = httpd_resp_send(p_req_s, p_text_c, HTTPD_RESP_USE_STRLEN);
    cJSON_free(p_text_c);
    return err;
}

static esp_err_t send_json_error(httpd_req_t* p_req_s, const CHAR* p_status_c, const CHAR* p_err_msg_c)
{
    cJSON* p_root = cJSON_CreateObject();
    if (p_root == NULL)
    {
        httpd_resp_set_status(p_req_s, "500 Internal Server Error");
        httpd_resp_set_type(p_req_s, "application/json");
        set_cors_headers(p_req_s);
        return httpd_resp_sendstr(p_req_s, "{\"ok\":false,\"error\":\"oom\"}");
    }

    cJSON_AddBoolToObject(p_root, "ok", 0);
    cJSON_AddStringToObject(p_root, "error", (p_err_msg_c != NULL) ? p_err_msg_c : "error");
    esp_err_t err = send_json_response(p_req_s, p_status_c, p_root);
    cJSON_Delete(p_root);
    return err;
}

static esp_err_t send_http_rpc_result(httpd_req_t* p_req_s, SHELL_RPC_RESULT_T* p_res_s)
{
    esp_err_t err = ESP_FAIL;
    if (p_res_s->ok_b == TRUE && p_res_s->p_resp_json != NULL)
    {
        err = send_json_response(
            p_req_s,
            (p_res_s->p_http_status_str_c != NULL) ? p_res_s->p_http_status_str_c : "200 OK",
            p_res_s->p_resp_json
        );
    }
    else
    {
        err = send_json_error(
            p_req_s,
            (p_res_s->p_http_status_str_c != NULL) ? p_res_s->p_http_status_str_c : "500 Internal Server Error",
            (p_res_s->p_err_code_c != NULL) ? p_res_s->p_err_code_c : "error"
        );
    }

    SHELL_RPC_result_cleanup(p_res_s);
    return err;
}

static STATUS_E recv_bounded_body(
    httpd_req_t* p_req_s,
    size_t max_bytes,
    CHAR** pp_out_buf_c,
    size_t* p_out_len
)
{
    *pp_out_buf_c = NULL;
    *p_out_len    = 0u;

    if (p_req_s->content_len == 0u)
    {
        CHAR* p_empty_c = (CHAR*)calloc(1u, 1u);
        if (p_empty_c == NULL)
        {
            (void)send_json_error(p_req_s, "500 Internal Server Error", "out_of_memory");
            return STATUS_ERR;
        }
        *pp_out_buf_c = p_empty_c;
        return STATUS_OK;
    }

    if (p_req_s->content_len > max_bytes)
    {
        (void)send_json_error(p_req_s, "413 Content Too Large", "payload_too_large");
        return STATUS_ERR_PARAM;
    }

    CHAR* p_buf_c = (CHAR*)malloc(p_req_s->content_len + 1u);
    if (p_buf_c == NULL)
    {
        (void)send_json_error(p_req_s, "500 Internal Server Error", "out_of_memory");
        return STATUS_ERR;
    }

    size_t received = 0u;
    UINT8 timeouts_u8 = 0u;
    while (received < p_req_s->content_len)
    {
        int got = httpd_req_recv(p_req_s, p_buf_c + received, p_req_s->content_len - received);
        if (got == HTTPD_SOCK_ERR_TIMEOUT)
        {
            timeouts_u8++;
            if (timeouts_u8 > 2u)
            {
                free(p_buf_c);
                (void)send_json_error(p_req_s, "408 Request Timeout", "recv_timeout");
                return STATUS_ERR;
            }
            continue;
        }
        if (got <= 0)
        {
            free(p_buf_c);
            return STATUS_ERR;
        }
        received += (size_t)got;
    }

    p_buf_c[received] = '\0';
    *pp_out_buf_c     = p_buf_c;
    *p_out_len        = received;
    return STATUS_OK;
}

static STATUS_E recv_json_object_body(
    httpd_req_t* p_req_s,
    size_t max_bytes,
    cJSON** pp_out_json
)
{
    *pp_out_json = NULL;

    CHAR* p_body_c = NULL;
    size_t body_len = 0u;
    STATUS_E recv_e = recv_bounded_body(p_req_s, max_bytes, &p_body_c, &body_len);
    if (recv_e < STATUS_OK)
    {
        return recv_e;
    }

    cJSON* p_json = cJSON_ParseWithLength(p_body_c, body_len);
    free(p_body_c);
    if (p_json == NULL || !cJSON_IsObject(p_json))
    {
        cJSON_Delete(p_json);
        (void)send_json_error(p_req_s, "400 Bad Request", "invalid_json");
        return STATUS_ERR_PARAM;
    }

    *pp_out_json = p_json;
    return STATUS_OK;
}

static STATUS_E drain_optional_small_body(httpd_req_t* p_req_s)
{
    if (p_req_s->content_len == 0u)
    {
        return STATUS_OK;
    }

    CHAR* p_body_c = NULL;
    size_t body_len = 0u;
    STATUS_E recv_e = recv_bounded_body(p_req_s, PORTAL_MAX_SMALL_JSON_BYTES, &p_body_c, &body_len);
    if (recv_e < STATUS_OK)
    {
        return recv_e;
    }

    free(p_body_c);
    return STATUS_OK;
}

static BOOL is_direct_device_host(const CHAR* p_host_hdr_c)
{
    if (p_host_hdr_c == NULL || p_host_hdr_c[0] == '\0')
    {
        return TRUE;
    }

    CHAR host_only_c[64] = {0};
    strncpy(host_only_c, p_host_hdr_c, sizeof(host_only_c) - 1u);
    CHAR* p_colon_c = strchr(host_only_c, ':');
    if (p_colon_c != NULL)
    {
        *p_colon_c = '\0';
    }

    if (strcmp(host_only_c, NETWORKING_AP_IP_STR) == 0)
    {
        return TRUE;
    }

    CLOCK_NET_STATE_T net_s = {0};
    CLOCK_ENGINE_get_net_state(&net_s);
    if (net_s.ip_c[0] != '\0' && strcmp(host_only_c, net_s.ip_c) == 0)
    {
        return TRUE;
    }

    SHELL_CONFIG_T cfg_s = {0};
    SHELL_CONFIG_copy(&cfg_s);
    CHAR mdns_host_c[48] = {0};
    (void)snprintf(mdns_host_c, sizeof(mdns_host_c), "%s.local", cfg_s.hostname_c);
    if (strcasecmp(host_only_c, mdns_host_c) == 0 || strcasecmp(host_only_c, cfg_s.hostname_c) == 0)
    {
        return TRUE;
    }

    return FALSE;
}

static esp_err_t send_captive_redirect(httpd_req_t* p_req_s)
{
    NETWORKING_notify_portal_activity();
    httpd_resp_set_status(p_req_s, "302 Found");
    httpd_resp_set_hdr(p_req_s, "Location", "http://" NETWORKING_AP_IP_STR "/");
    httpd_resp_set_hdr(p_req_s, "Cache-Control", "no-store");
    return httpd_resp_send(p_req_s, NULL, 0);
}

/*=============================================================================*/
/*][ LOCAL : HTTP Route Handlers ][============================================*/
/*=============================================================================*/

static esp_err_t handle_get_root(httpd_req_t* p_req_s)
{
    NETWORKING_notify_portal_activity();
    httpd_resp_set_type(p_req_s, "text/html; charset=utf-8");
    httpd_resp_set_hdr(p_req_s, "Cache-Control", "no-store");
    return httpd_resp_send(p_req_s, PORTAL_UI_HTML, (ssize_t)PORTAL_UI_HTML_LEN);
}

static esp_err_t handle_get_favicon(httpd_req_t* p_req_s)
{
    NETWORKING_notify_portal_activity();
    httpd_resp_set_status(p_req_s, "204 No Content");
    httpd_resp_set_hdr(p_req_s, "Cache-Control", "max-age=86400");
    return httpd_resp_send(p_req_s, NULL, 0);
}

static esp_err_t handle_captive_probe(httpd_req_t* p_req_s)
{
    return send_captive_redirect(p_req_s);
}

static esp_err_t handle_404_error(httpd_req_t* p_req_s, httpd_err_code_t err_code)
{
    (void)err_code;
    NETWORKING_notify_portal_activity();

    if (strncmp(p_req_s->uri, "/api/", 5u) == 0)
    {
        return send_json_error(p_req_s, "404 Not Found", "not_found");
    }

    CHAR host_c[64] = {0};
    (void)httpd_req_get_hdr_value_str(p_req_s, "Host", host_c, sizeof(host_c));
    if (NETWORKING_is_ap_active() == TRUE && is_direct_device_host(host_c) == FALSE)
    {
        return send_captive_redirect(p_req_s);
    }

    return send_json_error(p_req_s, "404 Not Found", "not_found");
}

static esp_err_t handle_405_error(httpd_req_t* p_req_s, httpd_err_code_t err_code)
{
    (void)err_code;
    NETWORKING_notify_portal_activity();
    return send_json_error(p_req_s, "405 Method Not Allowed", "method_not_allowed");
}

static esp_err_t handle_get_system_status(httpd_req_t* p_req_s)
{
    NETWORKING_notify_portal_activity();

    CLOCK_DIAG_SNAPSHOT_T* p_snap_s = (CLOCK_DIAG_SNAPSHOT_T*)calloc(1u, sizeof(CLOCK_DIAG_SNAPSHOT_T));
    if (p_snap_s == NULL)
    {
        return send_json_error(p_req_s, "500 Internal Server Error", "out_of_memory");
    }

    CLOCK_ENGINE_get_diag_snapshot(p_snap_s);

    cJSON* p_root = cJSON_CreateObject();
    if (p_root == NULL)
    {
        free(p_snap_s);
        return send_json_error(p_req_s, "500 Internal Server Error", "out_of_memory");
    }

    cJSON_AddBoolToObject(p_root, "ok", 1);

    cJSON* p_build = cJSON_AddObjectToObject(p_root, "build");
    if (p_build != NULL)
    {
        cJSON_AddStringToObject(p_build, "git_describe", (p_snap_s->build_s.git_describe != NULL) ? p_snap_s->build_s.git_describe : "unknown");
        cJSON_AddStringToObject(p_build, "git_sha", (p_snap_s->build_s.git_sha != NULL) ? p_snap_s->build_s.git_sha : "unknown");
        cJSON_AddBoolToObject(p_build, "git_dirty", (p_snap_s->build_s.git_dirty_b == TRUE) ? 1 : 0);
        cJSON_AddNumberToObject(p_build, "git_commit_count", (double)p_snap_s->build_s.git_commit_count_u32);
        cJSON_AddStringToObject(p_build, "build_date", (p_snap_s->build_s.build_date != NULL) ? p_snap_s->build_s.build_date : "");
        cJSON_AddStringToObject(p_build, "build_time", (p_snap_s->build_s.build_time != NULL) ? p_snap_s->build_s.build_time : "");
        cJSON_AddStringToObject(p_build, "idf_ver", (p_snap_s->build_s.idf_ver != NULL) ? p_snap_s->build_s.idf_ver : "");
        cJSON_AddNumberToObject(p_build, "flash_mb", (double)p_snap_s->build_s.flash_size_mb_u8);
    }

    cJSON* p_time = cJSON_AddObjectToObject(p_root, "time");
    if (p_time != NULL)
    {
        (void)SHELL_RPC_populate_time_json(p_time, p_snap_s->epoch_i64, &p_snap_s->datetime_s);
        cJSON_AddStringToObject(p_time, "tz_posix", p_snap_s->config_s.tz_posix_c);
        cJSON_AddStringToObject(p_time, "ntp_server", p_snap_s->config_s.ntp_server_c);
        cJSON_AddNumberToObject(p_time, "uptime_ms", (double)p_snap_s->uptime_ms_u64);
    }

    cJSON* p_wifi = cJSON_AddObjectToObject(p_root, "wifi");
    if (p_wifi != NULL)
    {
        CHAR mdns_url_c[64] = {0};
        (void)snprintf(mdns_url_c, sizeof(mdns_url_c), "http://%s.local", p_snap_s->config_s.hostname_c);

        (void)SHELL_RPC_populate_wifi_base_json(p_wifi, &p_snap_s->net_s);
        cJSON_AddStringToObject(p_wifi, "ssid", p_snap_s->config_s.wifi_ssid_c);
        cJSON_AddBoolToObject(p_wifi, "has_password", (p_snap_s->wifi_has_password_b == TRUE) ? 1 : 0);
        cJSON_AddStringToObject(p_wifi, "hostname", p_snap_s->config_s.hostname_c);
        cJSON_AddStringToObject(p_wifi, "mdns", mdns_url_c);
    }

    cJSON* p_hw = cJSON_AddObjectToObject(p_root, "hardware");
    if (p_hw != NULL)
    {
        cJSON_AddStringToObject(p_hw, "jp1_mode", SHELL_CONFIG_jp1_mode_to_str(p_snap_s->net_s.jp1_mode_e));
        cJSON_AddNumberToObject(p_hw, "free_heap", (double)p_snap_s->free_heap_bytes);
        cJSON_AddNumberToObject(p_hw, "min_free_heap", (double)p_snap_s->min_free_heap_bytes);
    }

    cJSON* p_luau = cJSON_AddObjectToObject(p_root, "luau");
    if (p_luau != NULL)
    {
        cJSON_AddStringToObject(p_luau, "active_slot", p_snap_s->active_slot_c);
        cJSON_AddNumberToObject(p_luau, "heap_live", (double)p_snap_s->luau_heap_live_bytes);
        cJSON_AddNumberToObject(p_luau, "heap_peak", (double)p_snap_s->luau_heap_peak_bytes);
        cJSON_AddNumberToObject(p_luau, "heap_limit", (double)p_snap_s->luau_heap_limit_bytes);
        cJSON_AddNumberToObject(p_luau, "bundle_bytes", (double)p_snap_s->current_bundle_bytes);
        cJSON_AddBoolToObject(p_luau, "has_last_good", (p_snap_s->has_last_good_b == TRUE) ? 1 : 0);
        cJSON_AddBoolToObject(p_luau, "storage_mounted", (p_snap_s->storage_mounted_b == TRUE) ? 1 : 0);
        cJSON_AddNumberToObject(p_luau, "storage_used", (double)p_snap_s->storage_used_bytes);
        cJSON_AddNumberToObject(p_luau, "storage_total", (double)p_snap_s->storage_total_bytes);
        cJSON_AddNumberToObject(p_luau, "log_count", (double)p_snap_s->luau_log_count_u32);
        cJSON_AddStringToObject(p_luau, "logs", p_snap_s->luau_logs_c);
        cJSON_AddBoolToObject(p_luau, "engine_logs", (CLOCK_ENGINE_console_get_engine_mirror() == TRUE) ? 1 : 0);
    }

    free(p_snap_s);

    esp_err_t err = send_json_response(p_req_s, "200 OK", p_root);
    cJSON_Delete(p_root);
    return err;
}

static esp_err_t handle_post_system_time(httpd_req_t* p_req_s)
{
    NETWORKING_notify_portal_activity();

    cJSON* p_json = NULL;
    if (recv_json_object_body(p_req_s, PORTAL_MAX_SMALL_JSON_BYTES, &p_json) < STATUS_OK)
    {
        return ESP_OK;
    }

    SHELL_RPC_RESULT_T rpc_res_s = {0};
    (void)SHELL_RPC_exec_set_time(p_json, TRUE, &rpc_res_s);
    cJSON_Delete(p_json);
    return send_http_rpc_result(p_req_s, &rpc_res_s);
}

static esp_err_t handle_post_system_config(httpd_req_t* p_req_s)
{
    NETWORKING_notify_portal_activity();

    cJSON* p_json = NULL;
    if (recv_json_object_body(p_req_s, PORTAL_MAX_SMALL_JSON_BYTES, &p_json) < STATUS_OK)
    {
        return ESP_OK;
    }

    SHELL_RPC_RESULT_T rpc_res_s = {0};
    (void)SHELL_RPC_exec_set_config(p_json, FALSE, &rpc_res_s);
    cJSON_Delete(p_json);
    return send_http_rpc_result(p_req_s, &rpc_res_s);
}

static esp_err_t handle_get_wifi_scan(httpd_req_t* p_req_s)
{
    NETWORKING_notify_portal_activity();

    NETWORKING_SCAN_AP_T aps_s[NETWORKING_MAX_SCAN_APS];
    memset(aps_s, 0, sizeof(aps_s));
    UINT16 count_u16 = 0u;
    if (NETWORKING_scan_wifi(aps_s, NETWORKING_MAX_SCAN_APS, &count_u16) < STATUS_OK)
    {
        return send_json_error(p_req_s, "500 Internal Server Error", "wifi_scan_failed");
    }

    cJSON* p_root = cJSON_CreateObject();
    cJSON_AddBoolToObject(p_root, "ok", 1);
    cJSON* p_arr = cJSON_AddArrayToObject(p_root, "aps");

    for (UINT16 i = 0u; i < count_u16 && p_arr != NULL; i++)
    {
        cJSON* p_item = cJSON_CreateObject();
        if (p_item != NULL)
        {
            cJSON_AddStringToObject(p_item, "ssid", aps_s[i].ssid_c);
            cJSON_AddNumberToObject(p_item, "rssi", (double)aps_s[i].rssi_i8);
            cJSON_AddStringToObject(p_item, "auth", NETWORKING_authmode_to_str(aps_s[i].authmode_u8));
            cJSON_AddItemToArray(p_arr, p_item);
        }
    }

    esp_err_t err = send_json_response(p_req_s, "200 OK", p_root);
    cJSON_Delete(p_root);
    return err;
}

static esp_err_t handle_post_wifi_connect(httpd_req_t* p_req_s)
{
    NETWORKING_notify_portal_activity();

    cJSON* p_json = NULL;
    if (recv_json_object_body(p_req_s, PORTAL_MAX_SMALL_JSON_BYTES, &p_json) < STATUS_OK)
    {
        return ESP_OK;
    }

    const cJSON* p_ssid = cJSON_GetObjectItemCaseSensitive(p_json, "ssid");
    const cJSON* p_pass = cJSON_GetObjectItemCaseSensitive(p_json, "password");
    if (!cJSON_IsString(p_ssid) || p_ssid->valuestring == NULL || p_ssid->valuestring[0] == '\0')
    {
        cJSON_Delete(p_json);
        return send_json_error(p_req_s, "400 Bad Request", "missing_ssid");
    }

    const CHAR* p_pass_c = (cJSON_IsString(p_pass) && p_pass->valuestring != NULL)
        ? p_pass->valuestring
        : "";

    CHAR ip_c[16]   = {0};
    CHAR err_c[128] = {0};
    BOOL holdover_b = FALSE;

    STATUS_E conn_e = NETWORKING_connect_sta_probe(
        p_ssid->valuestring,
        p_pass_c,
        ip_c,
        sizeof(ip_c),
        err_c,
        sizeof(err_c),
        &holdover_b
    );

    cJSON_Delete(p_json);

    if (conn_e < STATUS_OK)
    {
        return send_json_error(p_req_s, "400 Bad Request", (err_c[0] != '\0') ? err_c : "wifi_connect_failed");
    }

    SHELL_CONFIG_T cfg_s = {0};
    SHELL_CONFIG_copy(&cfg_s);
    CHAR mdns_c[64] = {0};
    (void)snprintf(mdns_c, sizeof(mdns_c), "http://%s.local", cfg_s.hostname_c);

    cJSON* p_resp = cJSON_CreateObject();
    cJSON_AddBoolToObject(p_resp, "ok", 1);
    cJSON_AddStringToObject(p_resp, "ip", ip_c);
    cJSON_AddStringToObject(p_resp, "hostname", cfg_s.hostname_c);
    cJSON_AddStringToObject(p_resp, "mdns", mdns_c);
    cJSON_AddNumberToObject(p_resp, "holdover_sec", (holdover_b == TRUE) ? (double)NETWORKING_HOLDOVER_SEC : 0.0);

    esp_err_t err = send_json_response(p_req_s, "200 OK", p_resp);
    cJSON_Delete(p_resp);
    return err;
}

static esp_err_t handle_post_wifi_forget(httpd_req_t* p_req_s)
{
    NETWORKING_notify_portal_activity();

    if (drain_optional_small_body(p_req_s) < STATUS_OK)
    {
        return ESP_OK;
    }

    (void)NETWORKING_forget_wifi();

    cJSON* p_resp = cJSON_CreateObject();
    cJSON_AddBoolToObject(p_resp, "ok", 1);
    esp_err_t err = send_json_response(p_req_s, "200 OK", p_resp);
    cJSON_Delete(p_resp);
    return err;
}

static esp_err_t handle_get_system_bundle(httpd_req_t* p_req_s)
{
    NETWORKING_notify_portal_activity();

    CLOCK_BUNDLE_INFO_T info_s = {0};
    if (CLOCK_ENGINE_bundle_get_slot_file_info(&info_s) < STATUS_OK)
    {
        return send_json_error(p_req_s, "500 Internal Server Error", "bundle_info_failed");
    }

    cJSON* p_root = cJSON_CreateObject();
    if (p_root == NULL)
    {
        return send_json_error(p_req_s, "500 Internal Server Error", "out_of_memory");
    }

    cJSON_AddBoolToObject(p_root, "ok", 1);
    cJSON_AddStringToObject(p_root, "active_slot", info_s.active_slot_c);
    cJSON_AddBoolToObject(p_root, "has_current", (info_s.has_current_b == TRUE) ? 1 : 0);
    cJSON_AddBoolToObject(p_root, "has_last_good", (info_s.has_last_good_b == TRUE) ? 1 : 0);
    cJSON_AddBoolToObject(p_root, "fallback", (info_s.is_rom_fallback_b == TRUE) ? 1 : 0);

    cJSON* p_files = cJSON_AddArrayToObject(p_root, "files");
    if (p_files != NULL)
    {
        for (size_t i = 0u; i < CLOCK_NUM_BUNDLE_FILES; i++)
        {
            if (info_s.files_s[i].present_b == TRUE)
            {
                cJSON* p_item = cJSON_CreateObject();
                if (p_item != NULL)
                {
                    cJSON_AddStringToObject(p_item, "name", info_s.files_s[i].name_c);
                    cJSON_AddNumberToObject(p_item, "size", (double)info_s.files_s[i].size_bytes);
                    cJSON_AddItemToArray(p_files, p_item);
                }
            }
        }
    }

    esp_err_t err = send_json_response(p_req_s, "200 OK", p_root);
    cJSON_Delete(p_root);
    return err;
}

static esp_err_t handle_get_system_bundle_file(httpd_req_t* p_req_s)
{
    NETWORKING_notify_portal_activity();

    CHAR query_c[96]    = {0};
    CHAR filename_c[32] = {0};
    if (httpd_req_get_url_query_str(p_req_s, query_c, sizeof(query_c)) != ESP_OK ||
        httpd_query_key_value(query_c, "name", filename_c, sizeof(filename_c)) != ESP_OK ||
        CLOCK_ENGINE_is_valid_bundle_filename(filename_c) != TRUE)
    {
        return send_json_error(p_req_s, "400 Bad Request", "invalid_bundle_filename");
    }

    UINT8* p_slice_u8 = (UINT8*)malloc(PORTAL_STREAM_SLICE_BYTES);
    if (p_slice_u8 == NULL)
    {
        return send_json_error(p_req_s, "500 Internal Server Error", "out_of_memory");
    }

    size_t read_len   = 0u;
    size_t total_size = 0u;
    if (CLOCK_ENGINE_bundle_read_active_slice(
            filename_c,
            0u,
            p_slice_u8,
            PORTAL_STREAM_SLICE_BYTES,
            &read_len,
            &total_size
        ) < STATUS_OK)
    {
        free(p_slice_u8);
        return send_json_error(p_req_s, "404 Not Found", "bundle_file_not_found");
    }

    httpd_resp_set_status(p_req_s, "200 OK");
    httpd_resp_set_type(p_req_s, "text/plain; charset=utf-8");
    httpd_resp_set_hdr(p_req_s, "Cache-Control", "no-store");
    set_cors_headers(p_req_s);

    size_t offset = 0u;
    if (read_len > 0u)
    {
        if (httpd_resp_send_chunk(p_req_s, (const CHAR*)p_slice_u8, (ssize_t)read_len) != ESP_OK)
        {
            free(p_slice_u8);
            return ESP_FAIL;
        }
        offset += read_len;
    }

    while (offset < total_size)
    {
        read_len = 0u;
        if (CLOCK_ENGINE_bundle_read_active_slice(
                filename_c,
                offset,
                p_slice_u8,
                PORTAL_STREAM_SLICE_BYTES,
                &read_len,
                NULL
            ) < STATUS_OK || read_len == 0u)
        {
            break;
        }

        if (httpd_resp_send_chunk(p_req_s, (const CHAR*)p_slice_u8, (ssize_t)read_len) != ESP_OK)
        {
            free(p_slice_u8);
            return ESP_FAIL;
        }
        offset += read_len;
    }

    free(p_slice_u8);
    return httpd_resp_send_chunk(p_req_s, NULL, 0);
}

static esp_err_t handle_post_bundle_begin(httpd_req_t* p_req_s)
{
    NETWORKING_notify_portal_activity();

    if (CLOCK_ENGINE_is_ota_in_progress() == TRUE)
    {
        return send_json_error(p_req_s, "409 Conflict", "ota_in_progress");
    }

    cJSON* p_json = NULL;
    if (recv_json_object_body(p_req_s, PORTAL_MAX_SMALL_JSON_BYTES, &p_json) < STATUS_OK)
    {
        return ESP_OK;
    }

    SHELL_RPC_RESULT_T rpc_res_s = {0};
    (void)SHELL_RPC_exec_bundle_begin(p_json, &rpc_res_s);
    cJSON_Delete(p_json);
    return send_http_rpc_result(p_req_s, &rpc_res_s);
}

static esp_err_t handle_post_bundle_chunk(httpd_req_t* p_req_s)
{
    NETWORKING_notify_portal_activity();

    if (CLOCK_ENGINE_is_ota_in_progress() == TRUE)
    {
        return send_json_error(p_req_s, "409 Conflict", "ota_in_progress");
    }

    cJSON* p_json = NULL;
    if (recv_json_object_body(p_req_s, PORTAL_MAX_CHUNK_JSON_BYTES, &p_json) < STATUS_OK)
    {
        return ESP_OK;
    }

    SHELL_RPC_RESULT_T rpc_res_s = {0};
    (void)SHELL_RPC_exec_bundle_chunk(p_json, &rpc_res_s);
    cJSON_Delete(p_json);
    return send_http_rpc_result(p_req_s, &rpc_res_s);
}

static esp_err_t handle_post_bundle_commit(httpd_req_t* p_req_s)
{
    NETWORKING_notify_portal_activity();

    if (drain_optional_small_body(p_req_s) < STATUS_OK)
    {
        return ESP_OK;
    }

    SHELL_RPC_RESULT_T rpc_res_s = {0};
    (void)SHELL_RPC_exec_bundle_commit(&rpc_res_s);
    return send_http_rpc_result(p_req_s, &rpc_res_s);
}

static esp_err_t handle_post_bundle_rollback(httpd_req_t* p_req_s)
{
    NETWORKING_notify_portal_activity();

    if (drain_optional_small_body(p_req_s) < STATUS_OK)
    {
        return ESP_OK;
    }

    SHELL_RPC_RESULT_T rpc_res_s = {0};
    (void)SHELL_RPC_exec_bundle_rollback(&rpc_res_s);
    return send_http_rpc_result(p_req_s, &rpc_res_s);
}

static esp_err_t handle_post_ota(httpd_req_t* p_req_s)
{
    NETWORKING_notify_portal_activity();

    if (CLOCK_ENGINE_try_begin_ota() != TRUE)
    {
        return send_json_error(p_req_s, "409 Conflict", "ota_or_bundle_busy");
    }

    const esp_partition_t* p_part_s = esp_ota_get_next_update_partition(NULL);
    if (p_part_s == NULL)
    {
        CLOCK_ENGINE_end_ota();
        return send_json_error(p_req_s, "500 Internal Server Error", "no_ota_partition");
    }

    if (p_req_s->content_len < PORTAL_OTA_MIN_HDR_BYTES || p_req_s->content_len > p_part_s->size)
    {
        CLOCK_ENGINE_end_ota();
        return send_json_error(p_req_s, "413 Content Too Large", "invalid_ota_image_size");
    }

    CHAR* p_chunk_c = (CHAR*)malloc(PORTAL_OTA_CHUNK_BYTES);
    if (p_chunk_c == NULL)
    {
        CLOCK_ENGINE_end_ota();
        return send_json_error(p_req_s, "500 Internal Server Error", "out_of_memory");
    }

    /* Buffer and validate ESP32-C3 image header BEFORE esp_ota_begin erases flash. */
    size_t init_target = (p_req_s->content_len < PORTAL_OTA_CHUNK_BYTES)
        ? p_req_s->content_len
        : PORTAL_OTA_CHUNK_BYTES;
    size_t init_buffered = 0u;
    UINT8 timeouts_u8    = 0u;

    while (init_buffered < PORTAL_OTA_MIN_HDR_BYTES)
    {
        NETWORKING_notify_portal_activity();
        int got = httpd_req_recv(
            p_req_s,
            p_chunk_c + init_buffered,
            init_target - init_buffered
        );
        if (got == HTTPD_SOCK_ERR_TIMEOUT)
        {
            timeouts_u8++;
            if (timeouts_u8 > 3u)
            {
                free(p_chunk_c);
                CLOCK_ENGINE_end_ota();
                return send_json_error(p_req_s, "408 Request Timeout", "ota_recv_timeout");
            }
            continue;
        }
        if (got <= 0)
        {
            free(p_chunk_c);
            CLOCK_ENGINE_end_ota();
            return ESP_FAIL;
        }
        init_buffered += (size_t)got;
    }

    const esp_image_header_t* p_img_hdr_s = (const esp_image_header_t*)p_chunk_c;
    if (p_img_hdr_s->magic != ESP_IMAGE_HEADER_MAGIC ||
        p_img_hdr_s->chip_id != ESP_CHIP_ID_ESP32C3)
    {
        unsigned bad_magic_u = (unsigned)p_img_hdr_s->magic;
        unsigned bad_chip_u  = (unsigned)p_img_hdr_s->chip_id;
        free(p_chunk_c);
        CLOCK_ENGINE_end_ota();
        ESP_LOGW(
            LOG_TAG,
            "Rejected non-ESP32-C3 OTA image (magic=0x%02x, chip_id=0x%04x).",
            bad_magic_u,
            bad_chip_u
        );
        return send_json_error(p_req_s, "400 Bad Request", "invalid_esp32c3_image_header");
    }

    esp_ota_handle_t ota_handle = 0;
    esp_err_t ota_err = esp_ota_begin(p_part_s, OTA_WITH_SEQUENTIAL_WRITES, &ota_handle);
    if (ota_err != ESP_OK)
    {
        free(p_chunk_c);
        CLOCK_ENGINE_end_ota();
        ESP_LOGE(LOG_TAG, "esp_ota_begin failed (%s).", esp_err_to_name(ota_err));
        return send_json_error(p_req_s, "500 Internal Server Error", "ota_begin_failed");
    }

    ota_err = esp_ota_write(ota_handle, p_chunk_c, init_buffered);
    if (ota_err != ESP_OK)
    {
        (void)esp_ota_abort(ota_handle);
        free(p_chunk_c);
        CLOCK_ENGINE_end_ota();
        ESP_LOGE(LOG_TAG, "Initial esp_ota_write failed (%s).", esp_err_to_name(ota_err));
        return send_json_error(p_req_s, "400 Bad Request", "ota_write_failed");
    }

    size_t remaining = p_req_s->content_len - init_buffered;
    timeouts_u8 = 0u;
    while (remaining > 0u)
    {
        NETWORKING_notify_portal_activity();
        size_t to_read = (remaining > PORTAL_OTA_CHUNK_BYTES) ? PORTAL_OTA_CHUNK_BYTES : remaining;
        int got = httpd_req_recv(p_req_s, p_chunk_c, to_read);
        if (got == HTTPD_SOCK_ERR_TIMEOUT)
        {
            timeouts_u8++;
            if (timeouts_u8 > 3u)
            {
                (void)esp_ota_abort(ota_handle);
                free(p_chunk_c);
                CLOCK_ENGINE_end_ota();
                return send_json_error(p_req_s, "408 Request Timeout", "ota_recv_timeout");
            }
            continue;
        }
        if (got <= 0)
        {
            (void)esp_ota_abort(ota_handle);
            free(p_chunk_c);
            CLOCK_ENGINE_end_ota();
            ESP_LOGE(LOG_TAG, "OTA stream aborted early (remaining=%u).", (unsigned)remaining);
            return ESP_FAIL;
        }

        ota_err = esp_ota_write(ota_handle, p_chunk_c, (size_t)got);
        if (ota_err != ESP_OK)
        {
            (void)esp_ota_abort(ota_handle);
            free(p_chunk_c);
            CLOCK_ENGINE_end_ota();
            ESP_LOGE(LOG_TAG, "esp_ota_write failed (%s).", esp_err_to_name(ota_err));
            return send_json_error(p_req_s, "400 Bad Request", "ota_write_failed");
        }

        remaining -= (size_t)got;
    }

    free(p_chunk_c);

    ota_err = esp_ota_end(ota_handle);
    if (ota_err != ESP_OK)
    {
        CLOCK_ENGINE_end_ota();
        ESP_LOGE(LOG_TAG, "esp_ota_end validation failed (%s).", esp_err_to_name(ota_err));
        return send_json_error(p_req_s, "400 Bad Request", "ota_image_invalid");
    }

    ota_err = esp_ota_set_boot_partition(p_part_s);
    if (ota_err != ESP_OK)
    {
        CLOCK_ENGINE_end_ota();
        ESP_LOGE(LOG_TAG, "esp_ota_set_boot_partition failed (%s).", esp_err_to_name(ota_err));
        return send_json_error(p_req_s, "500 Internal Server Error", "ota_set_boot_failed");
    }

    if (ota_reboot_timer_s == NULL)
    {
        esp_timer_create_args_t t_args_s = {0};
        t_args_s.callback = &ota_reboot_timer_cb;
        t_args_s.name     = "wc_ota_rst";
        (void)esp_timer_create(&t_args_s, &ota_reboot_timer_s);
    }

    cJSON* p_resp = cJSON_CreateObject();
    cJSON_AddBoolToObject(p_resp, "ok", 1);
    cJSON_AddStringToObject(p_resp, "partition", p_part_s->label);
    esp_err_t send_err = send_json_response(p_req_s, "200 OK", p_resp);
    cJSON_Delete(p_resp);

    CLOCK_ENGINE_end_ota();

    if (ota_reboot_timer_s != NULL)
    {
        (void)esp_timer_stop(ota_reboot_timer_s);
        (void)esp_timer_start_once(ota_reboot_timer_s, PORTAL_OTA_REBOOT_DELAY_US);
    }

    return send_err;
}

static esp_err_t forward_app_http(httpd_req_t* p_req_s, const CHAR* p_method_c)
{
    NETWORKING_notify_portal_activity();

    CHAR subpath_c[256] = "/";
    SHELL_RPC_normalize_app_path(p_req_s->uri, subpath_c, sizeof(subpath_c));

    CHAR* p_body_c = NULL;
    size_t body_len = 0u;
    if (strcmp(p_method_c, "POST") == 0)
    {
        if (recv_bounded_body(p_req_s, PORTAL_MAX_APP_JSON_BYTES, &p_body_c, &body_len) < STATUS_OK)
        {
            return ESP_OK;
        }
    }

    UINT16 status_u16 = 500u;
    CHAR content_type_c[48] = "application/json";
    CHAR* p_resp_body_c = NULL;
    size_t resp_body_len = 0u;

    STATUS_E invoke_e = CLOCK_ENGINE_invoke_app_http(
        p_method_c,
        subpath_c,
        (p_body_c != NULL) ? p_body_c : "",
        body_len,
        &status_u16,
        content_type_c,
        sizeof(content_type_c),
        &p_resp_body_c,
        &resp_body_len
    );

    if (p_body_c != NULL)
    {
        free(p_body_c);
    }

    if (invoke_e < STATUS_OK && p_resp_body_c == NULL)
    {
        const CHAR* p_err_status_c = SHELL_RPC_http_status_to_str(status_u16);
        return send_json_error(
            p_req_s,
            (p_err_status_c != NULL) ? p_err_status_c : "500 Internal Server Error",
            "luau_bridge_unavailable"
        );
    }

    CHAR fallback_status_c[32] = {0};
    const CHAR* p_status_line_c = SHELL_RPC_http_status_to_str(status_u16);
    if (p_status_line_c == NULL)
    {
        (void)snprintf(fallback_status_c, sizeof(fallback_status_c), "%u Status", (unsigned)status_u16);
        p_status_line_c = fallback_status_c;
    }

    httpd_resp_set_status(p_req_s, p_status_line_c);
    httpd_resp_set_type(p_req_s, content_type_c);
    httpd_resp_set_hdr(p_req_s, "Cache-Control", "no-store");
    set_cors_headers(p_req_s);

    esp_err_t send_err = httpd_resp_send(
        p_req_s,
        (p_resp_body_c != NULL) ? p_resp_body_c : "",
        (ssize_t)resp_body_len
    );

    if (p_resp_body_c != NULL)
    {
        free(p_resp_body_c);
    }

    return send_err;
}

static esp_err_t handle_app_http_get(httpd_req_t* p_req_s)
{
    return forward_app_http(p_req_s, "GET");
}

static esp_err_t handle_app_http_post(httpd_req_t* p_req_s)
{
    return forward_app_http(p_req_s, "POST");
}

static esp_err_t handle_cors_options(httpd_req_t* p_req_s)
{
    NETWORKING_notify_portal_activity();
    httpd_resp_set_status(p_req_s, "204 No Content");
    set_cors_headers(p_req_s);
    (void)httpd_resp_set_hdr(p_req_s, "Access-Control-Max-Age", "86400");
    return httpd_resp_send(p_req_s, NULL, 0);
}

/*=============================================================================*/
/*][ LOCAL : WebSocket Live Console (/ws/console) ][===========================*/
/*=============================================================================*/

static esp_err_t ws_send_json_to_fd(httpd_handle_t server, int fd_i32, cJSON* p_root)
{
    if (server == NULL || p_root == NULL)
    {
        return ESP_ERR_INVALID_ARG;
    }

    CHAR* p_text_c = cJSON_PrintUnformatted(p_root);
    if (p_text_c == NULL)
    {
        return ESP_ERR_NO_MEM;
    }

    httpd_ws_frame_t pkt_s = {0};
    pkt_s.final   = true;
    pkt_s.type    = HTTPD_WS_TYPE_TEXT;
    pkt_s.payload = (uint8_t*)p_text_c;
    pkt_s.len     = strlen(p_text_c);

    esp_err_t err = httpd_ws_send_frame_async(server, fd_i32, &pkt_s);
    cJSON_free(p_text_c);
    return err;
}

static void ws_drain_console_work(void* p_arg)
{
    (void)p_arg;
    __atomic_store_n(&ws_work_queued_b, FALSE, __ATOMIC_RELEASE);

    httpd_handle_t server = http_server_s;
    if (server == NULL || ws_mutex_s == NULL ||
        __atomic_load_n(&ws_stopping_b, __ATOMIC_ACQUIRE) == TRUE)
    {
        return;
    }

    PORTAL_WS_CLIENT_T snapshot_s[PORTAL_MAX_WS_CLIENTS] = {{0}};
    UINT32 active_count_u32 = 0u;

    (void)xSemaphoreTake(ws_mutex_s, portMAX_DELAY);
    for (size_t i = 0u; i < PORTAL_MAX_WS_CLIENTS; i++)
    {
        if (ws_clients_s[i].active_b == TRUE)
        {
            if (httpd_ws_get_fd_info(server, ws_clients_s[i].fd_i32) != HTTPD_WS_CLIENT_WEBSOCKET)
            {
                memset(&ws_clients_s[i], 0, sizeof(ws_clients_s[i]));
            }
            else
            {
                snapshot_s[i] = ws_clients_s[i];
                active_count_u32++;
            }
        }
    }

    if (active_count_u32 == 0u && ws_drain_timer_s != NULL)
    {
        (void)esp_timer_stop(ws_drain_timer_s);
    }
    (void)xSemaphoreGive(ws_mutex_s);

    if (active_count_u32 == 0u)
    {
        return;
    }

    CLOCK_CONSOLE_ENTRY_T batch_s[PORTAL_WS_DRAIN_BATCH];
    BOOL mirror_b = CLOCK_ENGINE_console_get_engine_mirror();
    const CHAR* p_active_slot_c = CLOCK_ENGINE_get_active_slot_name();

    for (size_t i = 0u; i < PORTAL_MAX_WS_CLIENTS; i++)
    {
        if (snapshot_s[i].active_b != TRUE)
        {
            continue;
        }
        if (__atomic_load_n(&ws_stopping_b, __ATOMIC_ACQUIRE) == TRUE || http_server_s == NULL)
        {
            return;
        }

        int fd_i32 = snapshot_s[i].fd_i32;
        UINT32 cur_seq_u32 = snapshot_s[i].last_seq_u32;
        BOOL hello_sent_b = (snapshot_s[i].needs_hello_b == TRUE) ? FALSE : TRUE;
        BOOL send_failed_b = FALSE;

        if (snapshot_s[i].needs_hello_b == TRUE)
        {
            cJSON* p_hello = cJSON_CreateObject();
            if (p_hello != NULL)
            {
                cJSON_AddStringToObject(p_hello, "type", "hello");
                cJSON_AddBoolToObject(p_hello, "engine_logs", (mirror_b == TRUE) ? 1 : 0);
                cJSON_AddStringToObject(p_hello, "active_slot", p_active_slot_c);
                if (ws_send_json_to_fd(server, fd_i32, p_hello) != ESP_OK)
                {
                    send_failed_b = TRUE;
                }
                else
                {
                    hello_sent_b = TRUE;
                }
                cJSON_Delete(p_hello);
            }
        }

        if (send_failed_b == FALSE)
        {
            for (UINT32 pass = 0u; pass < PORTAL_WS_MAX_BATCHES_PER_TICK; pass++)
            {
                UINT32 count_u32 = CLOCK_ENGINE_console_read_since(
                    cur_seq_u32,
                    batch_s,
                    PORTAL_WS_DRAIN_BATCH,
                    NULL
                );
                if (count_u32 == 0u)
                {
                    break;
                }

                for (UINT32 idx = 0u; idx < count_u32; idx++)
                {
                    const CLOCK_CONSOLE_ENTRY_T* p_ent_s = &batch_s[idx];
                    if (mirror_b == FALSE && strcmp(p_ent_s->src_c, "engine") == 0)
                    {
                        cur_seq_u32 = p_ent_s->seq_u32;
                        continue;
                    }

                    cJSON* p_log = SHELL_RPC_create_console_entry_json(p_ent_s, "log");
                    if (p_log == NULL)
                    {
                        break;
                    }

                    esp_err_t send_err = ws_send_json_to_fd(server, fd_i32, p_log);
                    cJSON_Delete(p_log);

                    if (send_err != ESP_OK)
                    {
                        send_failed_b = TRUE;
                        break;
                    }
                    cur_seq_u32 = p_ent_s->seq_u32;
                }

                if (send_failed_b == TRUE || count_u32 < PORTAL_WS_DRAIN_BATCH)
                {
                    break;
                }
            }
        }

        (void)xSemaphoreTake(ws_mutex_s, portMAX_DELAY);
        if (ws_clients_s[i].active_b == TRUE && ws_clients_s[i].fd_i32 == fd_i32)
        {
            if (send_failed_b == TRUE)
            {
                memset(&ws_clients_s[i], 0, sizeof(ws_clients_s[i]));
            }
            else
            {
                if (hello_sent_b == TRUE)
                {
                    ws_clients_s[i].needs_hello_b = FALSE;
                }
                if (cur_seq_u32 > ws_clients_s[i].last_seq_u32)
                {
                    ws_clients_s[i].last_seq_u32 = cur_seq_u32;
                }
            }
        }
        (void)xSemaphoreGive(ws_mutex_s);
    }

    (void)xSemaphoreTake(ws_mutex_s, portMAX_DELAY);
    UINT32 remaining_u32 = 0u;
    for (size_t i = 0u; i < PORTAL_MAX_WS_CLIENTS; i++)
    {
        if (ws_clients_s[i].active_b == TRUE)
        {
            remaining_u32++;
        }
    }
    if (remaining_u32 == 0u && ws_drain_timer_s != NULL)
    {
        (void)esp_timer_stop(ws_drain_timer_s);
    }
    (void)xSemaphoreGive(ws_mutex_s);
}

static void ws_schedule_drain_work(void)
{
    httpd_handle_t server = http_server_s;
    if (server == NULL || __atomic_load_n(&ws_stopping_b, __ATOMIC_ACQUIRE) == TRUE)
    {
        return;
    }

    if (__atomic_exchange_n(&ws_work_queued_b, TRUE, __ATOMIC_ACQ_REL) == FALSE)
    {
        if (httpd_queue_work(server, &ws_drain_console_work, NULL) != ESP_OK)
        {
            __atomic_store_n(&ws_work_queued_b, FALSE, __ATOMIC_RELEASE);
        }
    }
}

static void ws_drain_timer_cb(void* p_arg)
{
    (void)p_arg;
    ws_schedule_drain_work();
}

static void ws_register_or_touch_client(httpd_handle_t server, int fd_i32, BOOL reset_cursor_b)
{
    if (ws_mutex_s == NULL || server == NULL || fd_i32 < 0)
    {
        return;
    }

    (void)xSemaphoreTake(ws_mutex_s, portMAX_DELAY);

    for (size_t i = 0u; i < PORTAL_MAX_WS_CLIENTS; i++)
    {
        if (ws_clients_s[i].active_b == TRUE &&
            ws_clients_s[i].fd_i32 != fd_i32 &&
            httpd_ws_get_fd_info(server, ws_clients_s[i].fd_i32) != HTTPD_WS_CLIENT_WEBSOCKET)
        {
            memset(&ws_clients_s[i], 0, sizeof(ws_clients_s[i]));
        }
    }

    ssize_t slot_idx = -1;
    for (size_t i = 0u; i < PORTAL_MAX_WS_CLIENTS; i++)
    {
        if (ws_clients_s[i].active_b == TRUE && ws_clients_s[i].fd_i32 == fd_i32)
        {
            slot_idx = (ssize_t)i;
            break;
        }
    }

    if (slot_idx >= 0)
    {
        if (reset_cursor_b == TRUE)
        {
            ws_clients_s[slot_idx].last_seq_u32  = 0u;
            ws_clients_s[slot_idx].needs_hello_b = TRUE;
        }
    }
    else
    {
        for (size_t i = 0u; i < PORTAL_MAX_WS_CLIENTS; i++)
        {
            if (ws_clients_s[i].active_b == FALSE)
            {
                slot_idx = (ssize_t)i;
                break;
            }
        }

        if (slot_idx < 0)
        {
            /* Evict slot 0 if all 4 slots are occupied so new tab is never locked out. */
            if (ws_clients_s[0].active_b == TRUE && ws_clients_s[0].fd_i32 >= 0)
            {
                (void)httpd_sess_trigger_close(server, ws_clients_s[0].fd_i32);
            }
            slot_idx = 0;
        }

        ws_clients_s[slot_idx].active_b      = TRUE;
        ws_clients_s[slot_idx].fd_i32        = fd_i32;
        ws_clients_s[slot_idx].last_seq_u32  = 0u;
        ws_clients_s[slot_idx].needs_hello_b = TRUE;
    }

    if (ws_drain_timer_s != NULL && !esp_timer_is_active(ws_drain_timer_s))
    {
        (void)esp_timer_start_periodic(ws_drain_timer_s, PORTAL_WS_DRAIN_PERIOD_US);
    }

    (void)xSemaphoreGive(ws_mutex_s);
}

static void ws_broadcast_engine_state(httpd_handle_t server, BOOL engine_logs_b)
{
    if (server == NULL || ws_mutex_s == NULL)
    {
        return;
    }

    int fds_i32[PORTAL_MAX_WS_CLIENTS];
    size_t count = 0u;

    (void)xSemaphoreTake(ws_mutex_s, portMAX_DELAY);
    for (size_t i = 0u; i < PORTAL_MAX_WS_CLIENTS; i++)
    {
        if (ws_clients_s[i].active_b == TRUE)
        {
            fds_i32[count++] = ws_clients_s[i].fd_i32;
        }
    }
    (void)xSemaphoreGive(ws_mutex_s);

    if (count == 0u)
    {
        return;
    }

    cJSON* p_state = cJSON_CreateObject();
    if (p_state == NULL)
    {
        return;
    }
    cJSON_AddStringToObject(p_state, "type", "state");
    cJSON_AddBoolToObject(p_state, "engine_logs", (engine_logs_b == TRUE) ? 1 : 0);

    for (size_t i = 0u; i < count; i++)
    {
        if (httpd_ws_get_fd_info(server, fds_i32[i]) == HTTPD_WS_CLIENT_WEBSOCKET)
        {
            (void)ws_send_json_to_fd(server, fds_i32[i], p_state);
        }
    }

    cJSON_Delete(p_state);
}

static esp_err_t handle_ws_console(httpd_req_t* p_req_s)
{
    NETWORKING_notify_portal_activity();

    httpd_handle_t server = http_server_s;
    if (server == NULL)
    {
        return ESP_FAIL;
    }

    int fd_i32 = httpd_req_to_sockfd(p_req_s);
    if (p_req_s->method == HTTP_GET)
    {
        ws_register_or_touch_client(server, fd_i32, TRUE);
        ws_schedule_drain_work();
        return ESP_OK;
    }

    ws_register_or_touch_client(server, fd_i32, FALSE);

    httpd_ws_frame_t ws_pkt_s = {0};
    esp_err_t err = httpd_ws_recv_frame(p_req_s, &ws_pkt_s, 0);
    if (err != ESP_OK)
    {
        return err;
    }
    if (ws_pkt_s.len > PORTAL_WS_MAX_RX_BYTES)
    {
        return ESP_FAIL;
    }

    UINT8 rx_buf_u8[PORTAL_WS_MAX_RX_BYTES + 1u] = {0};
    if (ws_pkt_s.len > 0u)
    {
        ws_pkt_s.payload = rx_buf_u8;
        err = httpd_ws_recv_frame(p_req_s, &ws_pkt_s, ws_pkt_s.len);
        if (err != ESP_OK)
        {
            return err;
        }
        rx_buf_u8[ws_pkt_s.len] = '\0';
    }

    if (ws_pkt_s.type != HTTPD_WS_TYPE_TEXT || ws_pkt_s.len == 0u)
    {
        return ESP_OK;
    }

    cJSON* p_json = cJSON_ParseWithLength((const CHAR*)rx_buf_u8, ws_pkt_s.len);
    if (cJSON_IsObject(p_json))
    {
        const cJSON* p_cmd = cJSON_GetObjectItemCaseSensitive(p_json, "cmd");
        if (cJSON_IsString(p_cmd) && p_cmd->valuestring != NULL)
        {
            if (strcmp(p_cmd->valuestring, "set_engine_logs") == 0)
            {
                const cJSON* p_en = cJSON_GetObjectItemCaseSensitive(p_json, "enabled");
                BOOL enabled_b = cJSON_IsTrue(p_en) ? TRUE : FALSE;
                CLOCK_ENGINE_console_set_engine_mirror(enabled_b);
                ws_broadcast_engine_state(server, enabled_b);
            }
            else if (strcmp(p_cmd->valuestring, "clear") == 0)
            {
                CLOCK_ENGINE_console_clear();
            }
            else if (strcmp(p_cmd->valuestring, "ping") == 0)
            {
                cJSON* p_pong = cJSON_CreateObject();
                if (p_pong != NULL)
                {
                    cJSON_AddStringToObject(p_pong, "type", "pong");
                    cJSON_AddNumberToObject(p_pong, "uptime_ms", (double)(esp_timer_get_time() / 1000LL));
                    (void)ws_send_json_to_fd(server, fd_i32, p_pong);
                    cJSON_Delete(p_pong);
                }
            }
        }
    }
    cJSON_Delete(p_json);

    ws_schedule_drain_work();
    return ESP_OK;
}

/*=============================================================================*/
/*][ GLOBAL : Function Definitions ][==========================================*/
/*=============================================================================*/

STATUS_E PORTAL_HTTP_start(void)
{
    if (http_server_s != NULL)
    {
        return STATUS_OK;
    }

    if (ws_mutex_s == NULL)
    {
        ws_mutex_s = xSemaphoreCreateMutex();
        if (ws_mutex_s == NULL)
        {
            return STATUS_ERR;
        }
    }

    if (ws_drain_timer_s == NULL)
    {
        esp_timer_create_args_t ws_timer_args_s = {0};
        ws_timer_args_s.callback = &ws_drain_timer_cb;
        ws_timer_args_s.name     = "wc_ws_drain";
        if (esp_timer_create(&ws_timer_args_s, &ws_drain_timer_s) != ESP_OK)
        {
            ws_drain_timer_s = NULL;
            return STATUS_ERR;
        }
    }

    (void)esp_timer_stop(ws_drain_timer_s);
    (void)xSemaphoreTake(ws_mutex_s, portMAX_DELAY);
    memset(ws_clients_s, 0, sizeof(ws_clients_s));
    (void)xSemaphoreGive(ws_mutex_s);
    __atomic_store_n(&ws_work_queued_b, FALSE, __ATOMIC_RELEASE);
    __atomic_store_n(&ws_stopping_b, FALSE, __ATOMIC_RELEASE);

    httpd_config_t cfg_s = HTTPD_DEFAULT_CONFIG();
    cfg_s.stack_size        = PORTAL_HTTP_STACK_BYTES;
    cfg_s.max_uri_handlers  = PORTAL_HTTP_MAX_URI_HANDLERS;
    cfg_s.max_open_sockets  = PORTAL_HTTP_MAX_OPEN_SOCKETS;
    cfg_s.lru_purge_enable  = true;
    cfg_s.uri_match_fn      = httpd_uri_match_wildcard;
    cfg_s.recv_wait_timeout = 10u;
    cfg_s.send_wait_timeout = 10u;

    esp_err_t err = httpd_start(&http_server_s, &cfg_s);
    if (err != ESP_OK)
    {
        http_server_s = NULL;
        ESP_LOGE(LOG_TAG, "httpd_start failed (%s).", esp_err_to_name(err));
        return STATUS_ERR;
    }

    static const httpd_uri_t k_uris_s[] = {
        { .uri = "/",                            .method = HTTP_GET,  .handler = &handle_get_root },
        { .uri = "/favicon.ico",                 .method = HTTP_GET,  .handler = &handle_get_favicon },
        { .uri = "/generate_204",                .method = HTTP_GET,  .handler = &handle_captive_probe },
        { .uri = "/gen_204",                     .method = HTTP_GET,  .handler = &handle_captive_probe },
        { .uri = "/hotspot-detect.html",         .method = HTTP_GET,  .handler = &handle_captive_probe },
        { .uri = "/connecttest.txt",             .method = HTTP_GET,  .handler = &handle_captive_probe },
        { .uri = "/ncsi.txt",                    .method = HTTP_GET,  .handler = &handle_captive_probe },
        { .uri = "/redirect",                    .method = HTTP_GET,  .handler = &handle_captive_probe },
        { .uri = "/api/system/status",           .method = HTTP_GET,  .handler = &handle_get_system_status },
        { .uri = "/api/system/time",             .method = HTTP_POST, .handler = &handle_post_system_time },
        { .uri = "/api/system/config",           .method = HTTP_POST, .handler = &handle_post_system_config },
        { .uri = "/api/system/wifi/scan",        .method = HTTP_GET,  .handler = &handle_get_wifi_scan },
        { .uri = "/api/system/wifi/connect",     .method = HTTP_POST, .handler = &handle_post_wifi_connect },
        { .uri = "/api/system/wifi/forget",      .method = HTTP_POST, .handler = &handle_post_wifi_forget },
        { .uri = "/api/system/bundle/file",      .method = HTTP_GET,  .handler = &handle_get_system_bundle_file },
        { .uri = "/api/system/bundle/begin",     .method = HTTP_POST, .handler = &handle_post_bundle_begin },
        { .uri = "/api/system/bundle/chunk",     .method = HTTP_POST, .handler = &handle_post_bundle_chunk },
        { .uri = "/api/system/bundle/commit",    .method = HTTP_POST, .handler = &handle_post_bundle_commit },
        { .uri = "/api/system/bundle/rollback",  .method = HTTP_POST, .handler = &handle_post_bundle_rollback },
        { .uri = "/api/system/bundle",           .method = HTTP_GET,  .handler = &handle_get_system_bundle },
        { .uri = "/api/ota",                     .method = HTTP_POST,    .handler = &handle_post_ota },
        { .uri = "/api/app/*",                   .method = HTTP_GET,     .handler = &handle_app_http_get },
        { .uri = "/api/app/*",                   .method = HTTP_POST,    .handler = &handle_app_http_post },
        { .uri = "/ws/console",                  .method = HTTP_GET,     .handler = &handle_ws_console, .is_websocket = true },
        { .uri = "/api/*",                       .method = HTTP_OPTIONS, .handler = &handle_cors_options },
    };

    for (size_t i = 0u; i < (sizeof(k_uris_s) / sizeof(k_uris_s[0])); i++)
    {
        (void)httpd_register_uri_handler(http_server_s, &k_uris_s[i]);
    }

    (void)httpd_register_err_handler(http_server_s, HTTPD_404_NOT_FOUND, &handle_404_error);
    (void)httpd_register_err_handler(http_server_s, HTTPD_405_METHOD_NOT_ALLOWED, &handle_405_error);

    ESP_LOGI(LOG_TAG, "Portal HTTP server started on port 80.");
    return STATUS_OK;
}

STATUS_E PORTAL_HTTP_stop(void)
{
    if (http_server_s == NULL)
    {
        return STATUS_OK;
    }

    __atomic_store_n(&ws_stopping_b, TRUE, __ATOMIC_RELEASE);

    if (ws_drain_timer_s != NULL)
    {
        (void)esp_timer_stop(ws_drain_timer_s);
    }

    if (ws_mutex_s != NULL)
    {
        (void)xSemaphoreTake(ws_mutex_s, portMAX_DELAY);
        memset(ws_clients_s, 0, sizeof(ws_clients_s));
        (void)xSemaphoreGive(ws_mutex_s);
    }

    httpd_handle_t handle = http_server_s;
    http_server_s = NULL;
    (void)httpd_stop(handle);

    __atomic_store_n(&ws_work_queued_b, FALSE, __ATOMIC_RELEASE);
    __atomic_store_n(&ws_stopping_b, FALSE, __ATOMIC_RELEASE);

    ESP_LOGI(LOG_TAG, "Portal HTTP server stopped.");
    return STATUS_OK;
}

BOOL PORTAL_HTTP_is_running(void)
{
    return (http_server_s != NULL) ? TRUE : FALSE;
}
