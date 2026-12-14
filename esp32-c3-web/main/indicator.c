/*==============================================================================
 *==============================================================================
 * NAME:
 *      indicator.c
 *
 * PURPOSE:
 *      Hardware LEDC PWM driver for discrete INTERNET (GPIO8) and STATUS
 *      (GPIO10) indicator LEDs with phase-locked blink and gamma breathing.
 *
 * DEPENDENCIES:
 *      indicator.h
 *
 *==============================================================================
 * (C) Andrew Bright 2026, github.com/e5h
 *==============================================================================
 *=============================================================================*/

/*=============================================================================*/
/*][ Include Files ][==========================================================*/
/*=============================================================================*/

#include "indicator.h"
#include "driver/ledc.h"

/*=============================================================================*/
/*][ LOCAL : Constants and Types ][============================================*/
/*=============================================================================*/

#define LOG_TAG                     "indicator"

#define INDICATOR_PWM_MODE          (LEDC_LOW_SPEED_MODE)
#define INDICATOR_PWM_TIMER         (LEDC_TIMER_0)
#define INDICATOR_PWM_RES           (LEDC_TIMER_10_BIT)
#define INDICATOR_PWM_FREQ_HZ       (4000u)
#define INDICATOR_DUTY_MAX          (1023u)
#define INDICATOR_BREATHE_MIN_DUTY  (24u)

#define INDICATOR_FAST_PERIOD_MS    (240ULL)
#define INDICATOR_SLOW_PERIOD_MS    (1200ULL)
#define INDICATOR_BREATHE_PERIOD_MS (3000ULL)

/*=============================================================================*/
/*][ LOCAL : Variables ][======================================================*/
/*=============================================================================*/

static const int indicator_gpios_i32[NUM_INDICATORS] = {
    GPIO_NUM_8,     /* INDICATOR_INTERNET */
    GPIO_NUM_10,    /* INDICATOR_STATUS   */
};

static const ledc_channel_t indicator_channels_e[NUM_INDICATORS] = {
    LEDC_CHANNEL_0,
    LEDC_CHANNEL_1,
};

static volatile BOOL             indicator_initialized_b = FALSE;
static volatile INDICATOR_MODE_E indicator_modes_e[NUM_INDICATORS] = {
    INDICATOR_MODE_OFF,
    INDICATOR_MODE_OFF,
};
static UINT32 indicator_last_duty_u32[NUM_INDICATORS] = { 0xFFFFFFFFu, 0xFFFFFFFFu };

/*=============================================================================*/
/*][ LOCAL : Function Definitions ][===========================================*/
/*=============================================================================*/

static UINT32 compute_breathe_duty(UINT64 now_ms_u64)
{
    UINT32 half_period_u32 = (UINT32)(INDICATOR_BREATHE_PERIOD_MS / 2ULL);
    UINT32 phase_u32 = (UINT32)(now_ms_u64 % INDICATOR_BREATHE_PERIOD_MS);
    UINT32 triangle_u32 = (phase_u32 <= half_period_u32)
        ? phase_u32
        : (UINT32)(INDICATOR_BREATHE_PERIOD_MS - phase_u32);

    UINT32 span_u32 = INDICATOR_DUTY_MAX - INDICATOR_BREATHE_MIN_DUTY;
    UINT64 num_u64 = (UINT64)triangle_u32 * (UINT64)triangle_u32 * (UINT64)span_u32;
    UINT64 den_u64 = (UINT64)half_period_u32 * (UINT64)half_period_u32;

    return INDICATOR_BREATHE_MIN_DUTY + (UINT32)(num_u64 / den_u64);
}

static UINT32 compute_mode_duty(INDICATOR_MODE_E mode_e, UINT64 now_ms_u64)
{
    switch (mode_e)
    {
        case INDICATOR_MODE_OFF:
            return 0u;

        case INDICATOR_MODE_ON:
            return INDICATOR_DUTY_MAX;

        case INDICATOR_MODE_BLINK_FAST:
            return ((now_ms_u64 % INDICATOR_FAST_PERIOD_MS) < (INDICATOR_FAST_PERIOD_MS / 2ULL))
                ? INDICATOR_DUTY_MAX
                : 0u;

        case INDICATOR_MODE_BLINK_SLOW:
            /* Phase derived directly from monotonic uptime keeps both LEDs locked in phase. */
            return ((now_ms_u64 % INDICATOR_SLOW_PERIOD_MS) < (INDICATOR_SLOW_PERIOD_MS / 2ULL))
                ? INDICATOR_DUTY_MAX
                : 0u;

        case INDICATOR_MODE_BREATHE:
            return compute_breathe_duty(now_ms_u64);

        default:
            return 0u;
    }
}

/*=============================================================================*/
/*][ GLOBAL : Function Definitions ][==========================================*/
/*=============================================================================*/

STATUS_E INDICATOR_init(void)
{
    if (indicator_initialized_b == TRUE)
    {
        return STATUS_OK;
    }

    ledc_timer_config_t timer_cfg_s = {0};
    timer_cfg_s.speed_mode      = INDICATOR_PWM_MODE;
    timer_cfg_s.duty_resolution = INDICATOR_PWM_RES;
    timer_cfg_s.timer_num       = INDICATOR_PWM_TIMER;
    timer_cfg_s.freq_hz         = INDICATOR_PWM_FREQ_HZ;
    timer_cfg_s.clk_cfg         = LEDC_AUTO_CLK;

    if (ledc_timer_config(&timer_cfg_s) != ESP_OK)
    {
        ESP_LOGE(LOG_TAG, "Failed to configure LEDC timer.");
        return STATUS_ERR;
    }

    for (INT32 idx_i32 = 0; idx_i32 < NUM_INDICATORS; idx_i32++)
    {
        ledc_channel_config_t chan_cfg_s = {0};
        chan_cfg_s.gpio_num   = indicator_gpios_i32[idx_i32];
        chan_cfg_s.speed_mode = INDICATOR_PWM_MODE;
        chan_cfg_s.channel    = indicator_channels_e[idx_i32];
        chan_cfg_s.intr_type  = LEDC_INTR_DISABLE;
        chan_cfg_s.timer_sel  = INDICATOR_PWM_TIMER;
        chan_cfg_s.duty       = 0u;
        chan_cfg_s.hpoint     = 0;

        if (ledc_channel_config(&chan_cfg_s) != ESP_OK)
        {
            ESP_LOGE(LOG_TAG, "Failed to configure LEDC channel %d.", (int)idx_i32);
            return STATUS_ERR;
        }

        indicator_modes_e[idx_i32] = INDICATOR_MODE_OFF;
        indicator_last_duty_u32[idx_i32] = 0u;
    }

    indicator_initialized_b = TRUE;
    return STATUS_OK;
}

STATUS_E INDICATOR_set_mode(INDICATOR_ID_E id_e, INDICATOR_MODE_E mode_e)
{
    if (id_e < 0 || id_e >= NUM_INDICATORS || mode_e < 0 || mode_e >= NUM_INDICATOR_MODES)
    {
        return STATUS_ERR_PARAM;
    }

    indicator_modes_e[id_e] = mode_e;
    return STATUS_OK;
}

INDICATOR_MODE_E INDICATOR_get_mode(INDICATOR_ID_E id_e)
{
    if (id_e < 0 || id_e >= NUM_INDICATORS)
    {
        return INDICATOR_MODE_OFF;
    }

    return indicator_modes_e[id_e];
}

void INDICATOR_tick_20ms(UINT64 now_ms_u64)
{
    if (indicator_initialized_b != TRUE)
    {
        return;
    }

    for (INT32 idx_i32 = 0; idx_i32 < NUM_INDICATORS; idx_i32++)
    {
        UINT32 duty_u32 = compute_mode_duty(indicator_modes_e[idx_i32], now_ms_u64);
        if (duty_u32 != indicator_last_duty_u32[idx_i32])
        {
            (void)ledc_set_duty(INDICATOR_PWM_MODE, indicator_channels_e[idx_i32], duty_u32);
            (void)ledc_update_duty(INDICATOR_PWM_MODE, indicator_channels_e[idx_i32]);
            indicator_last_duty_u32[idx_i32] = duty_u32;
        }
    }
}
