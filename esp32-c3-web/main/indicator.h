/*==============================================================================
 *==============================================================================
 * NAME:
 *      indicator.h
 *
 * PURPOSE:
 *      Hardware LEDC PWM driver for discrete INTERNET (GPIO8) and STATUS
 *      (GPIO10) indicator LEDs.
 *
 * DEPENDENCIES:
 *      lib_includes.h
 *
 *==============================================================================
 * (C) Andrew Bright 2026, github.com/e5h
 *==============================================================================
 *=============================================================================*/

#ifndef WC_INDICATOR_H
#define WC_INDICATOR_H

/*=============================================================================*/
/*][ Include Files ][==========================================================*/
/*=============================================================================*/

#include "lib_includes.h"

/*=============================================================================*/
/*][ GLOBAL : Constants and Types ][===========================================*/
/*=============================================================================*/

typedef enum {
    INDICATOR_INTERNET  = 0,    /* D1 on GPIO8  */
    INDICATOR_STATUS    = 1,    /* D2 on GPIO10 */

    NUM_INDICATORS,
} INDICATOR_ID_E;

typedef enum {
    INDICATOR_MODE_OFF          = 0,
    INDICATOR_MODE_ON           = 1,
    INDICATOR_MODE_BLINK_FAST   = 2,
    INDICATOR_MODE_BLINK_SLOW   = 3,
    INDICATOR_MODE_BREATHE      = 4,

    NUM_INDICATOR_MODES,
} INDICATOR_MODE_E;

/*=============================================================================*/
/*][ GLOBAL : Exportable Function Prototypes ][================================*/
/*=============================================================================*/

#ifdef __cplusplus
extern "C" {
#endif

extern STATUS_E         INDICATOR_init(void);
extern STATUS_E         INDICATOR_set_mode(INDICATOR_ID_E id_e, INDICATOR_MODE_E mode_e);
extern INDICATOR_MODE_E INDICATOR_get_mode(INDICATOR_ID_E id_e);
extern void             INDICATOR_tick_20ms(UINT64 now_ms_u64);

#ifdef __cplusplus
}
#endif

#endif
