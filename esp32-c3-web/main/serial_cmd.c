/*==============================================================================
 *==============================================================================
 * NAME:
 *      serial_cmd.c
 *
 * PURPOSE:
 *      Dual non-blocking WebSerial framing handler (@WC_REQ / @WC_RES / @WC_LOG)
 *      on USB_SERIAL_JTAG and UART0 supporting PING, SET_TIME, GET_CONFIG,
 *      SET_CONFIG, BUNDLE_BEGIN, BUNDLE_CHUNK, BUNDLE_COMMIT, BUNDLE_ROLLBACK,
 *      APP_HTTP, SET_LOG_STREAM, and GET_LOGS.
 *
 * DEPENDENCIES:
 *      serial_cmd.h
 *      clock_events.h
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

#include "serial_cmd.h"

#include <stdlib.h>

#include "cJSON.h"
#include "driver/uart.h"
#include "driver/usb_serial_jtag.h"
#include "esp_intr_alloc.h"
#include "hal/usb_serial_jtag_ll.h"

#include "clock_events.h"
#include "shell_config.h"
#include "shell_rpc.h"

/*=============================================================================*/
/*][ LOCAL : Constants and Types ][============================================*/
/*=============================================================================*/

#define LOG_TAG                     "serial_cmd"

#define SERIAL_CMD_TASK_STACK_BYTES (8192)
#define SERIAL_CMD_TASK_PRIO        (4)

#define SERIAL_DRIVER_BUF_BYTES     (2048)
#define SERIAL_UART_RX_BUF_BYTES    (4096)
#define SERIAL_POLL_CHUNK_BYTES     (256u)
#define SERIAL_MAX_LINE_BYTES       (4096u)
#define SERIAL_OVERFLOW_HDR_BYTES   (64u)
#define SERIAL_REQ_PREFIX           "@WC_REQ "
#define SERIAL_REQ_PREFIX_LEN       (8u)
#define SERIAL_LOG_PREFIX           "@WC_LOG "
#define SERIAL_LOG_PREFIX_LEN       (8u)
#define SERIAL_LOG_DRAIN_BATCH      (4u)
#define SERIAL_LOG_MAX_BATCHES      (4u)

typedef enum {
    SERIAL_IF_USB_JTAG  = 0,
    SERIAL_IF_UART0     = 1,
} SERIAL_INTERFACE_E;

typedef struct {
    CHAR    buf_c[SERIAL_MAX_LINE_BYTES];
    size_t  len;
    BOOL    overflow_discard_b;
    CHAR    overflow_hdr_c[SERIAL_OVERFLOW_HDR_BYTES];
} SERIAL_LINE_ACCUM_T;

/*=============================================================================*/
/*][ LOCAL : Variables ][======================================================*/
/*=============================================================================*/

static BOOL                 serial_initialized_b    = FALSE;
static BOOL                 usb_jtag_ready_b        = FALSE;
static BOOL                 uart0_ready_b           = FALSE;
static TaskHandle_t         serial_task_s           = NULL;
static SemaphoreHandle_t    serial_tx_mutex_s       = NULL;

static SERIAL_LINE_ACCUM_T* p_accum_usb_s           = NULL;
static SERIAL_LINE_ACCUM_T* p_accum_uart_s          = NULL;

static volatile BOOL        usb_jtag_logs_enabled_b = TRUE;
static UINT32               usb_jtag_last_seq_u32   = 0u;
static BOOL                 usb_jtag_needs_nl_b     = FALSE;

/*=============================================================================*/
/*][ LOCAL : Low-Level Output Helpers ][=======================================*/
/*=============================================================================*/

static SemaphoreHandle_t ensure_serial_tx_mutex(void)
{
    SemaphoreHandle_t cur_s = __atomic_load_n(&serial_tx_mutex_s, __ATOMIC_ACQUIRE);
    if (cur_s != NULL)
    {
        return cur_s;
    }

    SemaphoreHandle_t cand_s = xSemaphoreCreateRecursiveMutex();
    if (cand_s == NULL)
    {
        return NULL;
    }

    SemaphoreHandle_t expected_s = NULL;
    if (!__atomic_compare_exchange_n(
            &serial_tx_mutex_s,
            &expected_s,
            cand_s,
            0,
            __ATOMIC_ACQ_REL,
            __ATOMIC_ACQUIRE))
    {
        vSemaphoreDelete(cand_s);
        return expected_s;
    }

    return cand_s;
}

static void write_raw_to_interface(SERIAL_INTERFACE_E iface_e, const CHAR* p_data_c, size_t len)
{
    if (p_data_c == NULL || len == 0u)
    {
        return;
    }

    if (iface_e == SERIAL_IF_USB_JTAG && usb_jtag_ready_b == TRUE && usb_serial_jtag_is_connected())
    {
        if (usb_jtag_needs_nl_b == TRUE)
        {
            for (UINT8 nl_try_u8 = 0u; nl_try_u8 < 4u; nl_try_u8++)
            {
                if (usb_serial_jtag_write_bytes("\n", 1u, pdMS_TO_TICKS(50)) > 0)
                {
                    usb_jtag_needs_nl_b = FALSE;
                    break;
                }
            }
        }

        if (usb_jtag_needs_nl_b == FALSE)
        {
            size_t sent = 0u;
            UINT8 zero_writes_u8 = 0u;
            while (sent < len)
            {
                int wrote = usb_serial_jtag_write_bytes(
                    p_data_c + sent,
                    len - sent,
                    pdMS_TO_TICKS(50)
                );
                if (wrote <= 0)
                {
                    zero_writes_u8++;
                    if (zero_writes_u8 >= 4u)
                    {
                        break;
                    }
                    continue;
                }
                zero_writes_u8 = 0u;
                sent += (size_t)wrote;
            }
            if (sent > 0u && sent < len && p_data_c[sent - 1u] != '\n')
            {
                usb_jtag_needs_nl_b = TRUE;
            }
        }
        /* ESP32-C3 USB-Serial-JTAG buffers <64 B packets until endpoint FIFO flush. */
        usb_serial_jtag_ll_txfifo_flush();
    }
    else if (iface_e == SERIAL_IF_UART0 && uart0_ready_b == TRUE)
    {
        (void)uart_write_bytes(UART_NUM_0, p_data_c, len);
        (void)uart_wait_tx_done(UART_NUM_0, pdMS_TO_TICKS(100));
    }
}

static void send_serial_response(
    SERIAL_INTERFACE_E iface_e,
    const CHAR* p_id_c,
    BOOL ok_b,
    cJSON* p_payload_json
)
{
    const CHAR* p_safe_id_c = (p_id_c != NULL && p_id_c[0] != '\0') ? p_id_c : "0";
    CHAR* p_json_str_c = (p_payload_json != NULL) ? cJSON_PrintUnformatted(p_payload_json) : NULL;
    const CHAR* p_body_c = (p_json_str_c != NULL) ? p_json_str_c : "{\"error\":\"json_oom\"}";
    size_t body_len = strlen(p_body_c);

    CHAR header_c[96] = {0};
    int hdr_len = snprintf(
        header_c,
        sizeof(header_c),
        "@WC_RES %s %d ",
        p_safe_id_c,
        (ok_b == TRUE && p_json_str_c != NULL) ? 1 : 0
    );

    if (hdr_len > 0)
    {
        size_t hdr_bytes = ((size_t)hdr_len < sizeof(header_c))
            ? (size_t)hdr_len
            : (sizeof(header_c) - 1u);
        size_t frame_len = hdr_bytes + body_len + 1u;
        CHAR* p_frame_c = (CHAR*)malloc(frame_len + 1u);
        if (p_frame_c != NULL)
        {
            memcpy(p_frame_c, header_c, hdr_bytes);
            memcpy(p_frame_c + hdr_bytes, p_body_c, body_len);
            p_frame_c[hdr_bytes + body_len]      = '\n';
            p_frame_c[hdr_bytes + body_len + 1u] = '\0';

            if (serial_tx_mutex_s != NULL)
            {
                (void)xSemaphoreTakeRecursive(serial_tx_mutex_s, portMAX_DELAY);
            }
            write_raw_to_interface(iface_e, p_frame_c, frame_len);
            if (serial_tx_mutex_s != NULL)
            {
                (void)xSemaphoreGiveRecursive(serial_tx_mutex_s);
            }
            free(p_frame_c);
        }
        else
        {
            static const CHAR k_oom_line_c[] = "@WC_RES 0 0 {\"error\":\"frame_oom\"}\n";
            if (serial_tx_mutex_s != NULL)
            {
                (void)xSemaphoreTakeRecursive(serial_tx_mutex_s, portMAX_DELAY);
            }
            write_raw_to_interface(iface_e, k_oom_line_c, sizeof(k_oom_line_c) - 1u);
            if (serial_tx_mutex_s != NULL)
            {
                (void)xSemaphoreGiveRecursive(serial_tx_mutex_s);
            }
        }
    }

    if (p_json_str_c != NULL)
    {
        cJSON_free(p_json_str_c);
    }
}

static void send_serial_error(SERIAL_INTERFACE_E iface_e, const CHAR* p_id_c, const CHAR* p_err_c)
{
    cJSON* p_err = cJSON_CreateObject();
    if (p_err != NULL)
    {
        cJSON_AddStringToObject(p_err, "error", (p_err_c != NULL) ? p_err_c : "error");
    }
    send_serial_response(iface_e, p_id_c, FALSE, p_err);
    cJSON_Delete(p_err);
}

static void send_serial_rpc_result(
    SERIAL_INTERFACE_E iface_e,
    const CHAR* p_id_c,
    SHELL_RPC_RESULT_T* p_res_s
)
{
    if (p_res_s->ok_b == TRUE && p_res_s->p_resp_json != NULL)
    {
        send_serial_response(iface_e, p_id_c, TRUE, p_res_s->p_resp_json);
    }
    else
    {
        send_serial_error(
            iface_e,
            p_id_c,
            (p_res_s->p_err_code_c != NULL) ? p_res_s->p_err_code_c : "error"
        );
    }

    SHELL_RPC_result_cleanup(p_res_s);
}

static BOOL try_write_usb_jtag_log_line(const CHAR* p_data_c, size_t len, BOOL* p_wrote_any_b)
{
    if (p_wrote_any_b != NULL)
    {
        *p_wrote_any_b = FALSE;
    }
    if (p_data_c == NULL || len == 0u)
    {
        return TRUE;
    }
    if (usb_jtag_ready_b != TRUE || !usb_serial_jtag_is_connected())
    {
        return FALSE;
    }

    if (usb_jtag_needs_nl_b == TRUE)
    {
        if (usb_serial_jtag_write_bytes("\n", 1u, 0) <= 0)
        {
            return FALSE;
        }
        usb_jtag_needs_nl_b = FALSE;
    }

    size_t sent = 0u;
    UINT8 zero_writes_u8 = 0u;
    while (sent < len)
    {
        TickType_t wait_ticks = (zero_writes_u8 == 0u) ? 0 : pdMS_TO_TICKS(2);
        int wrote = usb_serial_jtag_write_bytes(
            p_data_c + sent,
            len - sent,
            wait_ticks
        );
        if (wrote <= 0)
        {
            zero_writes_u8++;
            if (zero_writes_u8 >= 2u)
            {
                if (sent > 0u)
                {
                    if (p_wrote_any_b != NULL)
                    {
                        *p_wrote_any_b = TRUE;
                    }
                    if (usb_serial_jtag_write_bytes("\n", 1u, 0) <= 0)
                    {
                        usb_jtag_needs_nl_b = TRUE;
                    }
                }
                usb_serial_jtag_ll_txfifo_flush();
                return FALSE;
            }
            continue;
        }
        zero_writes_u8 = 0u;
        sent += (size_t)wrote;
    }

    if (p_wrote_any_b != NULL)
    {
        *p_wrote_any_b = TRUE;
    }
    /* ESP32-C3 USB-Serial-JTAG buffers <64 B packets until endpoint FIFO flush. */
    usb_serial_jtag_ll_txfifo_flush();
    return TRUE;
}

static void drain_usb_jtag_console_logs(void)
{
    if (usb_jtag_ready_b != TRUE || usb_jtag_logs_enabled_b != TRUE || !usb_serial_jtag_is_connected())
    {
        return;
    }

    CLOCK_CONSOLE_ENTRY_T batch_s[SERIAL_LOG_DRAIN_BATCH];
    CHAR stack_frame_c[512];
    UINT32 emitted_u32 = 0u;

    for (UINT32 pass = 0u; pass < SERIAL_LOG_MAX_BATCHES && emitted_u32 < SERIAL_LOG_DRAIN_BATCH; pass++)
    {
        if (usb_jtag_logs_enabled_b != TRUE || !usb_serial_jtag_is_connected())
        {
            break;
        }

        UINT32 count_u32 = CLOCK_ENGINE_console_read_since(
            usb_jtag_last_seq_u32,
            batch_s,
            SERIAL_LOG_DRAIN_BATCH,
            NULL
        );
        if (count_u32 == 0u)
        {
            break;
        }

        BOOL mirror_b  = CLOCK_ENGINE_console_get_engine_mirror();
        BOOL stalled_b = FALSE;

        for (UINT32 i = 0u; i < count_u32 && emitted_u32 < SERIAL_LOG_DRAIN_BATCH; i++)
        {
            if (!usb_serial_jtag_is_connected())
            {
                return;
            }

            const CLOCK_CONSOLE_ENTRY_T* p_ent_s = &batch_s[i];
            if (mirror_b == FALSE && strcmp(p_ent_s->src_c, "engine") == 0)
            {
                usb_jtag_last_seq_u32 = p_ent_s->seq_u32;
                continue;
            }

            cJSON* p_obj = SHELL_RPC_create_console_entry_json(p_ent_s, NULL);
            if (p_obj == NULL)
            {
                stalled_b = TRUE;
                break;
            }

            CHAR* p_json_c = cJSON_PrintUnformatted(p_obj);
            cJSON_Delete(p_obj);
            if (p_json_c == NULL)
            {
                stalled_b = TRUE;
                break;
            }

            size_t json_len  = strlen(p_json_c);
            size_t frame_len = SERIAL_LOG_PREFIX_LEN + json_len + 1u;
            CHAR* p_frame_c  = stack_frame_c;
            CHAR* p_heap_c   = NULL;

            if ((frame_len + 1u) > sizeof(stack_frame_c))
            {
                p_heap_c  = (CHAR*)malloc(frame_len + 1u);
                p_frame_c = p_heap_c;
            }

            BOOL wrote_ok_b  = FALSE;
            BOOL wrote_any_b = FALSE;
            if (p_frame_c != NULL)
            {
                memcpy(p_frame_c, SERIAL_LOG_PREFIX, SERIAL_LOG_PREFIX_LEN);
                memcpy(p_frame_c + SERIAL_LOG_PREFIX_LEN, p_json_c, json_len);
                p_frame_c[SERIAL_LOG_PREFIX_LEN + json_len]      = '\n';
                p_frame_c[SERIAL_LOG_PREFIX_LEN + json_len + 1u] = '\0';

                if (serial_tx_mutex_s != NULL)
                {
                    (void)xSemaphoreTakeRecursive(serial_tx_mutex_s, portMAX_DELAY);
                }
                wrote_ok_b = try_write_usb_jtag_log_line(p_frame_c, frame_len, &wrote_any_b);
                if (serial_tx_mutex_s != NULL)
                {
                    (void)xSemaphoreGiveRecursive(serial_tx_mutex_s);
                }

                if (wrote_ok_b == TRUE || wrote_any_b == TRUE)
                {
                    usb_jtag_last_seq_u32 = p_ent_s->seq_u32;
                    emitted_u32++;
                }
            }

            if (p_heap_c != NULL)
            {
                free(p_heap_c);
            }
            cJSON_free(p_json_c);

            if (wrote_ok_b != TRUE)
            {
                stalled_b = TRUE;
                break;
            }
        }

        if (stalled_b == TRUE || count_u32 < SERIAL_LOG_DRAIN_BATCH)
        {
            break;
        }
    }
}

/*=============================================================================*/
/*][ LOCAL : Command Handlers ][===============================================*/
/*=============================================================================*/

static void handle_cmd_ping(SERIAL_INTERFACE_E iface_e, const CHAR* p_id_c)
{
    CLOCK_DIAG_SNAPSHOT_T* p_snap_s = (CLOCK_DIAG_SNAPSHOT_T*)calloc(1u, sizeof(CLOCK_DIAG_SNAPSHOT_T));
    if (p_snap_s == NULL)
    {
        send_serial_error(iface_e, p_id_c, "out_of_memory");
        return;
    }

    CLOCK_ENGINE_get_diag_snapshot(p_snap_s);

    cJSON* p_res = cJSON_CreateObject();
    if (p_res == NULL)
    {
        free(p_snap_s);
        send_serial_error(iface_e, p_id_c, "out_of_memory");
        return;
    }

    CHAR build_ts_c[48] = {0};
    (void)snprintf(
        build_ts_c,
        sizeof(build_ts_c),
        "%s %s",
        (p_snap_s->build_s.build_date != NULL) ? p_snap_s->build_s.build_date : "",
        (p_snap_s->build_s.build_time != NULL) ? p_snap_s->build_s.build_time : ""
    );

    cJSON_AddStringToObject(p_res, "version", "1.0");
    cJSON_AddStringToObject(p_res, "git_tag", (p_snap_s->build_s.git_describe != NULL) ? p_snap_s->build_s.git_describe : "unknown");
    cJSON_AddStringToObject(p_res, "git_sha", (p_snap_s->build_s.git_sha != NULL) ? p_snap_s->build_s.git_sha : "unknown");
    cJSON_AddBoolToObject(p_res, "git_dirty", (p_snap_s->build_s.git_dirty_b == TRUE) ? 1 : 0);
    cJSON_AddStringToObject(p_res, "build_time", build_ts_c);
    cJSON_AddNumberToObject(p_res, "flash_mb", (double)p_snap_s->build_s.flash_size_mb_u8);
    cJSON_AddStringToObject(p_res, "active_slot", p_snap_s->active_slot_c);
    cJSON_AddStringToObject(p_res, "jp1_mode", SHELL_CONFIG_jp1_mode_to_str(p_snap_s->net_s.jp1_mode_e));

    cJSON* p_time = cJSON_AddObjectToObject(p_res, "time");
    if (p_time != NULL)
    {
        (void)SHELL_RPC_populate_time_json(p_time, p_snap_s->epoch_i64, &p_snap_s->datetime_s);
    }

    cJSON* p_wifi = cJSON_AddObjectToObject(p_res, "wifi");
    if (p_wifi != NULL)
    {
        (void)SHELL_RPC_populate_wifi_base_json(p_wifi, &p_snap_s->net_s);
        cJSON_AddStringToObject(p_wifi, "ssid", p_snap_s->net_s.ssid_c);
        cJSON_AddBoolToObject(p_wifi, "has_saved_credentials", (p_snap_s->net_s.has_saved_credentials_b == TRUE) ? 1 : 0);
    }

    free(p_snap_s);

    send_serial_response(iface_e, p_id_c, TRUE, p_res);
    cJSON_Delete(p_res);
}

static void handle_cmd_set_time(SERIAL_INTERFACE_E iface_e, const CHAR* p_id_c, const cJSON* p_req_json)
{
    SHELL_RPC_RESULT_T rpc_res_s = {0};
    (void)SHELL_RPC_exec_set_time(p_req_json, FALSE, &rpc_res_s);
    send_serial_rpc_result(iface_e, p_id_c, &rpc_res_s);
}

static void handle_cmd_get_config(SERIAL_INTERFACE_E iface_e, const CHAR* p_id_c)
{
    CLOCK_DIAG_SNAPSHOT_T* p_snap_s = (CLOCK_DIAG_SNAPSHOT_T*)calloc(1u, sizeof(CLOCK_DIAG_SNAPSHOT_T));
    if (p_snap_s == NULL)
    {
        send_serial_error(iface_e, p_id_c, "out_of_memory");
        return;
    }

    CLOCK_ENGINE_get_diag_snapshot(p_snap_s);

    cJSON* p_res = cJSON_CreateObject();
    if (p_res == NULL ||
        SHELL_RPC_populate_config_json(p_res, &p_snap_s->config_s, p_snap_s->wifi_has_password_b, TRUE) != TRUE)
    {
        cJSON_Delete(p_res);
        free(p_snap_s);
        send_serial_error(iface_e, p_id_c, "out_of_memory");
        return;
    }

    free(p_snap_s);

    send_serial_response(iface_e, p_id_c, TRUE, p_res);
    cJSON_Delete(p_res);
}

static void handle_cmd_set_config(SERIAL_INTERFACE_E iface_e, const CHAR* p_id_c, const cJSON* p_req_json)
{
    SHELL_RPC_RESULT_T rpc_res_s = {0};
    (void)SHELL_RPC_exec_set_config(p_req_json, TRUE, &rpc_res_s);
    send_serial_rpc_result(iface_e, p_id_c, &rpc_res_s);
}

static void handle_cmd_bundle_begin(SERIAL_INTERFACE_E iface_e, const CHAR* p_id_c, const cJSON* p_req_json)
{
    SHELL_RPC_RESULT_T rpc_res_s = {0};
    (void)SHELL_RPC_exec_bundle_begin(p_req_json, &rpc_res_s);
    send_serial_rpc_result(iface_e, p_id_c, &rpc_res_s);
}

static void handle_cmd_bundle_chunk(SERIAL_INTERFACE_E iface_e, const CHAR* p_id_c, const cJSON* p_req_json)
{
    SHELL_RPC_RESULT_T rpc_res_s = {0};
    (void)SHELL_RPC_exec_bundle_chunk(p_req_json, &rpc_res_s);
    send_serial_rpc_result(iface_e, p_id_c, &rpc_res_s);
}

static void handle_cmd_bundle_commit(SERIAL_INTERFACE_E iface_e, const CHAR* p_id_c)
{
    SHELL_RPC_RESULT_T rpc_res_s = {0};
    (void)SHELL_RPC_exec_bundle_commit(&rpc_res_s);
    send_serial_rpc_result(iface_e, p_id_c, &rpc_res_s);
}

static void handle_cmd_bundle_rollback(SERIAL_INTERFACE_E iface_e, const CHAR* p_id_c)
{
    SHELL_RPC_RESULT_T rpc_res_s = {0};
    (void)SHELL_RPC_exec_bundle_rollback(&rpc_res_s);
    send_serial_rpc_result(iface_e, p_id_c, &rpc_res_s);
}

static void handle_cmd_app_http(SERIAL_INTERFACE_E iface_e, const CHAR* p_id_c, const cJSON* p_req_json)
{
    if (!cJSON_IsObject(p_req_json))
    {
        send_serial_error(iface_e, p_id_c, "invalid_payload");
        return;
    }

    const cJSON* p_method = cJSON_GetObjectItemCaseSensitive(p_req_json, "method");
    const cJSON* p_path   = cJSON_GetObjectItemCaseSensitive(p_req_json, "path");
    const cJSON* p_body   = cJSON_GetObjectItemCaseSensitive(p_req_json, "body");

    if (!cJSON_IsString(p_method) || p_method->valuestring == NULL || p_method->valuestring[0] == '\0' ||
        !cJSON_IsString(p_path) || p_path->valuestring == NULL || p_path->valuestring[0] == '\0')
    {
        send_serial_error(iface_e, p_id_c, "missing_method_or_path");
        return;
    }

    const CHAR* p_body_c    = "";
    CHAR* p_printed_body_c  = NULL;
    if (cJSON_IsString(p_body) && p_body->valuestring != NULL)
    {
        p_body_c = p_body->valuestring;
    }
    else if (cJSON_IsObject(p_body) || cJSON_IsArray(p_body))
    {
        p_printed_body_c = cJSON_PrintUnformatted(p_body);
        if (p_printed_body_c != NULL)
        {
            p_body_c = p_printed_body_c;
        }
    }

    CHAR norm_path_c[256] = "/";
    SHELL_RPC_normalize_app_path(p_path->valuestring, norm_path_c, sizeof(norm_path_c));

    UINT16 status_u16 = 500u;
    CHAR content_type_c[48] = "application/json";
    CHAR* p_resp_body_c = NULL;
    size_t resp_body_len = 0u;

    STATUS_E invoke_e = CLOCK_ENGINE_invoke_app_http(
        p_method->valuestring,
        norm_path_c,
        p_body_c,
        strlen(p_body_c),
        &status_u16,
        content_type_c,
        sizeof(content_type_c),
        &p_resp_body_c,
        &resp_body_len
    );

    if (p_printed_body_c != NULL)
    {
        cJSON_free(p_printed_body_c);
    }

    if (invoke_e < STATUS_OK && p_resp_body_c == NULL)
    {
        send_serial_error(iface_e, p_id_c, "luau_bridge_unavailable");
        return;
    }

    cJSON* p_res = cJSON_CreateObject();
    cJSON_AddNumberToObject(p_res, "status", (double)status_u16);
    cJSON_AddStringToObject(p_res, "content_type", content_type_c);
    cJSON_AddStringToObject(p_res, "body", (p_resp_body_c != NULL) ? p_resp_body_c : "");

    if (p_resp_body_c != NULL)
    {
        free(p_resp_body_c);
    }

    BOOL ok_b = (status_u16 >= 200u && status_u16 < 300u) ? TRUE : FALSE;
    send_serial_response(iface_e, p_id_c, ok_b, p_res);
    cJSON_Delete(p_res);
}

static void handle_cmd_set_log_stream(SERIAL_INTERFACE_E iface_e, const CHAR* p_id_c, const cJSON* p_req_json)
{
    if (!cJSON_IsObject(p_req_json))
    {
        send_serial_error(iface_e, p_id_c, "invalid_payload");
        return;
    }

    const cJSON* p_usb = cJSON_GetObjectItemCaseSensitive(p_req_json, "usb_logs");
    if (cJSON_IsBool(p_usb))
    {
        usb_jtag_logs_enabled_b = cJSON_IsTrue(p_usb) ? TRUE : FALSE;
    }

    const cJSON* p_eng = cJSON_GetObjectItemCaseSensitive(p_req_json, "engine_logs");
    if (cJSON_IsBool(p_eng))
    {
        CLOCK_ENGINE_console_set_engine_mirror(cJSON_IsTrue(p_eng) ? TRUE : FALSE);
    }

    const cJSON* p_clear = cJSON_GetObjectItemCaseSensitive(p_req_json, "clear");
    if (cJSON_IsTrue(p_clear))
    {
        CLOCK_ENGINE_console_clear();
    }

    const cJSON* p_since = cJSON_GetObjectItemCaseSensitive(p_req_json, "since_seq");
    if (cJSON_IsNumber(p_since) && p_since->valuedouble >= 0.0)
    {
        usb_jtag_last_seq_u32 = (UINT32)p_since->valuedouble;
    }

    cJSON* p_res = cJSON_CreateObject();
    if (p_res == NULL)
    {
        send_serial_error(iface_e, p_id_c, "out_of_memory");
        return;
    }

    cJSON_AddBoolToObject(p_res, "ok", 1);
    cJSON_AddBoolToObject(p_res, "usb_logs", (usb_jtag_logs_enabled_b == TRUE) ? 1 : 0);
    cJSON_AddBoolToObject(p_res, "engine_logs", (CLOCK_ENGINE_console_get_engine_mirror() == TRUE) ? 1 : 0);
    cJSON_AddStringToObject(p_res, "active_slot", CLOCK_ENGINE_get_active_slot_name());
    send_serial_response(iface_e, p_id_c, TRUE, p_res);
    cJSON_Delete(p_res);
}

static void handle_cmd_get_logs(SERIAL_INTERFACE_E iface_e, const CHAR* p_id_c, const cJSON* p_req_json)
{
    if (!cJSON_IsObject(p_req_json))
    {
        send_serial_error(iface_e, p_id_c, "invalid_payload");
        return;
    }

    UINT32 since_seq_u32 = 0u;
    const cJSON* p_since = cJSON_GetObjectItemCaseSensitive(p_req_json, "since_seq");
    if (cJSON_IsNumber(p_since) && p_since->valuedouble >= 0.0)
    {
        since_seq_u32 = (UINT32)p_since->valuedouble;
    }

    CLOCK_CONSOLE_ENTRY_T* p_entries_s = (CLOCK_CONSOLE_ENTRY_T*)calloc(
        CLOCK_CONSOLE_RING_CAP,
        sizeof(CLOCK_CONSOLE_ENTRY_T)
    );
    if (p_entries_s == NULL)
    {
        send_serial_error(iface_e, p_id_c, "out_of_memory");
        return;
    }

    UINT32 latest_seq_u32 = 0u;
    UINT32 count_u32 = CLOCK_ENGINE_console_read_since(
        since_seq_u32,
        p_entries_s,
        CLOCK_CONSOLE_RING_CAP,
        &latest_seq_u32
    );
    BOOL mirror_b = CLOCK_ENGINE_console_get_engine_mirror();

    cJSON* p_res = cJSON_CreateObject();
    if (p_res == NULL)
    {
        free(p_entries_s);
        send_serial_error(iface_e, p_id_c, "out_of_memory");
        return;
    }

    cJSON_AddBoolToObject(p_res, "ok", 1);
    cJSON_AddNumberToObject(p_res, "latest_seq", (double)latest_seq_u32);
    cJSON_AddBoolToObject(p_res, "usb_logs", (usb_jtag_logs_enabled_b == TRUE) ? 1 : 0);
    cJSON_AddBoolToObject(p_res, "engine_logs", (mirror_b == TRUE) ? 1 : 0);
    cJSON_AddStringToObject(p_res, "active_slot", CLOCK_ENGINE_get_active_slot_name());

    cJSON* p_arr = cJSON_AddArrayToObject(p_res, "logs");
    if (p_arr != NULL)
    {
        for (UINT32 i = 0u; i < count_u32; i++)
        {
            if (mirror_b == FALSE && strcmp(p_entries_s[i].src_c, "engine") == 0)
            {
                continue;
            }
            cJSON* p_item = SHELL_RPC_create_console_entry_json(&p_entries_s[i], NULL);
            if (p_item != NULL)
            {
                cJSON_AddItemToArray(p_arr, p_item);
            }
        }
    }

    free(p_entries_s);
    send_serial_response(iface_e, p_id_c, TRUE, p_res);
    cJSON_Delete(p_res);
}

/*=============================================================================*/
/*][ LOCAL : Frame Parser & Dual Interface Reader ][===========================*/
/*=============================================================================*/

static void dispatch_serial_line(SERIAL_INTERFACE_E iface_e, CHAR* p_line_c)
{
    if (strncmp(p_line_c, SERIAL_REQ_PREFIX, SERIAL_REQ_PREFIX_LEN) != 0)
    {
        return;
    }

    CHAR* p_cursor_c = p_line_c + SERIAL_REQ_PREFIX_LEN;
    while (*p_cursor_c == ' ')
    {
        p_cursor_c++;
    }

    CHAR* p_id_start_c = p_cursor_c;
    while (*p_cursor_c != '\0' && *p_cursor_c != ' ' && *p_cursor_c != '\t')
    {
        p_cursor_c++;
    }
    if (p_cursor_c == p_id_start_c)
    {
        return;
    }

    CHAR id_c[48] = {0};
    size_t id_len = (size_t)(p_cursor_c - p_id_start_c);
    if (id_len >= sizeof(id_c))
    {
        id_len = sizeof(id_c) - 1u;
    }
    memcpy(id_c, p_id_start_c, id_len);

    while (*p_cursor_c == ' ' || *p_cursor_c == '\t')
    {
        p_cursor_c++;
    }

    CHAR* p_cmd_start_c = p_cursor_c;
    while (*p_cursor_c != '\0' && *p_cursor_c != ' ' && *p_cursor_c != '\t')
    {
        p_cursor_c++;
    }
    if (p_cursor_c == p_cmd_start_c)
    {
        send_serial_error(iface_e, id_c, "missing_command");
        return;
    }

    CHAR cmd_c[32] = {0};
    size_t cmd_len = (size_t)(p_cursor_c - p_cmd_start_c);
    if (cmd_len >= sizeof(cmd_c))
    {
        send_serial_error(iface_e, id_c, "invalid_command");
        return;
    }
    memcpy(cmd_c, p_cmd_start_c, cmd_len);

    while (*p_cursor_c == ' ' || *p_cursor_c == '\t')
    {
        p_cursor_c++;
    }

    const CHAR* p_json_str_c = (*p_cursor_c != '\0') ? p_cursor_c : "{}";
    cJSON* p_req_json = cJSON_Parse(p_json_str_c);
    if (p_req_json == NULL)
    {
        send_serial_error(iface_e, id_c, "invalid_json");
        return;
    }

    if (strcmp(cmd_c, "PING") == 0)
    {
        handle_cmd_ping(iface_e, id_c);
    }
    else if (strcmp(cmd_c, "SET_TIME") == 0)
    {
        handle_cmd_set_time(iface_e, id_c, p_req_json);
    }
    else if (strcmp(cmd_c, "GET_CONFIG") == 0)
    {
        handle_cmd_get_config(iface_e, id_c);
    }
    else if (strcmp(cmd_c, "SET_CONFIG") == 0)
    {
        handle_cmd_set_config(iface_e, id_c, p_req_json);
    }
    else if (strcmp(cmd_c, "BUNDLE_BEGIN") == 0)
    {
        handle_cmd_bundle_begin(iface_e, id_c, p_req_json);
    }
    else if (strcmp(cmd_c, "BUNDLE_CHUNK") == 0)
    {
        handle_cmd_bundle_chunk(iface_e, id_c, p_req_json);
    }
    else if (strcmp(cmd_c, "BUNDLE_COMMIT") == 0)
    {
        handle_cmd_bundle_commit(iface_e, id_c);
    }
    else if (strcmp(cmd_c, "BUNDLE_ROLLBACK") == 0)
    {
        handle_cmd_bundle_rollback(iface_e, id_c);
    }
    else if (strcmp(cmd_c, "APP_HTTP") == 0)
    {
        handle_cmd_app_http(iface_e, id_c, p_req_json);
    }
    else if (strcmp(cmd_c, "SET_LOG_STREAM") == 0)
    {
        handle_cmd_set_log_stream(iface_e, id_c, p_req_json);
    }
    else if (strcmp(cmd_c, "GET_LOGS") == 0)
    {
        handle_cmd_get_logs(iface_e, id_c, p_req_json);
    }
    else
    {
        send_serial_error(iface_e, id_c, "unknown_command");
    }

    cJSON_Delete(p_req_json);
}

static void reply_line_overflow_if_wc_req(SERIAL_INTERFACE_E iface_e, const CHAR* p_hdr_c)
{
    if (p_hdr_c == NULL || strncmp(p_hdr_c, SERIAL_REQ_PREFIX, SERIAL_REQ_PREFIX_LEN) != 0)
    {
        return;
    }

    const CHAR* p_cursor_c = p_hdr_c + SERIAL_REQ_PREFIX_LEN;
    while (*p_cursor_c == ' ' || *p_cursor_c == '\t')
    {
        p_cursor_c++;
    }

    const CHAR* p_id_start_c = p_cursor_c;
    while (*p_cursor_c != '\0' && *p_cursor_c != ' ' && *p_cursor_c != '\t')
    {
        p_cursor_c++;
    }

    CHAR id_c[48] = "0";
    size_t id_len = (size_t)(p_cursor_c - p_id_start_c);
    if (id_len > 0u)
    {
        if (id_len >= sizeof(id_c))
        {
            id_len = sizeof(id_c) - 1u;
        }
        memset(id_c, 0, sizeof(id_c));
        memcpy(id_c, p_id_start_c, id_len);
    }

    send_serial_error(iface_e, id_c, "line_too_long");
}

static void feed_bytes_into_accum(
    SERIAL_INTERFACE_E iface_e,
    SERIAL_LINE_ACCUM_T* p_accum_s,
    const UINT8* p_rx_u8,
    size_t rx_len
)
{
    for (size_t i = 0u; i < rx_len; i++)
    {
        CHAR ch = (CHAR)p_rx_u8[i];
        if (ch == '\r')
        {
            continue;
        }

        if (ch == '\n')
        {
            if (p_accum_s->overflow_discard_b == TRUE)
            {
                reply_line_overflow_if_wc_req(iface_e, p_accum_s->overflow_hdr_c);
                memset(p_accum_s->overflow_hdr_c, 0, sizeof(p_accum_s->overflow_hdr_c));
                p_accum_s->overflow_discard_b = FALSE;
                p_accum_s->len = 0u;
                continue;
            }

            if (p_accum_s->len > 0u)
            {
                p_accum_s->buf_c[p_accum_s->len] = '\0';
                dispatch_serial_line(iface_e, p_accum_s->buf_c);
                p_accum_s->len = 0u;
            }
            continue;
        }

        if (p_accum_s->overflow_discard_b == TRUE)
        {
            continue;
        }

        if ((p_accum_s->len + 1u) < sizeof(p_accum_s->buf_c))
        {
            p_accum_s->buf_c[p_accum_s->len++] = ch;
        }
        else
        {
            size_t copy_len = (p_accum_s->len < (sizeof(p_accum_s->overflow_hdr_c) - 1u))
                ? p_accum_s->len
                : (sizeof(p_accum_s->overflow_hdr_c) - 1u);
            memset(p_accum_s->overflow_hdr_c, 0, sizeof(p_accum_s->overflow_hdr_c));
            memcpy(p_accum_s->overflow_hdr_c, p_accum_s->buf_c, copy_len);
            p_accum_s->overflow_discard_b = TRUE;
            p_accum_s->len = 0u;
        }
    }
}

static void task_serial_cmd(void* p_arg)
{
    (void)p_arg;

    UINT8 rx_buf_u8[SERIAL_POLL_CHUNK_BYTES];

    for (;;)
    {
        int usb_got  = 0;
        int uart_got = 0;
        BOOL usb_conn_b = (usb_jtag_ready_b == TRUE && usb_serial_jtag_is_connected()) ? TRUE : FALSE;

        if (usb_jtag_ready_b == TRUE && p_accum_usb_s != NULL)
        {
            TickType_t usb_wait = (uart0_ready_b == TRUE)
                ? 0
                : ((usb_conn_b == TRUE) ? pdMS_TO_TICKS(15) : pdMS_TO_TICKS(100));
            usb_got = usb_serial_jtag_read_bytes(rx_buf_u8, sizeof(rx_buf_u8), usb_wait);
            if (usb_got > 0)
            {
                feed_bytes_into_accum(SERIAL_IF_USB_JTAG, p_accum_usb_s, rx_buf_u8, (size_t)usb_got);
            }
        }

        if (uart0_ready_b == TRUE && p_accum_uart_s != NULL)
        {
            TickType_t idle_wait = (usb_conn_b == TRUE) ? pdMS_TO_TICKS(15) : pdMS_TO_TICKS(100);
            TickType_t uart_wait = (usb_got > 0) ? 0 : idle_wait;
            uart_got = uart_read_bytes(UART_NUM_0, rx_buf_u8, sizeof(rx_buf_u8), uart_wait);
            if (uart_got > 0)
            {
                feed_bytes_into_accum(SERIAL_IF_UART0, p_accum_uart_s, rx_buf_u8, (size_t)uart_got);
            }
        }

        if (usb_conn_b == TRUE && usb_jtag_logs_enabled_b == TRUE)
        {
            drain_usb_jtag_console_logs();
        }

        if (usb_jtag_ready_b == FALSE && uart0_ready_b == FALSE)
        {
            vTaskDelay(pdMS_TO_TICKS(100));
        }
    }
}

/*=============================================================================*/
/*][ GLOBAL : Function Definitions ][==========================================*/
/*=============================================================================*/

BOOL SERIAL_CMD_lock_tx(UINT32 timeout_ms_u32)
{
    if (xPortInIsrContext())
    {
        return FALSE;
    }

    SemaphoreHandle_t mtx_s = ensure_serial_tx_mutex();
    if (mtx_s == NULL)
    {
        return FALSE;
    }

    TickType_t wait_ticks = (timeout_ms_u32 == UINT32_MAX)
        ? portMAX_DELAY
        : pdMS_TO_TICKS(timeout_ms_u32);
    return (xSemaphoreTakeRecursive(mtx_s, wait_ticks) == pdTRUE) ? TRUE : FALSE;
}

void SERIAL_CMD_unlock_tx(void)
{
    if (xPortInIsrContext())
    {
        return;
    }

    SemaphoreHandle_t mtx_s = __atomic_load_n(&serial_tx_mutex_s, __ATOMIC_ACQUIRE);
    if (mtx_s == NULL)
    {
        return;
    }

    (void)xSemaphoreGiveRecursive(mtx_s);
}

STATUS_E SERIAL_CMD_init(void)
{
    if (serial_initialized_b == TRUE)
    {
        return STATUS_OK;
    }

    SemaphoreHandle_t mtx_s = ensure_serial_tx_mutex();
    configASSERT(mtx_s != NULL);

    p_accum_usb_s  = (SERIAL_LINE_ACCUM_T*)calloc(1u, sizeof(SERIAL_LINE_ACCUM_T));
    p_accum_uart_s = (SERIAL_LINE_ACCUM_T*)calloc(1u, sizeof(SERIAL_LINE_ACCUM_T));
    if (p_accum_usb_s == NULL || p_accum_uart_s == NULL)
    {
        ESP_LOGE(LOG_TAG, "Failed to allocate WebSerial line accumulators.");
        return STATUS_ERR;
    }

    usb_serial_jtag_driver_config_t usb_cfg_s = {0};
    usb_cfg_s.rx_buffer_size = SERIAL_DRIVER_BUF_BYTES;
    usb_cfg_s.tx_buffer_size = SERIAL_DRIVER_BUF_BYTES;
    esp_err_t usb_err = usb_serial_jtag_driver_install(&usb_cfg_s);
    if (usb_err == ESP_OK || usb_err == ESP_ERR_INVALID_STATE)
    {
        usb_jtag_ready_b = TRUE;
    }
    else
    {
        ESP_LOGW(LOG_TAG, "USB_SERIAL_JTAG driver unavailable (%s).", esp_err_to_name(usb_err));
    }

    if (uart_is_driver_installed(UART_NUM_0))
    {
        uart0_ready_b = TRUE;
    }
    else
    {
        /* Keep UART0 RX ISR in IRAM so LittleFS/NVS flash erases never overflow the 128 B FIFO at 115200 baud. */
        if (uart_driver_install(UART_NUM_0, SERIAL_UART_RX_BUF_BYTES, 0, 0, NULL, ESP_INTR_FLAG_IRAM) == ESP_OK)
        {
            uart0_ready_b = TRUE;
        }
        else
        {
            ESP_LOGW(LOG_TAG, "UART0 RX driver install failed.");
        }
    }

    BaseType_t task_ok = xTaskCreate(
        &task_serial_cmd,
        "serial_cmd",
        SERIAL_CMD_TASK_STACK_BYTES,
        NULL,
        SERIAL_CMD_TASK_PRIO,
        &serial_task_s
    );
    configASSERT(task_ok == pdPASS);

    serial_initialized_b = TRUE;
    ESP_LOGI(
        LOG_TAG,
        "WebSerial framing active (usb_jtag=%d, uart0=%d).",
        (int)usb_jtag_ready_b,
        (int)uart0_ready_b
    );
    return STATUS_OK;
}
