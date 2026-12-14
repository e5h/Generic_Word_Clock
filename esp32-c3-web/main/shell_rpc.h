/*==============================================================================
 *==============================================================================
 * NAME:
 *      shell_rpc.h
 *
 * PURPOSE:
 *      Transport-neutral JSON validator, command dispatcher, and response DTO
 *      builder shared between WebSerial (@WC_REQ) and Portal HTTP (/api/system).
 *
 * DEPENDENCIES:
 *      lib_includes.h
 *      cJSON.h
 *      clock_events.h
 *      shell_config.h
 *
 *==============================================================================
 * (C) Andrew Bright 2026, github.com/e5h
 *==============================================================================
 *=============================================================================*/

#ifndef WC_SHELL_RPC_H
#define WC_SHELL_RPC_H

/*=============================================================================*/
/*][ Include Files ][==========================================================*/
/*=============================================================================*/

#include "lib_includes.h"
#include "cJSON.h"
#include "clock_events.h"
#include "shell_config.h"

#ifdef __cplusplus
extern "C" {
#endif

/*=============================================================================*/
/*][ GLOBAL : Constants and Types ][===========================================*/
/*=============================================================================*/

typedef struct {
    BOOL        ok_b;
    UINT16      http_status_u16;
    const CHAR* p_http_status_str_c;
    const CHAR* p_err_code_c;
    cJSON*      p_resp_json;
} SHELL_RPC_RESULT_T;

/*=============================================================================*/
/*][ GLOBAL : Exportable Function Prototypes ][================================*/
/*=============================================================================*/

extern const CHAR* SHELL_RPC_http_status_to_str(UINT16 status_u16);

extern void     SHELL_RPC_result_cleanup(SHELL_RPC_RESULT_T* p_res_s);

extern BOOL     SHELL_RPC_populate_time_json(
    cJSON* p_time_obj,
    INT64 epoch_i64,
    const CLOCK_DATETIME_T* p_dt_s
);

extern BOOL     SHELL_RPC_populate_wifi_base_json(
    cJSON* p_wifi_obj,
    const CLOCK_NET_STATE_T* p_net_s
);

extern BOOL     SHELL_RPC_populate_config_json(
    cJSON* p_cfg_obj,
    const SHELL_CONFIG_T* p_cfg_s,
    BOOL has_password_b,
    BOOL include_wifi_creds_b
);

extern cJSON*   SHELL_RPC_create_console_entry_json(
    const CLOCK_CONSOLE_ENTRY_T* p_ent_s,
    const CHAR* p_type_c
);

extern void     SHELL_RPC_normalize_app_path(
    const CHAR* p_raw_path_c,
    CHAR* p_out_c,
    size_t out_cap
);

extern STATUS_E SHELL_RPC_exec_set_time(
    const cJSON* p_req_json,
    BOOL allow_sync_ntp_b,
    SHELL_RPC_RESULT_T* p_out_res_s
);

extern STATUS_E SHELL_RPC_exec_set_config(
    const cJSON* p_req_json,
    BOOL allow_wifi_creds_b,
    SHELL_RPC_RESULT_T* p_out_res_s
);

extern STATUS_E SHELL_RPC_exec_bundle_begin(
    const cJSON* p_req_json,
    SHELL_RPC_RESULT_T* p_out_res_s
);

extern STATUS_E SHELL_RPC_exec_bundle_chunk(
    const cJSON* p_req_json,
    SHELL_RPC_RESULT_T* p_out_res_s
);

extern STATUS_E SHELL_RPC_exec_bundle_commit(SHELL_RPC_RESULT_T* p_out_res_s);
extern STATUS_E SHELL_RPC_exec_bundle_rollback(SHELL_RPC_RESULT_T* p_out_res_s);

#ifdef __cplusplus
}
#endif

#endif
