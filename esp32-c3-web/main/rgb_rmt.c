/*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~
 * NAME:
 *      rgb_rmt.c
 *
 * PURPOSE:
 *      This module is designed to provide simple functions to control RGB leds
 *      using the RMT peripheral of the ESP32.
 *
 * DEPENDENCIES:
 *      rgb_rmt.h
 *
 *~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*
 * (C) Andrew Bright 2023, github.com/e5h
 *~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/

/*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/
/*][ Include Files ][*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/
/*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/

#include "rgb_rmt.h"

#include "esp_attr.h"
#include "esp_heap_caps.h"
#include "soc/soc_caps.h"

/*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/
/*][ LOCAL : Constants and Types ][*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/
/*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/

#define RGB_LED_PIN                 WC_RGB_LED_PIN
#define RGB_LED_TYPE                WC_RGB_LED_TYPE
#define RGB_TX_WAIT_TIMEOUT_MS      (50)

typedef struct {
    rmt_encoder_t       base;
    rmt_encoder_t*      byte_encoder;
    rmt_encoder_t*      copy_encoder;
    rmt_symbol_word_t   reset_code;
    INT32               encoder_state;
} RGB_LED_ENCODER;

typedef struct __attribute__((packed)) {
    UINT8 red_U8;
    UINT8 green_U8;
    UINT8 blue_U8;
} RGB_COLOR_24BIT;

typedef struct {
    UINT8 r_u8;
    UINT8 g_u8;
    UINT8 b_u8;
    UINT8 brightness_pct_u8;
} RGB_RAW_PIXEL_T;

/*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/
/*][ LOCAL : Variables ][*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/
/*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/

static const RGB_LED_TYPE_PARAMS RGB_LED_all_params_S[] = {
    [LED_WS2812_V1]   = { .pixel_sz_bytes = 3, .T0H = 0.35, .T1H = 0.70, .T0L = 0.80, .T1L = 0.60, .TRS =  50.0},
    [LED_WS2812B_V1]  = { .pixel_sz_bytes = 3, .T0H = 0.35, .T1H = 0.90, .T0L = 0.90, .T1L = 0.35, .TRS =  50.0},
    [LED_WS2812B_V2]  = { .pixel_sz_bytes = 3, .T0H = 0.40, .T1H = 0.85, .T0L = 0.85, .T1L = 0.40, .TRS =  50.0},
    [LED_WS2812B_V3]  = { .pixel_sz_bytes = 3, .T0H = 0.45, .T1H = 0.85, .T0L = 0.85, .T1L = 0.45, .TRS =  50.0},
    [LED_WS2813_V1]   = { .pixel_sz_bytes = 3, .T0H = 0.35, .T1H = 0.80, .T0L = 0.35, .T1L = 0.35, .TRS = 300.0},
    [LED_WS2813_V2]   = { .pixel_sz_bytes = 3, .T0H = 0.27, .T1H = 0.80, .T0L = 0.80, .T1L = 0.27, .TRS = 300.0},
    [LED_WS2813_V3]   = { .pixel_sz_bytes = 3, .T0H = 0.27, .T1H = 0.63, .T0L = 0.63, .T1L = 0.27, .TRS = 300.0},
    [LED_SK6812_V1]   = { .pixel_sz_bytes = 3, .T0H = 0.30, .T1H = 0.60, .T0L = 0.90, .T1L = 0.60, .TRS =  80.0},
    [LED_PI554FCH]    = { .pixel_sz_bytes = 3, .T0H = 0.30, .T1H = 0.60, .T0L = 0.90, .T1L = 0.60, .TRS =  80.0},
};

const RGB_COLOR_PCT RGB_LED_default_colors_S[] = {
    {.r = 1.0, .g = 0.0, .b = 0.0},
    {.r = 1.0, .g = 0.5, .b = 0.0},
    {.r = 1.0, .g = 1.0, .b = 0.0},
    {.r = 0.5, .g = 1.0, .b = 0.0},
    {.r = 0.0, .g = 1.0, .b = 0.0},
    {.r = 0.0, .g = 1.0, .b = 0.5},
    {.r = 0.0, .g = 1.0, .b = 1.0},
    {.r = 0.0, .g = 0.5, .b = 1.0},
    {.r = 0.0, .g = 0.0, .b = 1.0},
    {.r = 0.5, .g = 0.0, .b = 1.0},
    {.r = 1.0, .g = 0.0, .b = 1.0},
    {.r = 1.0, .g = 0.0, .b = 0.5}
};

static INT32            active_led_count_i32        = WC_RGB_LED_COUNT;
static UINT8            global_brightness_pct_u8    = 100u;

static RGB_RAW_PIXEL_T  pixel_raw_s[RGB_LED_MAX_COUNT];
static RGB_COLOR_24BIT  pixel_colors_24bit_S[RGB_LED_MAX_COUNT];
static UINT8            pixel_tx_buffer_u8[RGB_LED_MAX_COUNT * 3];

static rmt_channel_handle_t RGB_channel_handle = NULL;
static rmt_encoder_handle_t RGB_encoder_handle = NULL;
static RGB_LED_TYPE_PARAMS  RGB_LED_params_S   = {0};

/*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/
/*][ LOCAL : Function Definitions ][~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/
/*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/

static UINT8 clamp_pct(UINT8 pct_u8)
{
    return (pct_u8 > 100u) ? 100u : pct_u8;
}

static UINT8 apply_gamma_and_dim_floor(UINT8 channel_u8, UINT8 effective_pct_u8)
{
    if (channel_u8 == 0u || effective_pct_u8 == 0u)
    {
        return 0u;
    }

    /* Gamma 2.0: round(255 * ((channel / 255) * (effective_pct / 100))^2). */
    UINT64 scaled_u64 = (UINT64)channel_u8 * (UINT64)effective_pct_u8;
    UINT64 pwm_u64 = ((scaled_u64 * scaled_u64) + 1275000ULL) / 2550000ULL;
    UINT8 pwm_u8 = (pwm_u64 > 255ULL) ? 255u : (UINT8)pwm_u64;

    if (pwm_u8 == 0u && effective_pct_u8 >= 5u && ((UINT32)channel_u8 * (UINT32)effective_pct_u8) >= 128u)
    {
        pwm_u8 = 1u;
    }

    return pwm_u8;
}

static void refresh_pixel_24bit(INT32 index_i32)
{
    const RGB_RAW_PIXEL_T* p_raw_s = &pixel_raw_s[index_i32];
    UINT8 effective_pct_u8 = (UINT8)(((UINT32)global_brightness_pct_u8 * (UINT32)p_raw_s->brightness_pct_u8) / 100u);

    pixel_colors_24bit_S[index_i32].red_U8   = apply_gamma_and_dim_floor(p_raw_s->r_u8, effective_pct_u8);
    pixel_colors_24bit_S[index_i32].green_U8 = apply_gamma_and_dim_floor(p_raw_s->g_u8, effective_pct_u8);
    pixel_colors_24bit_S[index_i32].blue_U8  = apply_gamma_and_dim_floor(p_raw_s->b_u8, effective_pct_u8);
}

static size_t IRAM_ATTR RGB_RMT_encode(
    rmt_encoder_t* encoder,
    rmt_channel_handle_t channel,
    const void* primary_data,
    size_t data_size,
    rmt_encode_state_t* ret_state
)
{
    RGB_LED_ENCODER* RGB_encoder = __containerof(encoder, RGB_LED_ENCODER, base);
    rmt_encoder_handle_t byte_encoder = RGB_encoder->byte_encoder;
    rmt_encoder_handle_t copy_encoder = RGB_encoder->copy_encoder;

    rmt_encode_state_t session_state = RMT_ENCODING_RESET;
    rmt_encode_state_t state = RMT_ENCODING_RESET;
    size_t encoded_symbols = 0;

    if (RGB_encoder->encoder_state == 0)
    {
        encoded_symbols += byte_encoder->encode(
            byte_encoder,
            channel,
            primary_data,
            data_size,
            &session_state
        );

        if (session_state & RMT_ENCODING_COMPLETE)
        {
            RGB_encoder->encoder_state = 1;
        }
        if (session_state & RMT_ENCODING_MEM_FULL)
        {
            state |= RMT_ENCODING_MEM_FULL;
            *ret_state = state;
            return encoded_symbols;
        }
    }

    if (RGB_encoder->encoder_state == 1)
    {
        session_state = RMT_ENCODING_RESET;
        encoded_symbols += copy_encoder->encode(
            copy_encoder,
            channel,
            &RGB_encoder->reset_code,
            sizeof(RGB_encoder->reset_code),
            &session_state
        );

        if (session_state & RMT_ENCODING_COMPLETE)
        {
            RGB_encoder->encoder_state = 0;
            state |= RMT_ENCODING_COMPLETE;
        }
        if (session_state & RMT_ENCODING_MEM_FULL)
        {
            state |= RMT_ENCODING_MEM_FULL;
            *ret_state = state;
            return encoded_symbols;
        }
    }

    *ret_state = state;
    return encoded_symbols;
}

static esp_err_t RGB_RMT_delete(rmt_encoder_t* encoder)
{
    RGB_LED_ENCODER* RGB_encoder = __containerof(encoder, RGB_LED_ENCODER, base);
    rmt_del_encoder(RGB_encoder->byte_encoder);
    rmt_del_encoder(RGB_encoder->copy_encoder);
    heap_caps_free(RGB_encoder);
    return ESP_OK;
}

static esp_err_t IRAM_ATTR RGB_RMT_reset(rmt_encoder_t* encoder)
{
    RGB_LED_ENCODER* RGB_encoder = __containerof(encoder, RGB_LED_ENCODER, base);
    rmt_encoder_reset(RGB_encoder->byte_encoder);
    rmt_encoder_reset(RGB_encoder->copy_encoder);
    RGB_encoder->encoder_state = 0;
    return ESP_OK;
}

static esp_err_t RGB_RMT_setup_encoder(const RGB_LED_TYPE_PARAMS* params, rmt_encoder_handle_t* ret_encoder)
{
    RGB_LED_ENCODER* RGB_encoder = (RGB_LED_ENCODER*)heap_caps_calloc(
        1,
        sizeof(RGB_LED_ENCODER),
        MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT
    );
    if (RGB_encoder == NULL)
    {
        return ESP_ERR_NO_MEM;
    }

    RGB_encoder->base.encode = RGB_RMT_encode;
    RGB_encoder->base.del = RGB_RMT_delete;
    RGB_encoder->base.reset = RGB_RMT_reset;

    rmt_bytes_encoder_config_t byte_config = {0};
    byte_config.bit0.level0 = 1;
    byte_config.bit0.duration0 = (uint16_t)(params->T0H * RGB_LED_HZ / 1000000);
    byte_config.bit0.level1 = 0;
    byte_config.bit0.duration1 = (uint16_t)(params->T0L * RGB_LED_HZ / 1000000);
    byte_config.bit1.level0 = 1;
    byte_config.bit1.duration0 = (uint16_t)(params->T1H * RGB_LED_HZ / 1000000);
    byte_config.bit1.level1 = 0;
    byte_config.bit1.duration1 = (uint16_t)(params->T1L * RGB_LED_HZ / 1000000);
    byte_config.flags.msb_first = 1;

    ESP_ERROR_CHECK(rmt_new_bytes_encoder(&byte_config, &RGB_encoder->byte_encoder));

    rmt_copy_encoder_config_t copy_config = {};
    ESP_ERROR_CHECK(rmt_new_copy_encoder(&copy_config, &RGB_encoder->copy_encoder));

    UINT32 reset_ticks_u32 = (UINT32)(params->TRS / 2.0 * RGB_LED_HZ / 1000000.0);
    RGB_encoder->reset_code = (rmt_symbol_word_t){
        .level0 = 0,
        .duration0 = (uint16_t)reset_ticks_u32,
        .level1 = 0,
        .duration1 = (uint16_t)reset_ticks_u32,
    };

    *ret_encoder = &RGB_encoder->base;
    return ESP_OK;
}

/*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/
/*][ GLOBAL : Function Definitions ][*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/
/*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/

void RGB_LED_pin_preinit_low(void)
{
    /* Q1 (DMG2302U, gate=+3V3) idles high via R1/R2 pull-ups until GPIO7 drives low. */
    gpio_set_level(RGB_LED_PIN, 0);

    gpio_config_t io_conf_s = {0};
    io_conf_s.pin_bit_mask = (1ULL << RGB_LED_PIN);
    io_conf_s.mode = GPIO_MODE_OUTPUT;
    io_conf_s.pull_up_en = GPIO_PULLUP_DISABLE;
    io_conf_s.pull_down_en = GPIO_PULLDOWN_DISABLE;
    io_conf_s.intr_type = GPIO_INTR_DISABLE;
    (void)gpio_config(&io_conf_s);
    gpio_set_level(RGB_LED_PIN, 0);
}

STATUS_E RGB_LED_Init(void)
{
    if (RGB_channel_handle != NULL)
    {
        return STATUS_OK;
    }

    RGB_LED_params_S = RGB_LED_all_params_S[RGB_LED_TYPE];

    rmt_tx_channel_config_t RGB_channel_config = {0};
    RGB_channel_config.gpio_num = RGB_LED_PIN;
    RGB_channel_config.clk_src = RMT_CLK_SRC_DEFAULT;
    RGB_channel_config.resolution_hz = RGB_LED_HZ;
    RGB_channel_config.mem_block_symbols = SOC_RMT_MEM_WORDS_PER_CHANNEL;
    RGB_channel_config.trans_queue_depth = 4;
    ESP_ERROR_CHECK(rmt_new_tx_channel(&RGB_channel_config, &RGB_channel_handle));

    ESP_ERROR_CHECK(rmt_enable(RGB_channel_handle));
    ESP_ERROR_CHECK(RGB_RMT_setup_encoder(&RGB_LED_params_S, &RGB_encoder_handle));

    (void)RGB_LED_clear();
    (void)RGB_LED_TransmitColors();

    return STATUS_OK;
}

STATUS_E RGB_LED_set_count(INT32 count_i32)
{
    if (count_i32 < RGB_LED_MIN_COUNT || count_i32 > RGB_LED_MAX_COUNT)
    {
        return STATUS_ERR_PARAM;
    }

    active_led_count_i32 = count_i32;
    return STATUS_OK;
}

INT32 RGB_LED_get_count(void)
{
    return active_led_count_i32;
}

STATUS_E RGB_LED_set_global_brightness(UINT8 brightness_pct_u8)
{
    UINT8 clamped_u8 = clamp_pct(brightness_pct_u8);
    if (clamped_u8 == global_brightness_pct_u8)
    {
        return STATUS_OK;
    }

    global_brightness_pct_u8 = clamped_u8;
    for (INT32 idx_i32 = 0; idx_i32 < RGB_LED_MAX_COUNT; idx_i32++)
    {
        refresh_pixel_24bit(idx_i32);
    }

    return STATUS_OK;
}

UINT8 RGB_LED_get_global_brightness(void)
{
    return global_brightness_pct_u8;
}

STATUS_E RGB_LED_set_pixel_rgb8(
    INT32 index_i32,
    UINT8 r_u8,
    UINT8 g_u8,
    UINT8 b_u8,
    UINT8 pixel_brightness_pct_u8
)
{
    if (index_i32 < 0 || index_i32 >= active_led_count_i32)
    {
        return STATUS_ERR_PARAM;
    }

    pixel_raw_s[index_i32].r_u8 = r_u8;
    pixel_raw_s[index_i32].g_u8 = g_u8;
    pixel_raw_s[index_i32].b_u8 = b_u8;
    pixel_raw_s[index_i32].brightness_pct_u8 = clamp_pct(pixel_brightness_pct_u8);

    refresh_pixel_24bit(index_i32);
    return STATUS_OK;
}

STATUS_E RGB_LED_clear(void)
{
    memset(pixel_raw_s, 0, sizeof(pixel_raw_s));
    memset(pixel_colors_24bit_S, 0, sizeof(pixel_colors_24bit_S));
    return STATUS_OK;
}

STATUS_E RGB_LED_SetPixelColor(INT32 index_i32, RGB_COLOR_PCT color_S, UINT8 brightness_u8)
{
    if (index_i32 < 0 || index_i32 >= active_led_count_i32)
    {
        return STATUS_ERR_PARAM;
    }

    double r_clamped = (color_S.r < 0.0) ? 0.0 : ((color_S.r > 1.0) ? 1.0 : color_S.r);
    double g_clamped = (color_S.g < 0.0) ? 0.0 : ((color_S.g > 1.0) ? 1.0 : color_S.g);
    double b_clamped = (color_S.b < 0.0) ? 0.0 : ((color_S.b > 1.0) ? 1.0 : color_S.b);

    UINT8 r_u8 = (UINT8)((r_clamped * 255.0) + 0.5);
    UINT8 g_u8 = (UINT8)((g_clamped * 255.0) + 0.5);
    UINT8 b_u8 = (UINT8)((b_clamped * 255.0) + 0.5);

    return RGB_LED_set_pixel_rgb8(index_i32, r_u8, g_u8, b_u8, brightness_u8);
}

STATUS_E RGB_LED_ModifyPixelBrightness(INT32 index_i32, UINT8 brightness_u8)
{
    if (index_i32 < 0 || index_i32 >= active_led_count_i32)
    {
        return STATUS_ERR_PARAM;
    }

    pixel_raw_s[index_i32].brightness_pct_u8 = clamp_pct(brightness_u8);
    refresh_pixel_24bit(index_i32);
    return STATUS_OK;
}

STATUS_E RGB_LED_TransmitColors(void)
{
    if (RGB_channel_handle == NULL || RGB_encoder_handle == NULL)
    {
        return STATUS_ERR;
    }

    if (rmt_tx_wait_all_done(RGB_channel_handle, RGB_TX_WAIT_TIMEOUT_MS) != ESP_OK)
    {
        return STATUS_ERR;
    }

    for (INT32 pixel_i32 = 0; pixel_i32 < active_led_count_i32; pixel_i32++)
    {
        UINT8 g_u8 = pixel_colors_24bit_S[pixel_i32].green_U8;
        UINT8 r_u8 = pixel_colors_24bit_S[pixel_i32].red_U8;
        UINT8 b_u8 = pixel_colors_24bit_S[pixel_i32].blue_U8;

        pixel_tx_buffer_u8[(pixel_i32 * 3) + 0] = g_u8;
        pixel_tx_buffer_u8[(pixel_i32 * 3) + 1] = r_u8;
        pixel_tx_buffer_u8[(pixel_i32 * 3) + 2] = b_u8;
    }

    rmt_transmit_config_t tx_config = {0};
    tx_config.loop_count = 0;

    if (rmt_transmit(
            RGB_channel_handle,
            RGB_encoder_handle,
            pixel_tx_buffer_u8,
            (size_t)(active_led_count_i32 * 3),
            &tx_config
        ) != ESP_OK)
    {
        return STATUS_ERR;
    }

    if (rmt_tx_wait_all_done(RGB_channel_handle, RGB_TX_WAIT_TIMEOUT_MS) != ESP_OK)
    {
        return STATUS_ERR;
    }

    return STATUS_OK;
}

STATUS_E RGB_LED_Wipe(void)
{
    (void)RGB_LED_clear();
    return RGB_LED_TransmitColors();
}
