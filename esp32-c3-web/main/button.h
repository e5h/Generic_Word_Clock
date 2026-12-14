/*==============================================================================
 *==============================================================================
 * NAME:
 *      button.h
 *
 * PURPOSE:
 *      This module encapsulates the buttons.
 *
 * DEPENDENCIES:
 *      lib_includes.h
 *
 *==============================================================================
 * (C) Andrew Bright 2024, github.com/e5h
 *==============================================================================
 *=============================================================================*/

#ifndef WC_BUTTON_H
#define WC_BUTTON_H

/*=============================================================================*/
/*][ Include Files ][==========================================================*/
/*=============================================================================*/

#include "lib_includes.h"

/*=============================================================================*/
/*][ GLOBAL : Constants and Types ][===========================================*/
/*=============================================================================*/

enum { BTN_DEBOUNCE_MS  = 0 };
enum { BTN_HOLD_MS      = 500 };
enum { BTN_REPEAT_MS    = 100 };

typedef enum {
    BTN_WIFI                    = 0,
    BTN_COLOR                   = 1,
    BTN_LIGHT                   = 2,

    NUM_BUTTONS,
} BUTTON_E;

typedef enum {
    BTN_STATE_IDLE              = 0,
    BTN_STATE_PRESS_DEBOUNCING  = 1,
    BTN_STATE_PRESS_HOLDING     = 2,
    BTN_STATE_BEING_HELD        = 3,
    BTN_STATE_REPEATING         = 4,

    NUM_BUTTON_STATES,
} BUTTON_STATE_E;

typedef enum {
    BTN_EDGE_NONE               = 0,
    BTN_EDGE_RISING             = 1,
    BTN_EDGE_FALLING            = 2,

    NUM_BUTTON_EDGES,
} BUTTON_EDGE_E;

typedef enum {
    BTN_NO_EVENT                = 0x00,
    BTN_PRESSED                 = 0x01,
    BTN_PRESS_RELEASED          = 0x02,
    BTN_HELD                    = 0x04,
    BTN_HOLD_RELEASED           = 0x08,
    BTN_REPEAT                  = 0x10,

    NUM_BUTTON_EVENTS,
} BUTTON_EVENT_E;

typedef struct {
    UINT64              state_timer_u64;
    BOOL                prev_active_b;
    BUTTON_EDGE_E       edge_e;
    BUTTON_STATE_E      last_state_e;
    BUTTON_STATE_E      state_e;
} BUTTON_STATE_INFO_T;

typedef struct {
    BUTTON_E            button_e;
    BUTTON_EVENT_E      event_e;
} BUTTON_EVENT_T;

typedef struct {
    BUTTON_STATE_INFO_T state_info_s;
    BUTTON_EVENT_T      event_s;
} BUTTON_STATUS_T;

/*=============================================================================*/
/*][ GLOBAL : Exportable Function Prototypes ][================================*/
/*=============================================================================*/

#ifdef __cplusplus
extern "C" {
#endif

extern STATUS_E BUTTON_init(void);
extern void     BUTTON_set_light_pin_enabled(BOOL enabled_b);
extern BOOL     BUTTON_is_light_pin_enabled(void);

extern STATUS_E BUTTON_poll(void);
extern STATUS_E BUTTON_update_state_machine(void);
extern BOOL     BUTTON_pop_event(BUTTON_EVENT_T* p_event_s);

extern BOOL     BUTTON_check_event(
    const BUTTON_EVENT_T* p_button_event_s,
    BUTTON_E button_to_check_e,
    BUTTON_EVENT_E events_to_check_e
);
extern INT32    BUTTON_event_to_string(
    const BUTTON_EVENT_T* p_button_event_s,
    CHAR* p_string_c,
    INT32 len_i32
);

#ifdef __cplusplus
}
#endif

#endif
