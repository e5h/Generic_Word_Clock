/*==============================================================================
 *==============================================================================
 * NAME:
 *      serial_cmd.h
 *
 * PURPOSE:
 *      Dual non-blocking WebSerial command listener over USB_SERIAL_JTAG
 *      (GPIO18/19 PCB J1) and UART0 (GPIO20/21 M5Stamp C3 USB-C) implementing
 *      @WC_REQ / @WC_RES ASCII line framing alongside ESP_LOG output.
 *
 * DEPENDENCIES:
 *      lib_includes.h
 *
 *==============================================================================
 * (C) Andrew Bright 2026, github.com/e5h
 *==============================================================================
 *=============================================================================*/

#ifndef WC_SERIAL_CMD_H
#define WC_SERIAL_CMD_H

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

extern STATUS_E SERIAL_CMD_init(void);
extern BOOL     SERIAL_CMD_lock_tx(UINT32 timeout_ms_u32);
extern void     SERIAL_CMD_unlock_tx(void);

#ifdef __cplusplus
}
#endif

#endif
