/*==============================================================================
 *==============================================================================
 * NAME:
 *      luau_runtime.h
 *
 * PURPOSE:
 *      Public C/C++ boundary between task_clock_engine and the embedded Luau
 *      clock runtime.
 *
 * DEPENDENCIES:
 *      clock_events.h
 *
 *==============================================================================
 * (C) Andrew Bright 2026, github.com/e5h
 *==============================================================================
 *=============================================================================*/

#ifndef WC_LUAU_RUNTIME_H
#define WC_LUAU_RUNTIME_H

/*=============================================================================*/
/*][ Include Files ][==========================================================*/
/*=============================================================================*/

#include "clock_events.h"

#ifdef __cplusplus
extern "C" {
#endif

/*=============================================================================*/
/*][ GLOBAL : Constants and Types ][===========================================*/
/*=============================================================================*/

#define LUAU_HEAP_LIMIT_BYTES       (192u * 1024u)
#define LUAU_WATCHDOG_TIMEOUT_US    (50000LL)
#define LUAU_RECENT_LOG_LINES       (16u)
#define LUAU_RECENT_LOG_LINE_BYTES  (128u)

/*=============================================================================*/
/*][ GLOBAL : Exportable Function Prototypes ][================================*/
/*=============================================================================*/

extern STATUS_E     LUAU_RUNTIME_init(void);
extern STATUS_E     LUAU_RUNTIME_reload(BOOL rollback_first_b);

extern STATUS_E     LUAU_RUNTIME_on_tick(const CLOCK_DATETIME_T* p_now_s);
extern STATUS_E     LUAU_RUNTIME_on_render(FLOAT32 dt_sec_f32, BOOL* p_wants_frames_b);
extern STATUS_E     LUAU_RUNTIME_on_button(BUTTON_E button_e, BUTTON_EVENT_E action_e);
extern STATUS_E     LUAU_RUNTIME_on_ambient(UINT8 brightness_pct_u8);
extern STATUS_E     LUAU_RUNTIME_on_net_state(const CLOCK_NET_STATE_T* p_state_s);
extern STATUS_E     LUAU_RUNTIME_on_http(CLOCK_APP_HTTP_REQ_T* p_req_s);

extern const CHAR*  LUAU_RUNTIME_get_active_slot_name(void);
extern size_t       LUAU_RUNTIME_get_recent_logs(CHAR* p_out_buf_c, size_t out_cap);
extern void         LUAU_RUNTIME_get_heap_usage(
    size_t* p_live_bytes,
    size_t* p_peak_bytes,
    size_t* p_limit_bytes
);

#ifdef __cplusplus
}
#endif

#endif
