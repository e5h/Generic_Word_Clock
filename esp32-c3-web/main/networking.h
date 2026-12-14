/*==============================================================================
 *==============================================================================
 * NAME:
 *      networking.h
 *
 * PURPOSE:
 *      Event-driven on-demand AP+STA Wi-Fi lifecycle, Captive DNS responder,
 *      mDNS service advertisement, Wi-Fi scan/live STA credential probe with
 *      60-second AP holdover, and transient/portal async SNTP sync.
 *
 * DEPENDENCIES:
 *      lib_includes.h
 *
 *==============================================================================
 * (C) Andrew Bright 2024-2026, github.com/e5h
 *==============================================================================
 *=============================================================================*/

#ifndef WC_NETWORKING_H
#define WC_NETWORKING_H

/*=============================================================================*/
/*][ Include Files ][==========================================================*/
/*=============================================================================*/

#include "lib_includes.h"

#ifdef __cplusplus
extern "C" {
#endif

/*=============================================================================*/
/*][ GLOBAL : Constants and Types ][===========================================*/
/*=============================================================================*/

#define NETWORKING_AP_SSID          "WordClock-Setup"
#define NETWORKING_AP_IP_STR        "192.168.4.1"
#define NETWORKING_MAX_SCAN_APS     (16u)
#define NETWORKING_HOLDOVER_SEC     (60u)

typedef struct {
    CHAR    ssid_c[33];
    INT8    rssi_i8;
    UINT8   authmode_u8;
} NETWORKING_SCAN_AP_T;

/*=============================================================================*/
/*][ GLOBAL : Exportable Function Prototypes ][================================*/
/*=============================================================================*/

extern STATUS_E     NETWORKING_init(void);
extern STATUS_E     NETWORKING_set_portal(BOOL enabled_b, BOOL force_ap_setup_b);
extern STATUS_E     NETWORKING_request_ntp_sync(void);
extern void         NETWORKING_notify_portal_activity(void);
extern BOOL         NETWORKING_is_ap_active(void);
extern STATUS_E     NETWORKING_update_hostname(const CHAR* p_hostname_c);

extern STATUS_E     NETWORKING_scan_wifi(
    NETWORKING_SCAN_AP_T* p_out_aps_s,
    UINT16 max_aps_u16,
    UINT16* p_out_count_u16
);

extern STATUS_E     NETWORKING_connect_sta_probe(
    const CHAR* p_ssid_c,
    const CHAR* p_pass_c,
    CHAR* p_out_ip_c,
    size_t ip_cap,
    CHAR* p_out_err_c,
    size_t err_cap,
    BOOL* p_out_holdover_b
);

extern STATUS_E     NETWORKING_forget_wifi(void);
extern const CHAR*  NETWORKING_authmode_to_str(UINT8 authmode_u8);

#ifdef __cplusplus
}
#endif

#endif
