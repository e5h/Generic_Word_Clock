/*==============================================================================
 *==============================================================================
 * NAME:
 *      shell_config.h
 *
 * PURPOSE:
 *      ESP32 hardware-shell NVS configuration ("shell" namespace, "cfg_v1"
 *      blob) with version magic and wear-saving memcmp skip-if-unchanged.
 *
 * DEPENDENCIES:
 *      lib_includes.h
 *
 *==============================================================================
 * (C) Andrew Bright 2026, github.com/e5h
 *==============================================================================
 *=============================================================================*/

#ifndef WC_SHELL_CONFIG_H
#define WC_SHELL_CONFIG_H

/*=============================================================================*/
/*][ Include Files ][==========================================================*/
/*=============================================================================*/

#include "lib_includes.h"

/*=============================================================================*/
/*][ GLOBAL : Constants and Types ][===========================================*/
/*=============================================================================*/

#define SHELL_CONFIG_MAGIC              (0x57435331u)   /* "WCS1" */
#define SHELL_CONFIG_VERSION            (1u)

#define SHELL_DEFAULT_HOSTNAME          "word-clock"
#define SHELL_DEFAULT_TZ_POSIX          "MST7MDT,M3.2.0,M11.1.0"
#define SHELL_DEFAULT_NTP_SERVER        "0.pool.ntp.org"

typedef enum {
    SHELL_JP1_BUTTON = 0,
    SHELL_JP1_SENSOR = 1,
} SHELL_JP1_MODE_E;

typedef struct {
    UINT32              magic_u32;
    UINT16              version_u16;
    UINT16              reserved_u16;
    CHAR                wifi_ssid_c[33];
    CHAR                wifi_pass_c[65];
    CHAR                hostname_c[33];
    SHELL_JP1_MODE_E    jp1_mode_e;
    CHAR                tz_posix_c[64];
    CHAR                ntp_server_c[64];
    INT64               last_saved_epoch_i64;
} SHELL_CONFIG_T;

/*=============================================================================*/
/*][ GLOBAL : Exportable Function Prototypes ][================================*/
/*=============================================================================*/

#ifdef __cplusplus
extern "C" {
#endif

extern void                  SHELL_CONFIG_set_defaults(SHELL_CONFIG_T* p_cfg_s);
extern void                  SHELL_CONFIG_sanitize_hostname(const CHAR* p_in_c, CHAR* p_out_c, size_t out_cap);
extern const CHAR*           SHELL_CONFIG_jp1_mode_to_str(SHELL_JP1_MODE_E mode_e);
extern STATUS_E              SHELL_CONFIG_init(void);
/* Engine-thread-only direct view; cross-task callers must use SHELL_CONFIG_copy(). */
extern const SHELL_CONFIG_T* SHELL_CONFIG_get(void);
extern void                  SHELL_CONFIG_copy(SHELL_CONFIG_T* p_out_s);
extern STATUS_E              SHELL_CONFIG_save(const SHELL_CONFIG_T* p_new_cfg_s);
extern STATUS_E              SHELL_CONFIG_save_epoch(INT64 epoch_i64);

#ifdef __cplusplus
}
#endif

#endif
