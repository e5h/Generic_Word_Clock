/*==============================================================================
 *==============================================================================
 * NAME:
 *      portal_http.h
 *
 * PURPOSE:
 *      On-demand HTTP server hosting the offline dynamic-schema web portal,
 *      captive portal redirect probes, /api/system/ hardware endpoints,
 *      /ws/console live WebSocket log stream, LAN CORS headers, streaming
 *      /api/ota firmware updates, and /api/app/ Luau REST hooks.
 *
 * DEPENDENCIES:
 *      lib_includes.h
 *
 *==============================================================================
 * (C) Andrew Bright 2026, github.com/e5h
 *==============================================================================
 *=============================================================================*/

#ifndef WC_PORTAL_HTTP_H
#define WC_PORTAL_HTTP_H

/*=============================================================================*/
/*][ Include Files ][==========================================================*/
/*=============================================================================*/

#include "lib_includes.h"

#ifdef __cplusplus
extern "C" {
#endif

/*=============================================================================*/
/*][ GLOBAL : Exportable Function Prototypes ][================================*/
/*=============================================================================*/

extern STATUS_E PORTAL_HTTP_start(void);
extern STATUS_E PORTAL_HTTP_stop(void);
extern BOOL     PORTAL_HTTP_is_running(void);

#ifdef __cplusplus
}
#endif

#endif
