/*==============================================================================
 *==============================================================================
 * NAME:
 *      storage.h
 *
 * PURPOSE:
 *      LittleFS ("storage" partition at "/fs") management for A/B Luau program
 *      slots (64 KB max per bundle) and atomic user settings JSON persistence.
 *
 * DEPENDENCIES:
 *      lib_includes.h
 *
 *==============================================================================
 * (C) Andrew Bright 2026, github.com/e5h
 *==============================================================================
 *=============================================================================*/

#ifndef WC_STORAGE_H
#define WC_STORAGE_H

/*=============================================================================*/
/*][ Include Files ][==========================================================*/
/*=============================================================================*/

#include "lib_includes.h"

/*=============================================================================*/
/*][ GLOBAL : Constants and Types ][===========================================*/
/*=============================================================================*/

#define STORAGE_BASE_PATH           "/fs"
#define STORAGE_PARTITION_LABEL     "storage"
#define STORAGE_MAX_BUNDLE_BYTES    (65536u)
#define STORAGE_MAX_SETTINGS_BYTES  (32768u)

#define STORAGE_SETTINGS_PATH       "/fs/settings_data.json"
#define STORAGE_SETTINGS_TMP_PATH   "/fs/settings_data.tmp"

typedef enum {
    STORAGE_SLOT_CURRENT    = 0,    /* /fs/app_current   */
    STORAGE_SLOT_LAST_GOOD  = 1,    /* /fs/app_last_good */
    STORAGE_SLOT_STAGING    = 2,    /* /fs/app_staging   */

    NUM_STORAGE_SLOTS,
} STORAGE_SLOT_E;

/*=============================================================================*/
/*][ GLOBAL : Exportable Function Prototypes ][================================*/
/*=============================================================================*/

#ifdef __cplusplus
extern "C" {
#endif

extern STATUS_E     STORAGE_init(void);
extern void         STORAGE_lock(void);
extern void         STORAGE_unlock(void);
extern BOOL         STORAGE_is_mounted(void);
extern STATUS_E     STORAGE_get_info(size_t* p_total_bytes, size_t* p_used_bytes);

extern const CHAR*  STORAGE_slot_dir(STORAGE_SLOT_E slot_e);
extern BOOL         STORAGE_is_valid_bundle_filename(const CHAR* p_filename_c);
extern BOOL         STORAGE_slot_has_entry(STORAGE_SLOT_E slot_e);
extern BOOL         STORAGE_slots_are_identical(STORAGE_SLOT_E slot_a_e, STORAGE_SLOT_E slot_b_e);
extern BOOL         STORAGE_is_staging_active(void);
extern STATUS_E     STORAGE_get_slot_bundle_size(STORAGE_SLOT_E slot_e, size_t* p_total_bytes);
extern STATUS_E     STORAGE_get_bundle_file_size(
    STORAGE_SLOT_E slot_e,
    const CHAR* p_filename_c,
    size_t* p_out_size
);
extern STATUS_E     STORAGE_read_bundle_file_slice(
    STORAGE_SLOT_E slot_e,
    const CHAR* p_filename_c,
    size_t offset,
    UINT8* p_out_buf_u8,
    size_t buf_cap,
    size_t* p_out_read_len,
    size_t* p_out_total_size
);

extern STATUS_E     STORAGE_read_bundle_file(
    STORAGE_SLOT_E slot_e,
    const CHAR* p_filename_c,
    CHAR** pp_out_buf_c,
    size_t* p_out_len
);

extern STATUS_E     STORAGE_write_bundle_file(
    STORAGE_SLOT_E slot_e,
    const CHAR* p_filename_c,
    const UINT8* p_data_u8,
    size_t len
);

extern STATUS_E     STORAGE_clear_slot(STORAGE_SLOT_E slot_e);
extern STATUS_E     STORAGE_staging_begin(size_t declared_total_bytes);
extern STATUS_E     STORAGE_staging_write_chunk(
    const CHAR* p_filename_c,
    size_t offset,
    const UINT8* p_data_u8,
    size_t len
);
extern STATUS_E     STORAGE_commit_staging_to_current(void);
extern STATUS_E     STORAGE_promote_current_to_last_good(void);
extern STATUS_E     STORAGE_rollback_last_good_to_current(void);

extern STATUS_E     STORAGE_load_settings_json(CHAR** pp_json_c, size_t* p_len);
extern STATUS_E     STORAGE_save_settings_json(const CHAR* p_json_c, size_t len);

#ifdef __cplusplus
}
#endif

#endif
