/*==============================================================================
 *==============================================================================
 * NAME:
 *      ambient.c
 *
 * PURPOSE:
 *      Ambient light photoresistor driver on GPIO5 (ADC2_CH0 via JP1 2-3).
 *
 * DEPENDENCIES:
 *      ambient.h
 *
 *==============================================================================
 * (C) Andrew Bright 2026, github.com/e5h
 *==============================================================================
 *=============================================================================*/

/*=============================================================================*/
/*][ Include Files ][==========================================================*/
/*=============================================================================*/

#include "ambient.h"
#include "esp_adc/adc_oneshot.h"

/*=============================================================================*/
/*][ LOCAL : Constants and Types ][============================================*/
/*=============================================================================*/

#define LOG_TAG                     "ambient"

#define AMBIENT_SAMPLE_BURST        (9)
#define AMBIENT_MIN_VALID_SAMPLES   (3)
#define AMBIENT_ADC_MAX_RAW         (4095)

/* Schematic divider: +3V3 -> R13 (CdS photoresistor) -> GPIO5 -> R14 (10 kR) -> GND.
 * Dark room (high R13) pulls GPIO5 near GND; bright daylight (low R13) pulls near +3V3. */
#define AMBIENT_RAW_DARK_FLOOR      (220u)
#define AMBIENT_RAW_BRIGHT_CEIL     (3300u)
#define AMBIENT_HYSTERESIS_PCT      (2u)

/*=============================================================================*/
/*][ LOCAL : Variables ][======================================================*/
/*=============================================================================*/

static adc_oneshot_unit_handle_t adc2_handle_s          = NULL;
static BOOL                      ambient_initialized_b  = FALSE;
static BOOL                      ema_initialized_b      = FALSE;
static UINT32                    ema_raw_q8_u32         = 0u;
static UINT8                     stable_pct_u8          = AMBIENT_MAX_BRIGHTNESS_PCT;

/*=============================================================================*/
/*][ LOCAL : Function Definitions ][===========================================*/
/*=============================================================================*/

static UINT8 map_raw_to_brightness_pct(UINT16 raw_u16)
{
    if (raw_u16 <= AMBIENT_RAW_DARK_FLOOR)
    {
        return AMBIENT_MIN_BRIGHTNESS_PCT;
    }
    if (raw_u16 >= AMBIENT_RAW_BRIGHT_CEIL)
    {
        return AMBIENT_MAX_BRIGHTNESS_PCT;
    }

    UINT32 span_raw_u32 = AMBIENT_RAW_BRIGHT_CEIL - AMBIENT_RAW_DARK_FLOOR;
    UINT32 span_pct_u32 = AMBIENT_MAX_BRIGHTNESS_PCT - AMBIENT_MIN_BRIGHTNESS_PCT;
    UINT32 offset_u32   = (UINT32)(raw_u16 - AMBIENT_RAW_DARK_FLOOR);

    return (UINT8)(AMBIENT_MIN_BRIGHTNESS_PCT + ((offset_u32 * span_pct_u32 + (span_raw_u32 / 2u)) / span_raw_u32));
}

static void sort_u16_samples(UINT16* p_samples_u16, INT32 count_i32)
{
    for (INT32 i_i32 = 1; i_i32 < count_i32; i_i32++)
    {
        UINT16 key_u16 = p_samples_u16[i_i32];
        INT32 j_i32 = i_i32 - 1;
        while (j_i32 >= 0 && p_samples_u16[j_i32] > key_u16)
        {
            p_samples_u16[j_i32 + 1] = p_samples_u16[j_i32];
            j_i32--;
        }
        p_samples_u16[j_i32 + 1] = key_u16;
    }
}

/*=============================================================================*/
/*][ GLOBAL : Function Definitions ][==========================================*/
/*=============================================================================*/

STATUS_E AMBIENT_init(void)
{
    if (ambient_initialized_b == TRUE)
    {
        return STATUS_OK;
    }

    /* ESP32-C3 ADC2 shares SAR hardware with Wi-Fi RF calibration/TX (errata:
     * CONFIG_ADC_ONESHOT_FORCE_USE_ADC2_ON_C3=y enables oneshot reads that return
     * ESP_ERR_TIMEOUT while Wi-Fi holds the arbiter lock). */
    adc_oneshot_unit_init_cfg_t unit_cfg_s = {0};
    unit_cfg_s.unit_id  = ADC_UNIT_2;
    unit_cfg_s.ulp_mode = ADC_ULP_MODE_DISABLE;

    if (adc_oneshot_new_unit(&unit_cfg_s, &adc2_handle_s) != ESP_OK)
    {
        ESP_LOGE(LOG_TAG, "Failed to claim ADC2 unit for GPIO5.");
        adc2_handle_s = NULL;
        return STATUS_ERR;
    }

    adc_oneshot_chan_cfg_t chan_cfg_s = {0};
    chan_cfg_s.atten    = ADC_ATTEN_DB_12;
    chan_cfg_s.bitwidth = ADC_BITWIDTH_DEFAULT;

    if (adc_oneshot_config_channel(adc2_handle_s, ADC_CHANNEL_0, &chan_cfg_s) != ESP_OK)
    {
        ESP_LOGE(LOG_TAG, "Failed to configure ADC2_CH0 (GPIO5).");
        (void)adc_oneshot_del_unit(adc2_handle_s);
        adc2_handle_s = NULL;
        return STATUS_ERR;
    }

    ema_initialized_b     = FALSE;
    ema_raw_q8_u32        = 0u;
    stable_pct_u8         = AMBIENT_MAX_BRIGHTNESS_PCT;
    ambient_initialized_b = TRUE;

    ESP_LOGI(LOG_TAG, "Initialized ambient light sensor on GPIO5 (ADC2_CH0).");
    return STATUS_OK;
}

STATUS_E AMBIENT_deinit(void)
{
    if (ambient_initialized_b != TRUE)
    {
        return STATUS_OK;
    }

    if (adc2_handle_s != NULL)
    {
        (void)adc_oneshot_del_unit(adc2_handle_s);
        adc2_handle_s = NULL;
    }

    ambient_initialized_b = FALSE;
    ema_initialized_b     = FALSE;
    return STATUS_OK;
}

BOOL AMBIENT_is_initialized(void)
{
    return ambient_initialized_b;
}

STATUS_E AMBIENT_sample_brightness_pct(UINT8* p_pct_u8, UINT16* p_raw_u16)
{
    if (p_pct_u8 == NULL)
    {
        return STATUS_NULL_PTR;
    }

    if (ambient_initialized_b != TRUE || adc2_handle_s == NULL)
    {
        return STATUS_ERR;
    }

    UINT16 samples_u16[AMBIENT_SAMPLE_BURST] = {0};
    INT32 valid_count_i32 = 0;

    for (INT32 i_i32 = 0; i_i32 < AMBIENT_SAMPLE_BURST; i_i32++)
    {
        int raw_i32 = 0;
        if (adc_oneshot_read(adc2_handle_s, ADC_CHANNEL_0, &raw_i32) == ESP_OK)
        {
            if (raw_i32 >= 0 && raw_i32 <= AMBIENT_ADC_MAX_RAW)
            {
                samples_u16[valid_count_i32++] = (UINT16)raw_i32;
            }
        }
    }

    if (valid_count_i32 < AMBIENT_MIN_VALID_SAMPLES)
    {
        *p_pct_u8 = stable_pct_u8;
        if (p_raw_u16 != NULL)
        {
            *p_raw_u16 = (UINT16)(ema_raw_q8_u32 >> 8);
        }
        return STATUS_NO_CHANGE;
    }

    sort_u16_samples(samples_u16, valid_count_i32);
    UINT16 median_u16 = samples_u16[valid_count_i32 / 2];

    if (ema_initialized_b == FALSE)
    {
        ema_raw_q8_u32    = ((UINT32)median_u16) << 8;
        stable_pct_u8     = map_raw_to_brightness_pct(median_u16);
        ema_initialized_b = TRUE;
        *p_pct_u8         = stable_pct_u8;
        if (p_raw_u16 != NULL)
        {
            *p_raw_u16 = median_u16;
        }
        return STATUS_NEW_EVENT;
    }

    /* Fixed-point EMA with alpha = 1/4: ema = 3/4 * ema + 1/4 * median. */
    ema_raw_q8_u32 = ema_raw_q8_u32 - (ema_raw_q8_u32 >> 2) + (((UINT32)median_u16) << 6);
    UINT16 filtered_raw_u16 = (UINT16)(ema_raw_q8_u32 >> 8);
    UINT8 candidate_pct_u8  = map_raw_to_brightness_pct(filtered_raw_u16);

    if (p_raw_u16 != NULL)
    {
        *p_raw_u16 = filtered_raw_u16;
    }

    INT32 diff_i32 = (INT32)candidate_pct_u8 - (INT32)stable_pct_u8;
    if (diff_i32 < 0)
    {
        diff_i32 = -diff_i32;
    }

    if (diff_i32 >= (INT32)AMBIENT_HYSTERESIS_PCT ||
        (candidate_pct_u8 == AMBIENT_MIN_BRIGHTNESS_PCT && stable_pct_u8 != AMBIENT_MIN_BRIGHTNESS_PCT && diff_i32 >= 1) ||
        (candidate_pct_u8 == AMBIENT_MAX_BRIGHTNESS_PCT && stable_pct_u8 != AMBIENT_MAX_BRIGHTNESS_PCT && diff_i32 >= 1))
    {
        stable_pct_u8 = candidate_pct_u8;
        *p_pct_u8 = stable_pct_u8;
        return STATUS_NEW_EVENT;
    }

    *p_pct_u8 = stable_pct_u8;
    return STATUS_OK;
}
