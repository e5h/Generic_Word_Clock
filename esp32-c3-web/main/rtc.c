/*==============================================================================
 *==============================================================================
 * NAME:
 *      rtc.c
 *
 * PURPOSE:
 *      This module encapsulates the PCF85263A real time clock (storing UTC
 *      calendar fields with arithmetic date validation and zero TZ coupling).
 *
 * DEPENDENCIES:
 *      rtc.h
 *
 *==============================================================================
 * (C) Andrew Bright 2024-2026, github.com/e5h
 *==============================================================================
 *=============================================================================*/

/*=============================================================================*/
/*][ Include Files ][==========================================================*/
/*=============================================================================*/

#include "rtc.h"
#include "driver/i2c_master.h"

/*=============================================================================*/
/*][ LOCAL : Constants and Types ][============================================*/
/*=============================================================================*/

#define LOG_TAG                 "rtc.c"
#define RTC_I2C_TIMEOUT_MS      (100)

typedef struct {
    INT32 i2c_port_e;
    UINT8 address_u8;
} RTC_T;

/*=============================================================================*/
/*][ LOCAL : Variables ][======================================================*/
/*=============================================================================*/

static volatile BOOL rtc_initialized_b = FALSE;
static volatile BOOL rtc_battery_low_b = FALSE;
static RTC_T rtc_s = {0};

static i2c_master_bus_handle_t i2c_bus_handle_s = NULL;
static i2c_master_dev_handle_t i2c_rtc_handle_s = NULL;

/*=============================================================================*/
/*][ LOCAL : Function Definitions ][===========================================*/
/*=============================================================================*/

static void cleanup_i2c_handles(void)
{
    if (i2c_rtc_handle_s != NULL && i2c_bus_handle_s != NULL)
    {
        (void)i2c_master_bus_rm_device(i2c_rtc_handle_s);
    }
    i2c_rtc_handle_s = NULL;

    if (i2c_bus_handle_s != NULL)
    {
        (void)i2c_del_master_bus(i2c_bus_handle_s);
    }
    i2c_bus_handle_s = NULL;
}

static BOOL is_leap_year(INT32 full_year_i32)
{
    return (((full_year_i32 % 4) == 0 && (full_year_i32 % 100) != 0) || ((full_year_i32 % 400) == 0))
        ? TRUE
        : FALSE;
}

static INT32 days_in_month(INT32 full_year_i32, INT32 month_1_12_i32)
{
    static const INT32 k_month_days_i32[12] = { 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31 };

    if (month_1_12_i32 < 1 || month_1_12_i32 > 12)
    {
        return 0;
    }
    if (month_1_12_i32 == 2 && is_leap_year(full_year_i32) == TRUE)
    {
        return 29;
    }
    return k_month_days_i32[month_1_12_i32 - 1];
}

static INT32 compute_weekday_sun0(INT32 full_year_i32, INT32 month_1_12_i32, INT32 day_1_31_i32)
{
    static const INT32 k_offsets_i32[12] = { 0, 3, 2, 5, 0, 3, 5, 1, 4, 6, 2, 4 };
    INT32 y_i32 = full_year_i32 - ((month_1_12_i32 < 3) ? 1 : 0);
    return (y_i32 + (y_i32 / 4) - (y_i32 / 100) + (y_i32 / 400) + k_offsets_i32[month_1_12_i32 - 1] + day_1_31_i32) % 7;
}

static STATUS_E i2c_write(const UINT8* buf_u8, size_t len)
{
    if (buf_u8 == NULL || i2c_rtc_handle_s == NULL)
    {
        return STATUS_ERR;
    }

    if (ESP_OK != i2c_master_transmit(i2c_rtc_handle_s, buf_u8, len, RTC_I2C_TIMEOUT_MS))
    {
        return STATUS_ERR;
    }

    return STATUS_OK;
}

static STATUS_E i2c_read(UINT8 reg_addr_u8, UINT8* buf_u8, size_t len)
{
    if (buf_u8 == NULL || i2c_rtc_handle_s == NULL)
    {
        return STATUS_ERR;
    }

    UINT8 write_buf_u8[1] = {reg_addr_u8};

    if (ESP_OK != i2c_master_transmit_receive(i2c_rtc_handle_s, write_buf_u8, 1, buf_u8, len, RTC_I2C_TIMEOUT_MS))
    {
        return STATUS_ERR;
    }

    return STATUS_OK;
}

static STATUS_E bcd_to_dec(UINT8 bcd_u8, UINT8* p_dec_u8)
{
    if (p_dec_u8 == NULL)
    {
        return STATUS_NULL_PTR;
    }

    if ((bcd_u8 & 0x0Fu) > 0x09u || (bcd_u8 & 0xF0u) > 0x90u)
    {
        return STATUS_ERR;
    }

    *p_dec_u8 = (UINT8)((bcd_u8 & 0x0Fu) + (((bcd_u8 & 0xF0u) >> 4) * 10u));
    return STATUS_OK;
}

static STATUS_E dec_to_bcd(UINT8 dec_u8, UINT8* p_bcd_u8)
{
    if (p_bcd_u8 == NULL)
    {
        return STATUS_NULL_PTR;
    }

    if (dec_u8 > 99u)
    {
        return STATUS_ERR;
    }

    *p_bcd_u8 = (UINT8)((dec_u8 % 10u) | ((UINT8)(dec_u8 / 10u) << 4));
    return STATUS_OK;
}

static STATUS_E reg_set(UINT8 reg_addr_u8, UINT8 mask_u8, UINT8 bits_u8)
{
    UINT8 reg_read_value_u8[1] = {0};
    UINT8 reg_write_command_u8[2] = {reg_addr_u8, 0};

    if (i2c_read(reg_addr_u8, reg_read_value_u8, 1) < STATUS_OK)
    {
        return STATUS_ERR;
    }

    reg_write_command_u8[1] = (UINT8)((reg_read_value_u8[0] & (UINT8)(~mask_u8)) | (bits_u8 & mask_u8));

    return i2c_write(reg_write_command_u8, sizeof(reg_write_command_u8));
}

/*=============================================================================*/
/*][ GLOBAL : Function Definitions ][==========================================*/
/*=============================================================================*/

STATUS_E RTC_init(UINT8 rtc_addr_u8)
{
    if (rtc_initialized_b == TRUE)
    {
        return STATUS_OK;
    }

    cleanup_i2c_handles();

    i2c_master_bus_config_t i2c_bus_config_s = {0};
    i2c_bus_config_s.clk_source = I2C_CLK_SRC_DEFAULT;
    i2c_bus_config_s.i2c_port = I2C_NUM_0;
    i2c_bus_config_s.scl_io_num = GPIO_NUM_1;
    i2c_bus_config_s.sda_io_num = GPIO_NUM_0;
    i2c_bus_config_s.glitch_ignore_cnt = 7;
    i2c_bus_config_s.flags.enable_internal_pullup = FALSE;

    if (i2c_new_master_bus(&i2c_bus_config_s, &i2c_bus_handle_s) != ESP_OK)
    {
        i2c_bus_handle_s = NULL;
        ESP_LOGE(LOG_TAG, "Failed to initialize I2C master bus.");
        return STATUS_ERR;
    }

    i2c_device_config_t i2c_rtc_config_s = {0};
    i2c_rtc_config_s.dev_addr_length = I2C_ADDR_BIT_LEN_7;
    i2c_rtc_config_s.device_address = rtc_addr_u8;
    i2c_rtc_config_s.scl_speed_hz = 400000;

    if (i2c_master_bus_add_device(i2c_bus_handle_s, &i2c_rtc_config_s, &i2c_rtc_handle_s) != ESP_OK)
    {
        i2c_rtc_handle_s = NULL;
        cleanup_i2c_handles();
        ESP_LOGE(LOG_TAG, "Failed to add PCF85263A device to I2C bus.");
        return STATUS_ERR;
    }

    rtc_s.address_u8 = rtc_addr_u8;
    rtc_s.i2c_port_e = I2C_NUM_0;

    /* Select 12.5 pF crystal load capacitance (Y1 = CM315D32768HZFT) and 24-hour mode. */
    if (reg_set(CTRL_REG_ADDR_OSCILLATOR, (UINT8)(CTRL_REG_OSC_M_CL | CTRL_REG_OSC_M_12_24), OSC_CL_12_5_PF) < STATUS_OK)
    {
        cleanup_i2c_handles();
        ESP_LOGE(LOG_TAG, "PCF85263A did not respond on I2C (addr 0x%02x).", (unsigned)rtc_addr_u8);
        return STATUS_ERR;
    }

    /* Ensure CR1632 battery switchover is enabled. */
    if (reg_set(CTRL_REG_ADDR_BATTERY_SWITCH, CTRL_REG_BATT_H_BSOFF, 0u) < STATUS_OK)
    {
        ESP_LOGW(LOG_TAG, "Failed to verify PCF85263A battery switch config.");
    }

    rtc_initialized_b = TRUE;
    return STATUS_OK;
}

BOOL RTC_is_battery_low(void)
{
    return rtc_battery_low_b;
}

STATUS_E RTC_get_time(struct tm* p_timestamp_s)
{
    if (p_timestamp_s == NULL)
    {
        return STATUS_NULL_PTR;
    }

    if (rtc_initialized_b != TRUE)
    {
        return STATUS_ERR;
    }

    UINT8 buffer_u8[7] = {0};
    UINT8 time_values_u8[7] = {0};

    if (i2c_read(RTC_REG_ADDR_SECONDS, buffer_u8, sizeof(buffer_u8)) < STATUS_OK)
    {
        return STATUS_ERR;
    }

    rtc_battery_low_b = ((buffer_u8[0] & RTC_REG_SECONDS_M_OS) != 0u) ? TRUE : FALSE;

    static const UINT8 k_reg_masks_u8[7] = {
        RTC_REG_SECONDS_M_SEC,
        RTC_REG_MINUTES_M_MIN,
        RTC_REG_HOURS_M_HRS24,
        RTC_REG_DAYS_M,
        RTC_REG_WEEKDAYS_M,
        RTC_REG_MONTHS_M,
        RTC_REG_YEARS_M,
    };

    for (size_t idx = 0; idx < 7u; idx++)
    {
        if (bcd_to_dec((UINT8)(buffer_u8[idx] & k_reg_masks_u8[idx]), &time_values_u8[idx]) < STATUS_OK)
        {
            return STATUS_ERR;
        }
    }

    INT32 full_year_i32  = 2000 + (INT32)time_values_u8[6];
    INT32 month_1_12_i32 = (INT32)time_values_u8[5];
    INT32 mday_i32       = (INT32)time_values_u8[3];
    INT32 max_mday_i32   = days_in_month(full_year_i32, month_1_12_i32);

    if (time_values_u8[0] > 59u ||
        time_values_u8[1] > 59u ||
        time_values_u8[2] > 23u ||
        max_mday_i32 <= 0 ||
        mday_i32 < 1 || mday_i32 > max_mday_i32)
    {
        return STATUS_ERR;
    }

    memset(p_timestamp_s, 0, sizeof(*p_timestamp_s));
    p_timestamp_s->tm_sec   = (INT32)time_values_u8[0];
    p_timestamp_s->tm_min   = (INT32)time_values_u8[1];
    p_timestamp_s->tm_hour  = (INT32)time_values_u8[2];
    p_timestamp_s->tm_mday  = mday_i32;
    p_timestamp_s->tm_mon   = month_1_12_i32 - 1;
    p_timestamp_s->tm_year  = full_year_i32 - 1900;
    p_timestamp_s->tm_wday  = compute_weekday_sun0(full_year_i32, month_1_12_i32, mday_i32);
    p_timestamp_s->tm_isdst = 0;

    ESP_LOGD(
        LOG_TAG,
        "RTC UTC read: %04d-%02d-%02d %02d:%02d:%02dZ (wday=%d, os=%d)",
        (int)full_year_i32,
        (int)month_1_12_i32,
        (int)mday_i32,
        p_timestamp_s->tm_hour,
        p_timestamp_s->tm_min,
        p_timestamp_s->tm_sec,
        p_timestamp_s->tm_wday,
        (int)rtc_battery_low_b
    );

    return STATUS_OK;
}

STATUS_E RTC_set_time(const struct tm* p_timestamp_s)
{
    if (p_timestamp_s == NULL)
    {
        return STATUS_NULL_PTR;
    }

    if (rtc_initialized_b != TRUE)
    {
        return STATUS_ERR;
    }

    if (p_timestamp_s->tm_year < 100 || p_timestamp_s->tm_year > 199 ||
        p_timestamp_s->tm_mon < 0 || p_timestamp_s->tm_mon > 11 ||
        p_timestamp_s->tm_hour < 0 || p_timestamp_s->tm_hour > 23 ||
        p_timestamp_s->tm_min < 0 || p_timestamp_s->tm_min > 59 ||
        p_timestamp_s->tm_sec < 0 || p_timestamp_s->tm_sec > 59)
    {
        return STATUS_ERR_PARAM;
    }

    INT32 full_year_i32  = p_timestamp_s->tm_year + 1900;
    INT32 month_1_12_i32 = p_timestamp_s->tm_mon + 1;
    INT32 max_mday_i32   = days_in_month(full_year_i32, month_1_12_i32);
    if (p_timestamp_s->tm_mday < 1 || p_timestamp_s->tm_mday > max_mday_i32)
    {
        return STATUS_ERR_PARAM;
    }

    INT32 wday_i32 = compute_weekday_sun0(full_year_i32, month_1_12_i32, p_timestamp_s->tm_mday);

    UINT8 time_values_u8[7] = {
        (UINT8)p_timestamp_s->tm_sec,
        (UINT8)p_timestamp_s->tm_min,
        (UINT8)p_timestamp_s->tm_hour,
        (UINT8)p_timestamp_s->tm_mday,
        (UINT8)wday_i32,
        (UINT8)month_1_12_i32,
        (UINT8)(p_timestamp_s->tm_year - 100),
    };

    UINT8 buffer_u8[8] = {0};
    buffer_u8[0] = RTC_REG_ADDR_SECONDS;

    for (size_t idx = 0; idx < 7u; idx++)
    {
        if (dec_to_bcd(time_values_u8[idx], &buffer_u8[idx + 1u]) < STATUS_OK)
        {
            return STATUS_ERR;
        }
    }

    /* Bit 7 (RTC_REG_SECONDS_M_OS) of buffer_u8[1] is 0, clearing oscillator-stop flag. */
    buffer_u8[1] &= (UINT8)(~RTC_REG_SECONDS_M_OS);

    STATUS_E status_e = i2c_write(buffer_u8, sizeof(buffer_u8));
    if (status_e >= STATUS_OK)
    {
        rtc_battery_low_b = FALSE;
        ESP_LOGI(
            LOG_TAG,
            "RTC UTC updated: %04d-%02d-%02d %02d:%02d:%02dZ (wday=%d)",
            (int)full_year_i32,
            (int)month_1_12_i32,
            p_timestamp_s->tm_mday,
            p_timestamp_s->tm_hour,
            p_timestamp_s->tm_min,
            p_timestamp_s->tm_sec,
            (int)wday_i32
        );
    }

    return status_e;
}

/* end */
