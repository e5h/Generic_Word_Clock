/*==============================================================================
 *==============================================================================
 * NAME:
 *      button.c
 *
 * PURPOSE:
 *      This module encapsulates the buttons with an internal ring buffer and
 *      zero cross-driver coupling.
 *
 * DEPENDENCIES:
 *      button.h
 *
 *==============================================================================
 * (C) Andrew Bright 2024, github.com/e5h
 *==============================================================================
 *=============================================================================*/

/*=============================================================================*/
/*][ Include Files ][==========================================================*/
/*=============================================================================*/

#include "button.h"
#include "driver/gpio.h"

/*=============================================================================*/
/*][ LOCAL : Constants and Types ][============================================*/
/*=============================================================================*/

#define LOG_TAG                 "button.c"
#define BUTTON_RING_CAPACITY    (16)

/*=============================================================================*/
/*][ LOCAL : Variables ][======================================================*/
/*=============================================================================*/

static BUTTON_STATUS_T p_button_statuses_s[NUM_BUTTONS];

static const gpio_num_t p_button_gpio_pins_e[NUM_BUTTONS] = {
    GPIO_NUM_4,     /* BTN_WIFI  (SW1) */
    GPIO_NUM_6,     /* BTN_COLOR (SW2) */
    GPIO_NUM_5,     /* BTN_LIGHT (SW3 via JP1 1-2) */
};

static const CHAR* p_button_names_c[NUM_BUTTONS] = { "Wifi", "Color", "Light" };

static volatile BOOL buttons_initialized_b  = FALSE;
static volatile BOOL light_pin_enabled_b    = TRUE;

static BUTTON_EVENT_T event_ring_s[BUTTON_RING_CAPACITY];
static UINT8 event_ring_head_u8 = 0;
static UINT8 event_ring_tail_u8 = 0;
static UINT8 event_ring_count_u8 = 0;
static portMUX_TYPE button_spinlock_s = portMUX_INITIALIZER_UNLOCKED;

/*=============================================================================*/
/*][ LOCAL : Function Definitions ][===========================================*/
/*=============================================================================*/

static void reset_button_slot(BUTTON_E button_e)
{
    p_button_statuses_s[button_e].state_info_s.state_timer_u64 = 0;
    p_button_statuses_s[button_e].state_info_s.prev_active_b   = FALSE;
    p_button_statuses_s[button_e].state_info_s.edge_e          = BTN_EDGE_NONE;
    p_button_statuses_s[button_e].state_info_s.last_state_e    = BTN_STATE_IDLE;
    p_button_statuses_s[button_e].state_info_s.state_e         = BTN_STATE_IDLE;
    p_button_statuses_s[button_e].event_s.button_e             = button_e;
    p_button_statuses_s[button_e].event_s.event_e              = BTN_NO_EVENT;
}

static void configure_button_gpio_input(gpio_num_t pin_e)
{
    /* External 10 kR pull-ups (R7/R8/R9) and 0.1 uF debounce caps (C3/C4/C5) on PCB. */
    gpio_config_t io_conf_s = {0};
    io_conf_s.pin_bit_mask  = (1ULL << pin_e);
    io_conf_s.mode          = GPIO_MODE_INPUT;
    io_conf_s.pull_up_en    = GPIO_PULLUP_DISABLE;
    io_conf_s.pull_down_en  = GPIO_PULLDOWN_DISABLE;
    io_conf_s.intr_type     = GPIO_INTR_DISABLE;
    (void)gpio_config(&io_conf_s);
}

static BOOL is_button_slot_enabled(BUTTON_E button_e)
{
    if (button_e == BTN_LIGHT && light_pin_enabled_b == FALSE)
    {
        return FALSE;
    }
    return TRUE;
}

static BOOL button_read_status(BUTTON_E button_e)
{
    return (gpio_get_level(p_button_gpio_pins_e[button_e]) == 0) ? TRUE : FALSE;
}

static void push_button_event(BUTTON_E button_e, BUTTON_EVENT_E event_e)
{
    portENTER_CRITICAL(&button_spinlock_s);
    if (event_ring_count_u8 < BUTTON_RING_CAPACITY)
    {
        event_ring_s[event_ring_head_u8].button_e = button_e;
        event_ring_s[event_ring_head_u8].event_e  = event_e;
        event_ring_head_u8 = (UINT8)((event_ring_head_u8 + 1u) % BUTTON_RING_CAPACITY);
        event_ring_count_u8++;
    }
    portEXIT_CRITICAL(&button_spinlock_s);
}

/*=============================================================================*/
/*][ GLOBAL : Function Definitions ][==========================================*/
/*=============================================================================*/

STATUS_E BUTTON_init(void)
{
    ESP_LOGI(LOG_TAG, "Initializing buttons (light_pin_enabled=%d).", (int)light_pin_enabled_b);

    for (INT32 button_index_i32 = 0; button_index_i32 < NUM_BUTTONS; button_index_i32++)
    {
        BUTTON_E button_e = (BUTTON_E)button_index_i32;
        reset_button_slot(button_e);

        if (is_button_slot_enabled(button_e) == TRUE)
        {
            configure_button_gpio_input(p_button_gpio_pins_e[button_e]);
        }
    }

    buttons_initialized_b = TRUE;
    return STATUS_OK;
}

void BUTTON_set_light_pin_enabled(BOOL enabled_b)
{
    BOOL normalized_b = (enabled_b != FALSE) ? TRUE : FALSE;

    portENTER_CRITICAL(&button_spinlock_s);
    light_pin_enabled_b = normalized_b;
    reset_button_slot(BTN_LIGHT);
    portEXIT_CRITICAL(&button_spinlock_s);

    if (buttons_initialized_b == TRUE && normalized_b == TRUE)
    {
        configure_button_gpio_input(p_button_gpio_pins_e[BTN_LIGHT]);
    }
}

BOOL BUTTON_is_light_pin_enabled(void)
{
    return light_pin_enabled_b;
}

STATUS_E BUTTON_poll(void)
{
    for (INT32 button_i32 = 0; button_i32 < NUM_BUTTONS; button_i32++)
    {
        BUTTON_E button_e = (BUTTON_E)button_i32;
        if (is_button_slot_enabled(button_e) == FALSE)
        {
            continue;
        }

        BOOL current_button_active_b = button_read_status(button_e);

        if (current_button_active_b != p_button_statuses_s[button_e].state_info_s.prev_active_b)
        {
            p_button_statuses_s[button_e].state_info_s.edge_e =
                (current_button_active_b == TRUE) ? BTN_EDGE_RISING : BTN_EDGE_FALLING;
        }
        else
        {
            p_button_statuses_s[button_e].state_info_s.edge_e = BTN_EDGE_NONE;
        }

        p_button_statuses_s[button_e].state_info_s.prev_active_b = current_button_active_b;
    }

    return STATUS_OK;
}

STATUS_E BUTTON_update_state_machine(void)
{
    STATUS_E update_status_e = STATUS_NO_CHANGE;

    for (INT32 button_i32 = 0; button_i32 < NUM_BUTTONS; button_i32++)
    {
        BUTTON_E button_e = (BUTTON_E)button_i32;
        if (is_button_slot_enabled(button_e) == FALSE)
        {
            continue;
        }

        BUTTON_EDGE_E  edge_e       = p_button_statuses_s[button_e].state_info_s.edge_e;
        BUTTON_STATE_E curr_state_e = p_button_statuses_s[button_e].state_info_s.state_e;
        BUTTON_STATE_E last_state_e = p_button_statuses_s[button_e].state_info_s.last_state_e;
        BUTTON_EVENT_E emitted_e    = BTN_NO_EVENT;

        switch (curr_state_e)
        {
            case BTN_STATE_IDLE:
                if (edge_e == BTN_EDGE_RISING)
                {
                    p_button_statuses_s[button_e].state_info_s.state_e = BTN_STATE_PRESS_DEBOUNCING;
                }
                break;

            case BTN_STATE_PRESS_DEBOUNCING:
                if (curr_state_e != last_state_e)
                {
                    p_button_statuses_s[button_e].state_info_s.state_timer_u64 = TIMER_TimerStartMs(BTN_DEBOUNCE_MS);
                }

                if (edge_e == BTN_EDGE_FALLING)
                {
                    p_button_statuses_s[button_e].state_info_s.state_e = BTN_STATE_IDLE;
                }
                else if (TIMER_TimerHasExpiredMs(p_button_statuses_s[button_e].state_info_s.state_timer_u64))
                {
                    p_button_statuses_s[button_e].state_info_s.state_e = BTN_STATE_PRESS_HOLDING;
                    emitted_e = BTN_PRESSED;
                }
                break;

            case BTN_STATE_PRESS_HOLDING:
                if (curr_state_e != last_state_e)
                {
                    p_button_statuses_s[button_e].state_info_s.state_timer_u64 = TIMER_TimerStartMs(BTN_HOLD_MS);
                }

                if (edge_e == BTN_EDGE_FALLING)
                {
                    p_button_statuses_s[button_e].state_info_s.state_e = BTN_STATE_IDLE;
                    emitted_e = BTN_PRESS_RELEASED;
                }
                else if (TIMER_TimerHasExpiredMs(p_button_statuses_s[button_e].state_info_s.state_timer_u64))
                {
                    p_button_statuses_s[button_e].state_info_s.state_e = BTN_STATE_BEING_HELD;
                    emitted_e = BTN_HELD;
                }
                break;

            case BTN_STATE_BEING_HELD:
                if (curr_state_e != last_state_e)
                {
                    p_button_statuses_s[button_e].state_info_s.state_timer_u64 = TIMER_TimerStartMs(BTN_HOLD_MS);
                }

                if (edge_e == BTN_EDGE_FALLING)
                {
                    p_button_statuses_s[button_e].state_info_s.state_e = BTN_STATE_IDLE;
                    emitted_e = BTN_HOLD_RELEASED;
                }
                else if (TIMER_TimerHasExpiredMs(p_button_statuses_s[button_e].state_info_s.state_timer_u64))
                {
                    p_button_statuses_s[button_e].state_info_s.state_e = BTN_STATE_REPEATING;
                    emitted_e = BTN_REPEAT;
                }
                break;

            case BTN_STATE_REPEATING:
                if (curr_state_e != last_state_e)
                {
                    p_button_statuses_s[button_e].state_info_s.state_timer_u64 = TIMER_TimerStartMs(BTN_REPEAT_MS);
                }

                if (edge_e == BTN_EDGE_FALLING)
                {
                    p_button_statuses_s[button_e].state_info_s.state_e = BTN_STATE_IDLE;
                    emitted_e = BTN_HOLD_RELEASED;
                }
                else if (TIMER_TimerHasExpiredMs(p_button_statuses_s[button_e].state_info_s.state_timer_u64))
                {
                    emitted_e = BTN_REPEAT;
                    p_button_statuses_s[button_e].state_info_s.state_timer_u64 = TIMER_TimerStartMs(BTN_REPEAT_MS);
                }
                break;

            default:
                break;
        }

        p_button_statuses_s[button_e].state_info_s.last_state_e = curr_state_e;

        if (emitted_e != BTN_NO_EVENT)
        {
            p_button_statuses_s[button_e].event_s.event_e = emitted_e;
            push_button_event(button_e, emitted_e);
            update_status_e = STATUS_NEW_EVENT;
        }
    }

    return update_status_e;
}

BOOL BUTTON_pop_event(BUTTON_EVENT_T* p_event_s)
{
    if (p_event_s == NULL)
    {
        return FALSE;
    }

    BOOL popped_b = FALSE;

    portENTER_CRITICAL(&button_spinlock_s);
    if (event_ring_count_u8 > 0u)
    {
        *p_event_s = event_ring_s[event_ring_tail_u8];
        event_ring_tail_u8 = (UINT8)((event_ring_tail_u8 + 1u) % BUTTON_RING_CAPACITY);
        event_ring_count_u8--;
        popped_b = TRUE;
    }
    portEXIT_CRITICAL(&button_spinlock_s);

    return popped_b;
}

BOOL BUTTON_check_event(
    const BUTTON_EVENT_T* p_button_event_s,
    BUTTON_E button_to_check_e,
    BUTTON_EVENT_E events_to_check_e
)
{
    if (p_button_event_s == NULL)
    {
        return FALSE;
    }

    if (p_button_event_s->button_e == button_to_check_e &&
        p_button_event_s->event_e != BTN_NO_EVENT &&
        (p_button_event_s->event_e & events_to_check_e) == p_button_event_s->event_e)
    {
        return TRUE;
    }

    return FALSE;
}

INT32 BUTTON_event_to_string(const BUTTON_EVENT_T* p_button_event_s, CHAR* p_string_c, INT32 len_i32)
{
    if (p_button_event_s == NULL || p_string_c == NULL || len_i32 <= 0)
    {
        return -1;
    }

    const CHAR* p_btn_name_c = ((UINT32)p_button_event_s->button_e < (UINT32)NUM_BUTTONS)
        ? p_button_names_c[(UINT32)p_button_event_s->button_e]
        : "Unknown";

    const CHAR* p_evt_str_c = "ERROR";
    switch (p_button_event_s->event_e)
    {
        case BTN_NO_EVENT:       p_evt_str_c = "no event.";       break;
        case BTN_PRESSED:        p_evt_str_c = "being pressed..."; break;
        case BTN_PRESS_RELEASED: p_evt_str_c = "was pressed.";    break;
        case BTN_HELD:           p_evt_str_c = "being held...";   break;
        case BTN_HOLD_RELEASED:  p_evt_str_c = "was held.";       break;
        case BTN_REPEAT:         p_evt_str_c = "repeated!";       break;
        default:                 p_evt_str_c = "ERROR";           break;
    }

    return snprintf(p_string_c, (size_t)len_i32, "%s %s", p_btn_name_c, p_evt_str_c);
}

/* End */
