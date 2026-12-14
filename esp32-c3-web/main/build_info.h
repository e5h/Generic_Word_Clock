/*==============================================================================
 *==============================================================================
 * NAME:
 *      build_info.h
 *
 * PURPOSE:
 *      Exposes compile-time git/build metadata and hardware flash size for
 *      startup diagnostics, portal status, and WebSerial PING responses.
 *
 * DEPENDENCIES:
 *      lib_includes.h
 *
 *==============================================================================
 * (C) Andrew Bright 2026, github.com/e5h
 *==============================================================================
 *=============================================================================*/

#ifndef WC_BUILD_INFO_H
#define WC_BUILD_INFO_H

/*=============================================================================*/
/*][ Include Files ][==========================================================*/
/*=============================================================================*/

#include "lib_includes.h"

/*=============================================================================*/
/*][ GLOBAL : Constants and Types ][===========================================*/
/*=============================================================================*/

typedef struct {
    const CHAR* git_describe;
    const CHAR* git_sha;
    BOOL        git_dirty_b;
    UINT32      git_commit_count_u32;
    const CHAR* build_date;
    const CHAR* build_time;
    const CHAR* idf_ver;
    UINT8       flash_size_mb_u8;
} BUILD_INFO_T;

/*=============================================================================*/
/*][ GLOBAL : Exportable Function Prototypes ][================================*/
/*=============================================================================*/

#ifdef __cplusplus
extern "C" {
#endif

extern const BUILD_INFO_T* BUILD_INFO_get(void);
extern void                BUILD_INFO_log_banner(void);

#ifdef __cplusplus
}
#endif

#endif
