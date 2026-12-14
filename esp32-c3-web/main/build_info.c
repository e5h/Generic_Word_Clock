/*==============================================================================
 *==============================================================================
 * NAME:
 *      build_info.c
 *
 * PURPOSE:
 *      Provides git revision, build timestamp, ESP-IDF version, and flash chip
 *      size metadata.
 *
 * DEPENDENCIES:
 *      build_info.h
 *
 *==============================================================================
 * (C) Andrew Bright 2026, github.com/e5h
 *==============================================================================
 *=============================================================================*/

/*=============================================================================*/
/*][ Include Files ][==========================================================*/
/*=============================================================================*/

#include "build_info.h"
#include "build_git_info.h"
#include "esp_flash.h"
#include "esp_idf_version.h"
#include "esp_system.h"

/*=============================================================================*/
/*][ LOCAL : Constants and Types ][============================================*/
/*=============================================================================*/

#ifndef WC_GIT_DESCRIBE
#define WC_GIT_DESCRIBE "unknown"
#endif

#ifndef WC_GIT_SHA
#define WC_GIT_SHA "unknown"
#endif

#ifndef WC_GIT_DIRTY
#define WC_GIT_DIRTY 0
#endif

#ifndef WC_GIT_COMMIT_COUNT
#define WC_GIT_COMMIT_COUNT 0
#endif

static const CHAR* LOG_TAG = "build_info";

/*=============================================================================*/
/*][ LOCAL : Variables ][======================================================*/
/*=============================================================================*/

static BUILD_INFO_T build_info_s = {
    .git_describe         = WC_GIT_DESCRIBE,
    .git_sha              = WC_GIT_SHA,
    .git_dirty_b          = (WC_GIT_DIRTY != 0) ? TRUE : FALSE,
    .git_commit_count_u32 = (UINT32)WC_GIT_COMMIT_COUNT,
    .build_date           = __DATE__,
    .build_time           = __TIME__,
    .idf_ver              = IDF_VER,
    .flash_size_mb_u8     = 4,
};

static BOOL flash_probed_b = FALSE;

/*=============================================================================*/
/*][ Function Definitions ][===================================================*/
/*=============================================================================*/

const BUILD_INFO_T* BUILD_INFO_get(void)
{
    if (flash_probed_b == FALSE)
    {
        UINT32 flash_bytes_u32 = 0;
        if (esp_flash_get_size(NULL, &flash_bytes_u32) == ESP_OK && flash_bytes_u32 >= (1024u * 1024u))
        {
            build_info_s.flash_size_mb_u8 = (UINT8)(flash_bytes_u32 / (1024u * 1024u));
        }
        build_info_s.idf_ver = esp_get_idf_version();
        flash_probed_b = TRUE;
    }

    return &build_info_s;
}

void BUILD_INFO_log_banner(void)
{
    const BUILD_INFO_T* p_info_s = BUILD_INFO_get();

    ESP_LOGI(
        LOG_TAG,
        "Generic Word Clock | git=%s (%s%s, commits=%" PRIu32 ") | built=%s %s | idf=%s | flash=%uMB",
        p_info_s->git_describe,
        p_info_s->git_sha,
        p_info_s->git_dirty_b ? "-dirty" : "",
        p_info_s->git_commit_count_u32,
        p_info_s->build_date,
        p_info_s->build_time,
        p_info_s->idf_ver,
        (unsigned)p_info_s->flash_size_mb_u8
    );
}
