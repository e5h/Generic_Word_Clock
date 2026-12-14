/*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~
 * NAME:
 *      rgb_rmt.h
 *
 * PURPOSE:
 *      This module is designed to provide simple functions to control RGB leds
 *      using the RMT peripheral of the ESP32.
 *
 * DEPENDENCIES:
 *      ESP32 GPIO
 *      ESP32 RMT
 *
 *~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*
 * (C) Andrew Bright 2023, github.com/e5h
 *~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/

#ifndef WC_RGB_RMT_H
#define WC_RGB_RMT_H

/*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/
/*][ Include Files ][*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/
/*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/

#include "lib_includes.h"

#include "driver/gpio.h"
#include "driver/rmt_encoder.h"
#include "driver/rmt_tx.h"

/*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/
/*][ GLOBAL : Constants and Types ][~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/
/*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/

#define RGB_LED_HZ              (10000000)  /* 10 MHz = 0.1 us ticks */
#define RGB_LED_MIN_COUNT       (1)
#define RGB_LED_DEFAULT_COUNT   (100)
#define RGB_LED_MAX_COUNT       (256)

#ifndef WC_RGB_LED_PIN
#define WC_RGB_LED_PIN          (GPIO_NUM_7)
#endif

#ifndef WC_RGB_LED_COUNT
#define WC_RGB_LED_COUNT        (RGB_LED_DEFAULT_COUNT)
#endif

typedef struct {
    double r;
    double g;
    double b;
} RGB_COLOR_PCT;

typedef enum {
    LED_WS2812_V1 = 0,
    LED_WS2812B_V1,
    LED_WS2812B_V2,
    LED_WS2812B_V3,
    LED_WS2813_V1,
    LED_WS2813_V2,
    LED_WS2813_V3,
    LED_SK6812_V1,
    LED_PI554FCH,
} RGB_LED_TYPE_E;

#ifndef WC_RGB_LED_TYPE
#define WC_RGB_LED_TYPE         (LED_WS2812B_V1)
#endif

typedef struct {
    INT32               pixel_sz_bytes;
    double              T0H;
    double              T1H;
    double              T0L;
    double              T1L;
    double              TRS;
} RGB_LED_TYPE_PARAMS;

typedef enum {
    COLOR_Red = 0,
    COLOR_Orange,
    COLOR_Yellow,
    COLOR_Lime,
    COLOR_Green,
    COLOR_Mint,
    COLOR_Cyan,
    COLOR_Azure,
    COLOR_Blue,
    COLOR_Purple,
    COLOR_Pink,
    COLOR_Rose,

    NUM_DEFAULT_COLORS,
} RGB_LED_DEFAULT_COLOR_E;

extern const RGB_COLOR_PCT RGB_LED_default_colors_S[];

/*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/
/*][ GLOBAL : Exportable Function Prototypes ][*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/
/*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/

#ifdef __cplusplus
extern "C" {
#endif

extern void     RGB_LED_pin_preinit_low(void);
extern STATUS_E RGB_LED_Init(void);

extern STATUS_E RGB_LED_set_count(INT32 count_i32);
extern INT32    RGB_LED_get_count(void);

extern STATUS_E RGB_LED_set_global_brightness(UINT8 brightness_pct_u8);
extern UINT8    RGB_LED_get_global_brightness(void);

extern STATUS_E RGB_LED_set_pixel_rgb8(
    INT32 index_i32,
    UINT8 r_u8,
    UINT8 g_u8,
    UINT8 b_u8,
    UINT8 pixel_brightness_pct_u8
);

extern STATUS_E RGB_LED_clear(void);
extern STATUS_E RGB_LED_SetPixelColor(INT32 index_i32, RGB_COLOR_PCT color_S, UINT8 brightness_u8);
extern STATUS_E RGB_LED_ModifyPixelBrightness(INT32 index_i32, UINT8 brightness_u8);
extern STATUS_E RGB_LED_TransmitColors(void);
extern STATUS_E RGB_LED_Wipe(void);

#ifdef __cplusplus
}
#endif

#endif
