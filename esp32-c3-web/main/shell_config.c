/*==============================================================================
 *==============================================================================
 * NAME:
 *      shell_config.c
 *
 * PURPOSE:
 *      ESP32 hardware-shell NVS configuration persistence with spinlock-guarded
 *      snapshots and deterministic zero-padded memcmp skip-if-unchanged.
 *
 * DEPENDENCIES:
 *      shell_config.h
 *
 *==============================================================================
 * (C) Andrew Bright 2026, github.com/e5h
 *==============================================================================
 *=============================================================================*/

/*=============================================================================*/
/*][ Include Files ][==========================================================*/
/*=============================================================================*/

#include "shell_config.h"
#include "nvs.h"
#include "nvs_flash.h"

/*=============================================================================*/
/*][ LOCAL : Constants and Types ][============================================*/
/*=============================================================================*/

#define LOG_TAG                 "shell_config"
#define SHELL_NVS_NAMESPACE     "shell"
#define SHELL_NVS_KEY           "cfg_v1"

/*=============================================================================*/
/*][ LOCAL : Variables ][======================================================*/
/*=============================================================================*/

static SHELL_CONFIG_T       shell_config_s             = {0};
static BOOL                 shell_config_initialized_b = FALSE;
static portMUX_TYPE         shell_cfg_spinlock_s       = portMUX_INITIALIZER_UNLOCKED;
static SemaphoreHandle_t    shell_cfg_mutex_s          = NULL;

/*=============================================================================*/
/*][ LOCAL : Function Definitions ][===========================================*/
/*=============================================================================*/

static void ensure_shell_cfg_mutex(void)
{
    if (shell_cfg_mutex_s == NULL)
    {
        shell_cfg_mutex_s = xSemaphoreCreateRecursiveMutex();
        configASSERT(shell_cfg_mutex_s != NULL);
    }
}

static void copy_clean_string(CHAR* p_dst_c, size_t dst_cap, const CHAR* p_src_c)
{
    memset(p_dst_c, 0, dst_cap);
    if (p_src_c != NULL && dst_cap > 1u)
    {
        strncpy(p_dst_c, p_src_c, dst_cap - 1u);
    }
}

void SHELL_CONFIG_sanitize_hostname(const CHAR* p_in_c, CHAR* p_out_c, size_t out_cap)
{
    if (p_out_c == NULL || out_cap == 0u)
    {
        return;
    }

    memset(p_out_c, 0, out_cap);
    if (out_cap < 2u)
    {
        return;
    }

    size_t out_idx = 0u;
    if (p_in_c != NULL)
    {
        for (size_t i = 0u; p_in_c[i] != '\0' && out_idx + 1u < out_cap; i++)
        {
            unsigned char ch = (unsigned char)p_in_c[i];
            if (isalnum(ch))
            {
                p_out_c[out_idx++] = (CHAR)tolower(ch);
            }
            else if (ch == '-' && out_idx > 0u && p_out_c[out_idx - 1u] != '-')
            {
                p_out_c[out_idx++] = '-';
            }
        }
    }

    while (out_idx > 0u && p_out_c[out_idx - 1u] == '-')
    {
        p_out_c[--out_idx] = '\0';
    }

    if (out_idx == 0u)
    {
        strncpy(p_out_c, SHELL_DEFAULT_HOSTNAME, out_cap - 1u);
    }
}

static void sanitize_config(SHELL_CONFIG_T* p_dst_s, const SHELL_CONFIG_T* p_src_s)
{
    memset(p_dst_s, 0, sizeof(*p_dst_s));

    p_dst_s->magic_u32    = SHELL_CONFIG_MAGIC;
    p_dst_s->version_u16  = SHELL_CONFIG_VERSION;
    p_dst_s->reserved_u16 = 0u;

    copy_clean_string(p_dst_s->wifi_ssid_c, sizeof(p_dst_s->wifi_ssid_c), p_src_s->wifi_ssid_c);
    copy_clean_string(p_dst_s->wifi_pass_c, sizeof(p_dst_s->wifi_pass_c), p_src_s->wifi_pass_c);
    SHELL_CONFIG_sanitize_hostname(p_src_s->hostname_c, p_dst_s->hostname_c, sizeof(p_dst_s->hostname_c));

    p_dst_s->jp1_mode_e = (p_src_s->jp1_mode_e == SHELL_JP1_SENSOR)
        ? SHELL_JP1_SENSOR
        : SHELL_JP1_BUTTON;

    copy_clean_string(p_dst_s->tz_posix_c, sizeof(p_dst_s->tz_posix_c), p_src_s->tz_posix_c);
    if (p_dst_s->tz_posix_c[0] == '\0')
    {
        copy_clean_string(p_dst_s->tz_posix_c, sizeof(p_dst_s->tz_posix_c), SHELL_DEFAULT_TZ_POSIX);
    }

    copy_clean_string(p_dst_s->ntp_server_c, sizeof(p_dst_s->ntp_server_c), p_src_s->ntp_server_c);
    if (p_dst_s->ntp_server_c[0] == '\0')
    {
        copy_clean_string(p_dst_s->ntp_server_c, sizeof(p_dst_s->ntp_server_c), SHELL_DEFAULT_NTP_SERVER);
    }

    p_dst_s->last_saved_epoch_i64 = (p_src_s->last_saved_epoch_i64 > 0)
        ? p_src_s->last_saved_epoch_i64
        : 0;
}

static void ensure_defaults_locked(void)
{
    portENTER_CRITICAL(&shell_cfg_spinlock_s);
    if (shell_config_initialized_b == FALSE)
    {
        SHELL_CONFIG_set_defaults(&shell_config_s);
        shell_config_initialized_b = TRUE;
    }
    portEXIT_CRITICAL(&shell_cfg_spinlock_s);
}

/*=============================================================================*/
/*][ GLOBAL : Function Definitions ][==========================================*/
/*=============================================================================*/

const CHAR* SHELL_CONFIG_jp1_mode_to_str(SHELL_JP1_MODE_E mode_e)
{
    return (mode_e == SHELL_JP1_SENSOR) ? "sensor" : "button";
}

void SHELL_CONFIG_set_defaults(SHELL_CONFIG_T* p_cfg_s)
{
    if (p_cfg_s == NULL)
    {
        return;
    }

    memset(p_cfg_s, 0, sizeof(*p_cfg_s));
    p_cfg_s->magic_u32   = SHELL_CONFIG_MAGIC;
    p_cfg_s->version_u16 = SHELL_CONFIG_VERSION;
    p_cfg_s->jp1_mode_e  = SHELL_JP1_BUTTON;
    copy_clean_string(p_cfg_s->hostname_c, sizeof(p_cfg_s->hostname_c), SHELL_DEFAULT_HOSTNAME);
    copy_clean_string(p_cfg_s->tz_posix_c, sizeof(p_cfg_s->tz_posix_c), SHELL_DEFAULT_TZ_POSIX);
    copy_clean_string(p_cfg_s->ntp_server_c, sizeof(p_cfg_s->ntp_server_c), SHELL_DEFAULT_NTP_SERVER);
    p_cfg_s->last_saved_epoch_i64 = 0;
}

STATUS_E SHELL_CONFIG_init(void)
{
    ensure_shell_cfg_mutex();

    SHELL_CONFIG_T defaults_s = {0};
    SHELL_CONFIG_set_defaults(&defaults_s);

    portENTER_CRITICAL(&shell_cfg_spinlock_s);
    memcpy(&shell_config_s, &defaults_s, sizeof(shell_config_s));
    shell_config_initialized_b = TRUE;
    portEXIT_CRITICAL(&shell_cfg_spinlock_s);

    nvs_handle_t nvs_handle = 0;
    esp_err_t err = nvs_open(SHELL_NVS_NAMESPACE, NVS_READONLY, &nvs_handle);
    if (err == ESP_ERR_NVS_NOT_FOUND)
    {
        ESP_LOGI(LOG_TAG, "No saved shell config in NVS; using defaults.");
        return STATUS_OK;
    }
    if (err != ESP_OK)
    {
        ESP_LOGW(LOG_TAG, "Could not open NVS namespace '%s' (%s); using defaults.", SHELL_NVS_NAMESPACE, esp_err_to_name(err));
        return STATUS_ERR;
    }

    SHELL_CONFIG_T raw_loaded_s = {0};
    size_t blob_len = sizeof(raw_loaded_s);
    err = nvs_get_blob(nvs_handle, SHELL_NVS_KEY, &raw_loaded_s, &blob_len);
    nvs_close(nvs_handle);

    if (err == ESP_ERR_NVS_NOT_FOUND)
    {
        ESP_LOGI(LOG_TAG, "No '%s' key in NVS; using defaults.", SHELL_NVS_KEY);
        return STATUS_OK;
    }
    if (err != ESP_OK ||
        blob_len != sizeof(raw_loaded_s) ||
        raw_loaded_s.magic_u32 != SHELL_CONFIG_MAGIC ||
        raw_loaded_s.version_u16 != SHELL_CONFIG_VERSION)
    {
        ESP_LOGW(LOG_TAG, "Invalid or mismatched NVS '%s' blob; keeping defaults.", SHELL_NVS_KEY);
        return STATUS_OK;
    }

    SHELL_CONFIG_T sanitized_s = {0};
    sanitize_config(&sanitized_s, &raw_loaded_s);

    portENTER_CRITICAL(&shell_cfg_spinlock_s);
    memcpy(&shell_config_s, &sanitized_s, sizeof(shell_config_s));
    portEXIT_CRITICAL(&shell_cfg_spinlock_s);

    ESP_LOGI(
        LOG_TAG,
        "Loaded shell config: host='%s' jp1=%s tz='%s' ssid_set=%d",
        sanitized_s.hostname_c,
        SHELL_CONFIG_jp1_mode_to_str(sanitized_s.jp1_mode_e),
        sanitized_s.tz_posix_c,
        (sanitized_s.wifi_ssid_c[0] != '\0') ? 1 : 0
    );

    return STATUS_OK;
}

const SHELL_CONFIG_T* SHELL_CONFIG_get(void)
{
    ensure_defaults_locked();
    return &shell_config_s;
}

void SHELL_CONFIG_copy(SHELL_CONFIG_T* p_out_s)
{
    if (p_out_s == NULL)
    {
        return;
    }

    ensure_defaults_locked();

    portENTER_CRITICAL(&shell_cfg_spinlock_s);
    memcpy(p_out_s, &shell_config_s, sizeof(*p_out_s));
    portEXIT_CRITICAL(&shell_cfg_spinlock_s);
}

STATUS_E SHELL_CONFIG_save(const SHELL_CONFIG_T* p_new_cfg_s)
{
    if (p_new_cfg_s == NULL)
    {
        return STATUS_NULL_PTR;
    }

    ensure_shell_cfg_mutex();
    (void)xSemaphoreTakeRecursive(shell_cfg_mutex_s, portMAX_DELAY);

    if (shell_config_initialized_b == FALSE)
    {
        (void)SHELL_CONFIG_init();
    }

    SHELL_CONFIG_T sanitized_s = {0};
    sanitize_config(&sanitized_s, p_new_cfg_s);

    SHELL_CONFIG_T current_snapshot_s = {0};
    SHELL_CONFIG_copy(&current_snapshot_s);

    if (memcmp(&sanitized_s, &current_snapshot_s, sizeof(sanitized_s)) == 0)
    {
        (void)xSemaphoreGiveRecursive(shell_cfg_mutex_s);
        return STATUS_NO_CHANGE;
    }

    nvs_handle_t nvs_handle = 0;
    esp_err_t err = nvs_open(SHELL_NVS_NAMESPACE, NVS_READWRITE, &nvs_handle);
    if (err != ESP_OK)
    {
        (void)xSemaphoreGiveRecursive(shell_cfg_mutex_s);
        ESP_LOGE(LOG_TAG, "Failed to open NVS '%s' for write (%s).", SHELL_NVS_NAMESPACE, esp_err_to_name(err));
        return STATUS_ERR;
    }

    err = nvs_set_blob(nvs_handle, SHELL_NVS_KEY, &sanitized_s, sizeof(sanitized_s));
    if (err == ESP_OK)
    {
        err = nvs_commit(nvs_handle);
    }
    nvs_close(nvs_handle);

    if (err != ESP_OK)
    {
        (void)xSemaphoreGiveRecursive(shell_cfg_mutex_s);
        ESP_LOGE(LOG_TAG, "Failed to save shell config blob (%s).", esp_err_to_name(err));
        return STATUS_ERR;
    }

    portENTER_CRITICAL(&shell_cfg_spinlock_s);
    memcpy(&shell_config_s, &sanitized_s, sizeof(shell_config_s));
    portEXIT_CRITICAL(&shell_cfg_spinlock_s);

    (void)xSemaphoreGiveRecursive(shell_cfg_mutex_s);
    return STATUS_OK;
}

STATUS_E SHELL_CONFIG_save_epoch(INT64 epoch_i64)
{
    if (epoch_i64 <= 0)
    {
        return STATUS_ERR_PARAM;
    }

    ensure_shell_cfg_mutex();
    (void)xSemaphoreTakeRecursive(shell_cfg_mutex_s, portMAX_DELAY);

    SHELL_CONFIG_T updated_s = {0};
    SHELL_CONFIG_copy(&updated_s);
    updated_s.last_saved_epoch_i64 = epoch_i64;
    STATUS_E status_e = SHELL_CONFIG_save(&updated_s);

    (void)xSemaphoreGiveRecursive(shell_cfg_mutex_s);
    return status_e;
}
