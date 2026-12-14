/*==============================================================================
 *==============================================================================
 * NAME:
 *      ambient.h
 *
 * PURPOSE:
 *      Ambient light photoresistor driver on GPIO5 (ADC2_CH0 via JP1 2-3)
 *      with Wi-Fi-tolerant median-of-9 + EMA filtering and hysteresis.
 *
 * DEPENDENCIES:
 *      lib_includes.h
 *
 *==============================================================================
 * (C) Andrew Bright 2026, github.com/e5h
 *==============================================================================
 *=============================================================================*/

#ifndef WC_AMBIENT_H
#define WC_AMBIENT_H

/*=============================================================================*/
/*][ Include Files ][==========================================================*/
/*=============================================================================*/

#include "lib_includes.h"

/*=============================================================================*/
/*][ GLOBAL : Constants and Types ][===========================================*/
/*=============================================================================*/

#define AMBIENT_MIN_BRIGHTNESS_PCT  (10u)
#define AMBIENT_MAX_BRIGHTNESS_PCT  (100u)

/*=============================================================================*/
/*][ GLOBAL : Exportable Function Prototypes ][================================*/
/*=============================================================================*/

#ifdef __cplusplus
extern "C" {
#endif

extern STATUS_E AMBIENT_init(void);
extern STATUS_E AMBIENT_deinit(void);
extern BOOL     AMBIENT_is_initialized(void);
extern STATUS_E AMBIENT_sample_brightness_pct(UINT8* p_pct_u8, UINT16* p_raw_u16);

#ifdef __cplusplus
}
#endif

#endif
