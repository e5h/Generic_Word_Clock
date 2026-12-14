/*==============================================================================
 *==============================================================================
 * NAME:
 *      storage.c
 *
 * PURPOSE:
 *      LittleFS A/B script slot manager and atomic settings JSON persistence.
 *
 * DEPENDENCIES:
 *      storage.h
 *
 *==============================================================================
 * (C) Andrew Bright 2026, github.com/e5h
 *==============================================================================
 *=============================================================================*/

/*=============================================================================*/
/*][ Include Files ][==========================================================*/
/*=============================================================================*/

#include "storage.h"
#include <errno.h>
#include <stdlib.h>
#include <sys/stat.h>
#include <unistd.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "esp_littlefs.h"

/*=============================================================================*/
/*][ LOCAL : Constants and Types ][============================================*/
/*=============================================================================*/

#define LOG_TAG                     "storage"
#define STORAGE_PATH_BUF_LEN        (96)
#define STORAGE_COPY_CHUNK_LEN      (512u)
#define STORAGE_YIELD_INTERVAL_BYTES (16384u)
#define NUM_BUNDLE_FILES            (3)
#define ENTRY_BUNDLE_FILE_IDX       (2)     /* "clock.luau" is always committed last */

/*=============================================================================*/
/*][ LOCAL : Variables ][======================================================*/
/*=============================================================================*/

static const CHAR* slot_dirs_c[NUM_STORAGE_SLOTS] = {
    "/fs/app_current",
    "/fs/app_last_good",
    "/fs/app_staging",
};

static const CHAR* bundle_filenames_c[NUM_BUNDLE_FILES] = {
    "layout.luau",
    "settings_schema.luau",
    "clock.luau",
};

static BOOL                 storage_mounted_b       = FALSE;
static BOOL                 staging_active_b        = FALSE;
static size_t               staging_expected_bytes  = 0u;
static SemaphoreHandle_t    storage_mutex_s         = NULL;

/*=============================================================================*/
/*][ LOCAL : Function Definitions ][===========================================*/
/*=============================================================================*/

static void ensure_storage_mutex(void)
{
    if (storage_mutex_s == NULL)
    {
        storage_mutex_s = xSemaphoreCreateRecursiveMutex();
        configASSERT(storage_mutex_s != NULL);
    }
}

static void storage_lock_internal(void)
{
    ensure_storage_mutex();
    (void)xSemaphoreTakeRecursive(storage_mutex_s, portMAX_DELAY);
}

static void storage_unlock_internal(void)
{
    if (storage_mutex_s != NULL)
    {
        (void)xSemaphoreGiveRecursive(storage_mutex_s);
    }
}

static STATUS_E ensure_directory_exists(const CHAR* p_dir_c)
{
    struct stat st_s = {0};
    if (stat(p_dir_c, &st_s) == 0)
    {
        if (S_ISDIR(st_s.st_mode))
        {
            return STATUS_OK;
        }
        (void)unlink(p_dir_c);
    }

    if (mkdir(p_dir_c, 0755) != 0 && errno != EEXIST)
    {
        ESP_LOGE(LOG_TAG, "Failed to create directory '%s' (errno=%d).", p_dir_c, errno);
        return STATUS_ERR;
    }

    return STATUS_OK;
}

static STATUS_E build_slot_filepath(
    STORAGE_SLOT_E slot_e,
    const CHAR* p_filename_c,
    const CHAR* p_suffix_c,
    CHAR* p_out_path_c,
    size_t out_cap
)
{
    if (slot_e < 0 || slot_e >= NUM_STORAGE_SLOTS ||
        STORAGE_is_valid_bundle_filename(p_filename_c) == FALSE ||
        p_out_path_c == NULL)
    {
        return STATUS_ERR_PARAM;
    }

    const CHAR* p_sfx_c = (p_suffix_c != NULL) ? p_suffix_c : "";
    int written_i32 = snprintf(p_out_path_c, out_cap, "%s/%s%s", slot_dirs_c[slot_e], p_filename_c, p_sfx_c);
    if (written_i32 <= 0 || (size_t)written_i32 >= out_cap)
    {
        return STATUS_ERR_PARAM;
    }

    return STATUS_OK;
}

static void unlink_slot_tmp_files(STORAGE_SLOT_E slot_e)
{
    for (INT32 idx_i32 = 0; idx_i32 < NUM_BUNDLE_FILES; idx_i32++)
    {
        CHAR tmp_c[STORAGE_PATH_BUF_LEN] = {0};
        if (build_slot_filepath(slot_e, bundle_filenames_c[idx_i32], ".tmp", tmp_c, sizeof(tmp_c)) >= STATUS_OK)
        {
            (void)unlink(tmp_c);
        }
    }
}

static BOOL get_file_size_if_exists(const CHAR* p_path_c, size_t* p_size_out)
{
    struct stat st_s = {0};
    if (stat(p_path_c, &st_s) != 0 || !S_ISREG(st_s.st_mode) || st_s.st_size < 0)
    {
        return FALSE;
    }

    if (p_size_out != NULL)
    {
        *p_size_out = (size_t)st_s.st_size;
    }
    return TRUE;
}

static STATUS_E read_bounded_file_cstr(
    const CHAR* p_path_c,
    size_t max_bytes,
    STATUS_E missing_status_e,
    CHAR** pp_out_buf_c,
    size_t* p_out_len
)
{
    if (pp_out_buf_c == NULL)
    {
        return STATUS_NULL_PTR;
    }
    *pp_out_buf_c = NULL;
    if (p_out_len != NULL)
    {
        *p_out_len = 0u;
    }

    if (storage_mounted_b != TRUE)
    {
        return STATUS_ERR;
    }

    size_t file_size = 0;
    if (get_file_size_if_exists(p_path_c, &file_size) == FALSE)
    {
        return missing_status_e;
    }
    if (file_size > max_bytes)
    {
        return STATUS_ERR;
    }

    CHAR* p_buf_c = (CHAR*)malloc(file_size + 1u);
    if (p_buf_c == NULL)
    {
        return STATUS_ERR;
    }

    FILE* p_file = fopen(p_path_c, "rb");
    if (p_file == NULL)
    {
        free(p_buf_c);
        return STATUS_ERR;
    }

    size_t read_bytes = (file_size > 0u) ? fread(p_buf_c, 1u, file_size, p_file) : 0u;
    (void)fclose(p_file);

    if (read_bytes != file_size)
    {
        free(p_buf_c);
        return STATUS_ERR;
    }

    p_buf_c[file_size] = '\0';
    *pp_out_buf_c = p_buf_c;
    if (p_out_len != NULL)
    {
        *p_out_len = file_size;
    }

    return STATUS_OK;
}

static BOOL existing_file_matches_bytes(const CHAR* p_path_c, const UINT8* p_data_u8, size_t len)
{
    size_t existing_size = 0;
    if (get_file_size_if_exists(p_path_c, &existing_size) == FALSE || existing_size != len)
    {
        return FALSE;
    }

    FILE* p_file = fopen(p_path_c, "rb");
    if (p_file == NULL)
    {
        return FALSE;
    }

    UINT8 chunk_u8[STORAGE_COPY_CHUNK_LEN];
    size_t offset = 0u;
    BOOL matches_b = TRUE;

    while (offset < len)
    {
        size_t to_read = ((len - offset) > sizeof(chunk_u8)) ? sizeof(chunk_u8) : (len - offset);
        if (fread(chunk_u8, 1u, to_read, p_file) != to_read ||
            memcmp(chunk_u8, p_data_u8 + offset, to_read) != 0)
        {
            matches_b = FALSE;
            break;
        }
        offset += to_read;
    }

    (void)fclose(p_file);
    return matches_b;
}

static STATUS_E write_atomic_file(const CHAR* p_final_path_c, const CHAR* p_tmp_path_c, const UINT8* p_data_u8, size_t len)
{
    FILE* p_file = fopen(p_tmp_path_c, "wb");
    if (p_file == NULL)
    {
        ESP_LOGE(LOG_TAG, "Failed to open '%s' for writing (errno=%d).", p_tmp_path_c, errno);
        return STATUS_ERR;
    }

    size_t written = (len > 0u) ? fwrite(p_data_u8, 1u, len, p_file) : 0u;
    int flush_rc = fflush(p_file);
    int close_rc = fclose(p_file);

    if (written != len || flush_rc != 0 || close_rc != 0)
    {
        (void)unlink(p_tmp_path_c);
        ESP_LOGE(LOG_TAG, "Short write on '%s' (%u/%u).", p_tmp_path_c, (unsigned)written, (unsigned)len);
        return STATUS_ERR;
    }

    /* LittleFS lfs_rename atomically replaces destination without unlink gap. */
    if (rename(p_tmp_path_c, p_final_path_c) != 0)
    {
        (void)unlink(p_tmp_path_c);
        ESP_LOGE(LOG_TAG, "Atomic rename '%s' -> '%s' failed (errno=%d).", p_tmp_path_c, p_final_path_c, errno);
        return STATUS_ERR;
    }

    return STATUS_OK;
}

static STATUS_E stream_file_to_tmp(const CHAR* p_src_path_c, const CHAR* p_tmp_path_c, size_t expected_len)
{
    FILE* p_src = fopen(p_src_path_c, "rb");
    if (p_src == NULL)
    {
        return STATUS_ERR;
    }

    FILE* p_dst = fopen(p_tmp_path_c, "wb");
    if (p_dst == NULL)
    {
        (void)fclose(p_src);
        return STATUS_ERR;
    }

    UINT8 chunk_u8[STORAGE_COPY_CHUNK_LEN];
    size_t remaining = expected_len;
    size_t bytes_since_yield = 0u;
    BOOL ok_b = TRUE;

    while (remaining > 0u)
    {
        size_t to_read = (remaining > sizeof(chunk_u8)) ? sizeof(chunk_u8) : remaining;
        size_t got = fread(chunk_u8, 1u, to_read, p_src);
        if (got != to_read || fwrite(chunk_u8, 1u, got, p_dst) != got)
        {
            ok_b = FALSE;
            break;
        }
        remaining -= got;
        bytes_since_yield += got;
        if (bytes_since_yield >= STORAGE_YIELD_INTERVAL_BYTES)
        {
            bytes_since_yield = 0u;
            vTaskDelay(1);
        }
    }

    (void)fclose(p_src);
    int flush_rc = fflush(p_dst);
    int close_rc = fclose(p_dst);

    if (ok_b != TRUE || flush_rc != 0 || close_rc != 0)
    {
        (void)unlink(p_tmp_path_c);
        return STATUS_ERR;
    }

    return STATUS_OK;
}

static STATUS_E copy_slot_to_slot(STORAGE_SLOT_E src_slot_e, STORAGE_SLOT_E dst_slot_e)
{
    if (src_slot_e == dst_slot_e)
    {
        return STATUS_ERR_PARAM;
    }

    size_t src_total = 0;
    if (STORAGE_slot_has_entry(src_slot_e) == FALSE ||
        STORAGE_get_slot_bundle_size(src_slot_e, &src_total) < STATUS_OK ||
        src_total > STORAGE_MAX_BUNDLE_BYTES)
    {
        return STATUS_ERR;
    }

    if (ensure_directory_exists(slot_dirs_c[dst_slot_e]) < STATUS_OK)
    {
        return STATUS_ERR;
    }

    unlink_slot_tmp_files(dst_slot_e);

    BOOL present_b[NUM_BUNDLE_FILES] = { FALSE, FALSE, FALSE };

    /* Phase 1: stream all present source files into destination .tmp files with zero heap allocation. */
    for (INT32 idx_i32 = 0; idx_i32 < NUM_BUNDLE_FILES; idx_i32++)
    {
        const CHAR* p_name_c = bundle_filenames_c[idx_i32];
        CHAR src_path_c[STORAGE_PATH_BUF_LEN] = {0};
        CHAR tmp_path_c[STORAGE_PATH_BUF_LEN] = {0};

        (void)build_slot_filepath(src_slot_e, p_name_c, "", src_path_c, sizeof(src_path_c));
        (void)build_slot_filepath(dst_slot_e, p_name_c, ".tmp", tmp_path_c, sizeof(tmp_path_c));

        size_t file_size = 0;
        if (get_file_size_if_exists(src_path_c, &file_size) == FALSE)
        {
            present_b[idx_i32] = FALSE;
            continue;
        }

        present_b[idx_i32] = TRUE;
        if (stream_file_to_tmp(src_path_c, tmp_path_c, file_size) < STATUS_OK)
        {
            unlink_slot_tmp_files(dst_slot_e);
            return STATUS_ERR;
        }
    }

    if (present_b[ENTRY_BUNDLE_FILE_IDX] != TRUE)
    {
        unlink_slot_tmp_files(dst_slot_e);
        return STATUS_ERR;
    }

    /* Phase 2: unlink destination clock.luau first so an interrupted commit never leaves a half-updated bootable slot. */
    CHAR dst_entry_c[STORAGE_PATH_BUF_LEN] = {0};
    CHAR tmp_entry_c[STORAGE_PATH_BUF_LEN] = {0};
    if (build_slot_filepath(dst_slot_e, bundle_filenames_c[ENTRY_BUNDLE_FILE_IDX], "", dst_entry_c, sizeof(dst_entry_c)) < STATUS_OK ||
        build_slot_filepath(dst_slot_e, bundle_filenames_c[ENTRY_BUNDLE_FILE_IDX], ".tmp", tmp_entry_c, sizeof(tmp_entry_c)) < STATUS_OK)
    {
        unlink_slot_tmp_files(dst_slot_e);
        return STATUS_ERR;
    }
    (void)unlink(dst_entry_c);

    for (INT32 idx_i32 = 0; idx_i32 < NUM_BUNDLE_FILES; idx_i32++)
    {
        if (idx_i32 != ENTRY_BUNDLE_FILE_IDX && present_b[idx_i32] == FALSE)
        {
            CHAR dst_path_c[STORAGE_PATH_BUF_LEN] = {0};
            (void)build_slot_filepath(dst_slot_e, bundle_filenames_c[idx_i32], "", dst_path_c, sizeof(dst_path_c));
            (void)unlink(dst_path_c);
        }
    }

    for (INT32 idx_i32 = 0; idx_i32 < NUM_BUNDLE_FILES; idx_i32++)
    {
        if (idx_i32 == ENTRY_BUNDLE_FILE_IDX || present_b[idx_i32] == FALSE)
        {
            continue;
        }

        CHAR dst_path_c[STORAGE_PATH_BUF_LEN] = {0};
        CHAR tmp_path_c[STORAGE_PATH_BUF_LEN] = {0};
        (void)build_slot_filepath(dst_slot_e, bundle_filenames_c[idx_i32], "", dst_path_c, sizeof(dst_path_c));
        (void)build_slot_filepath(dst_slot_e, bundle_filenames_c[idx_i32], ".tmp", tmp_path_c, sizeof(tmp_path_c));

        if (rename(tmp_path_c, dst_path_c) != 0)
        {
            unlink_slot_tmp_files(dst_slot_e);
            return STATUS_ERR;
        }
    }

    if (rename(tmp_entry_c, dst_entry_c) != 0)
    {
        unlink_slot_tmp_files(dst_slot_e);
        return STATUS_ERR;
    }

    return STATUS_OK;
}

/*=============================================================================*/
/*][ GLOBAL : Function Definitions ][==========================================*/
/*=============================================================================*/

STATUS_E STORAGE_init(void)
{
    storage_lock_internal();

    if (storage_mounted_b == TRUE)
    {
        storage_unlock_internal();
        return STATUS_OK;
    }

    esp_vfs_littlefs_conf_t lfs_conf_s = {0};
    lfs_conf_s.base_path              = STORAGE_BASE_PATH;
    lfs_conf_s.partition_label        = STORAGE_PARTITION_LABEL;
    lfs_conf_s.format_if_mount_failed = 1;
    lfs_conf_s.dont_mount             = 0;

    esp_err_t err = esp_vfs_littlefs_register(&lfs_conf_s);
    if (err != ESP_OK)
    {
        storage_unlock_internal();
        ESP_LOGE(LOG_TAG, "Failed to mount LittleFS at '%s' (%s).", STORAGE_BASE_PATH, esp_err_to_name(err));
        return STATUS_ERR;
    }

    storage_mounted_b      = TRUE;
    staging_active_b       = FALSE;
    staging_expected_bytes = 0u;

    for (INT32 slot_i32 = 0; slot_i32 < NUM_STORAGE_SLOTS; slot_i32++)
    {
        if (ensure_directory_exists(slot_dirs_c[slot_i32]) < STATUS_OK)
        {
            storage_unlock_internal();
            return STATUS_ERR;
        }
        unlink_slot_tmp_files((STORAGE_SLOT_E)slot_i32);
    }

    (void)STORAGE_clear_slot(STORAGE_SLOT_STAGING);
    (void)unlink(STORAGE_SETTINGS_TMP_PATH);

    size_t total_bytes = 0;
    size_t used_bytes  = 0;
    if (STORAGE_get_info(&total_bytes, &used_bytes) >= STATUS_OK)
    {
        ESP_LOGI(
            LOG_TAG,
            "Mounted LittleFS '%s' at '%s': used=%u / total=%u bytes",
            STORAGE_PARTITION_LABEL,
            STORAGE_BASE_PATH,
            (unsigned)used_bytes,
            (unsigned)total_bytes
        );
    }

    storage_unlock_internal();
    return STATUS_OK;
}

void STORAGE_lock(void)
{
    storage_lock_internal();
}

void STORAGE_unlock(void)
{
    storage_unlock_internal();
}

BOOL STORAGE_is_mounted(void)
{
    storage_lock_internal();
    BOOL mounted_b = storage_mounted_b;
    storage_unlock_internal();
    return mounted_b;
}

BOOL STORAGE_is_staging_active(void)
{
    storage_lock_internal();
    BOOL active_b = staging_active_b;
    storage_unlock_internal();
    return active_b;
}

STATUS_E STORAGE_get_info(size_t* p_total_bytes, size_t* p_used_bytes)
{
    storage_lock_internal();

    if (storage_mounted_b != TRUE)
    {
        storage_unlock_internal();
        return STATUS_ERR;
    }

    size_t total = 0;
    size_t used  = 0;
    if (esp_littlefs_info(STORAGE_PARTITION_LABEL, &total, &used) != ESP_OK)
    {
        storage_unlock_internal();
        return STATUS_ERR;
    }

    if (p_total_bytes != NULL)
    {
        *p_total_bytes = total;
    }
    if (p_used_bytes != NULL)
    {
        *p_used_bytes = used;
    }

    storage_unlock_internal();
    return STATUS_OK;
}

const CHAR* STORAGE_slot_dir(STORAGE_SLOT_E slot_e)
{
    if (slot_e < 0 || slot_e >= NUM_STORAGE_SLOTS)
    {
        return NULL;
    }

    return slot_dirs_c[slot_e];
}

BOOL STORAGE_is_valid_bundle_filename(const CHAR* p_filename_c)
{
    if (p_filename_c == NULL)
    {
        return FALSE;
    }

    for (INT32 idx_i32 = 0; idx_i32 < NUM_BUNDLE_FILES; idx_i32++)
    {
        if (strcmp(p_filename_c, bundle_filenames_c[idx_i32]) == 0)
        {
            return TRUE;
        }
    }

    return FALSE;
}

STATUS_E STORAGE_get_slot_bundle_size(STORAGE_SLOT_E slot_e, size_t* p_total_bytes)
{
    storage_lock_internal();

    if (storage_mounted_b != TRUE || slot_e < 0 || slot_e >= NUM_STORAGE_SLOTS || p_total_bytes == NULL)
    {
        storage_unlock_internal();
        return STATUS_ERR_PARAM;
    }

    size_t total_bytes = 0;
    for (INT32 idx_i32 = 0; idx_i32 < NUM_BUNDLE_FILES; idx_i32++)
    {
        CHAR path_c[STORAGE_PATH_BUF_LEN] = {0};
        if (build_slot_filepath(slot_e, bundle_filenames_c[idx_i32], "", path_c, sizeof(path_c)) >= STATUS_OK)
        {
            size_t file_size = 0;
            if (get_file_size_if_exists(path_c, &file_size) == TRUE)
            {
                total_bytes += file_size;
            }
        }
    }

    *p_total_bytes = total_bytes;
    storage_unlock_internal();
    return STATUS_OK;
}

STATUS_E STORAGE_get_bundle_file_size(
    STORAGE_SLOT_E slot_e,
    const CHAR* p_filename_c,
    size_t* p_out_size
)
{
    if (p_out_size == NULL)
    {
        return STATUS_NULL_PTR;
    }
    *p_out_size = 0u;

    CHAR path_c[STORAGE_PATH_BUF_LEN] = {0};
    if (build_slot_filepath(slot_e, p_filename_c, "", path_c, sizeof(path_c)) < STATUS_OK)
    {
        return STATUS_ERR_PARAM;
    }

    storage_lock_internal();
    if (storage_mounted_b != TRUE)
    {
        storage_unlock_internal();
        return STATUS_ERR;
    }

    size_t file_size = 0u;
    BOOL exists_b = get_file_size_if_exists(path_c, &file_size);
    storage_unlock_internal();

    if (exists_b == FALSE)
    {
        return STATUS_NO_CHANGE;
    }

    *p_out_size = file_size;
    return STATUS_OK;
}

STATUS_E STORAGE_read_bundle_file_slice(
    STORAGE_SLOT_E slot_e,
    const CHAR* p_filename_c,
    size_t offset,
    UINT8* p_out_buf_u8,
    size_t buf_cap,
    size_t* p_out_read_len,
    size_t* p_out_total_size
)
{
    if (p_out_buf_u8 == NULL || buf_cap == 0u || p_out_read_len == NULL)
    {
        return STATUS_NULL_PTR;
    }

    *p_out_read_len = 0u;
    if (p_out_total_size != NULL)
    {
        *p_out_total_size = 0u;
    }

    CHAR path_c[STORAGE_PATH_BUF_LEN] = {0};
    if (build_slot_filepath(slot_e, p_filename_c, "", path_c, sizeof(path_c)) < STATUS_OK)
    {
        return STATUS_ERR_PARAM;
    }

    storage_lock_internal();
    if (storage_mounted_b != TRUE)
    {
        storage_unlock_internal();
        return STATUS_ERR;
    }

    size_t file_size = 0u;
    if (get_file_size_if_exists(path_c, &file_size) == FALSE || file_size > STORAGE_MAX_BUNDLE_BYTES)
    {
        storage_unlock_internal();
        return STATUS_ERR;
    }

    if (p_out_total_size != NULL)
    {
        *p_out_total_size = file_size;
    }

    if (offset >= file_size)
    {
        storage_unlock_internal();
        return STATUS_OK;
    }

    FILE* p_file = fopen(path_c, "rb");
    if (p_file == NULL)
    {
        storage_unlock_internal();
        return STATUS_ERR;
    }

    if (offset > 0u && fseek(p_file, (long)offset, SEEK_SET) != 0)
    {
        (void)fclose(p_file);
        storage_unlock_internal();
        return STATUS_ERR;
    }

    size_t avail = file_size - offset;
    size_t to_read = (avail < buf_cap) ? avail : buf_cap;
    size_t got = fread(p_out_buf_u8, 1u, to_read, p_file);
    (void)fclose(p_file);
    storage_unlock_internal();

    if (got != to_read)
    {
        return STATUS_ERR;
    }

    *p_out_read_len = got;
    return STATUS_OK;
}

BOOL STORAGE_slot_has_entry(STORAGE_SLOT_E slot_e)
{
    storage_lock_internal();

    if (storage_mounted_b != TRUE || slot_e < 0 || slot_e >= NUM_STORAGE_SLOTS)
    {
        storage_unlock_internal();
        return FALSE;
    }

    CHAR entry_path_c[STORAGE_PATH_BUF_LEN] = {0};
    if (build_slot_filepath(slot_e, "clock.luau", "", entry_path_c, sizeof(entry_path_c)) < STATUS_OK)
    {
        storage_unlock_internal();
        return FALSE;
    }

    size_t entry_size  = 0;
    size_t total_bytes = 0;
    if (get_file_size_if_exists(entry_path_c, &entry_size) == FALSE || entry_size == 0u)
    {
        storage_unlock_internal();
        return FALSE;
    }

    if (STORAGE_get_slot_bundle_size(slot_e, &total_bytes) < STATUS_OK || total_bytes > STORAGE_MAX_BUNDLE_BYTES)
    {
        storage_unlock_internal();
        return FALSE;
    }

    storage_unlock_internal();
    return TRUE;
}

BOOL STORAGE_slots_are_identical(STORAGE_SLOT_E slot_a_e, STORAGE_SLOT_E slot_b_e)
{
    storage_lock_internal();

    if (storage_mounted_b != TRUE ||
        slot_a_e < 0 || slot_a_e >= NUM_STORAGE_SLOTS ||
        slot_b_e < 0 || slot_b_e >= NUM_STORAGE_SLOTS)
    {
        storage_unlock_internal();
        return FALSE;
    }

    if (slot_a_e == slot_b_e)
    {
        storage_unlock_internal();
        return TRUE;
    }

    if (STORAGE_slot_has_entry(slot_a_e) != TRUE ||
        STORAGE_slot_has_entry(slot_b_e) != TRUE)
    {
        storage_unlock_internal();
        return FALSE;
    }

    UINT8 chunk_a_u8[STORAGE_COPY_CHUNK_LEN];
    UINT8 chunk_b_u8[STORAGE_COPY_CHUNK_LEN];

    for (INT32 idx_i32 = 0; idx_i32 < NUM_BUNDLE_FILES; idx_i32++)
    {
        const CHAR* p_name_c = bundle_filenames_c[idx_i32];
        CHAR path_a_c[STORAGE_PATH_BUF_LEN] = {0};
        CHAR path_b_c[STORAGE_PATH_BUF_LEN] = {0};

        if (build_slot_filepath(slot_a_e, p_name_c, "", path_a_c, sizeof(path_a_c)) < STATUS_OK ||
            build_slot_filepath(slot_b_e, p_name_c, "", path_b_c, sizeof(path_b_c)) < STATUS_OK)
        {
            storage_unlock_internal();
            return FALSE;
        }

        size_t size_a = 0u;
        size_t size_b = 0u;
        BOOL exists_a_b = get_file_size_if_exists(path_a_c, &size_a);
        BOOL exists_b_b = get_file_size_if_exists(path_b_c, &size_b);

        if (exists_a_b == FALSE && exists_b_b == FALSE)
        {
            continue;
        }
        if (exists_a_b != exists_b_b || size_a != size_b)
        {
            storage_unlock_internal();
            return FALSE;
        }

        FILE* p_fa = fopen(path_a_c, "rb");
        if (p_fa == NULL)
        {
            storage_unlock_internal();
            return FALSE;
        }

        FILE* p_fb = fopen(path_b_c, "rb");
        if (p_fb == NULL)
        {
            (void)fclose(p_fa);
            storage_unlock_internal();
            return FALSE;
        }

        size_t remaining = size_a;
        BOOL same_b = TRUE;
        while (remaining > 0u)
        {
            size_t to_read = (remaining > STORAGE_COPY_CHUNK_LEN) ? STORAGE_COPY_CHUNK_LEN : remaining;
            if (fread(chunk_a_u8, 1u, to_read, p_fa) != to_read ||
                fread(chunk_b_u8, 1u, to_read, p_fb) != to_read ||
                memcmp(chunk_a_u8, chunk_b_u8, to_read) != 0)
            {
                same_b = FALSE;
                break;
            }
            remaining -= to_read;
        }

        (void)fclose(p_fa);
        (void)fclose(p_fb);

        if (same_b != TRUE)
        {
            storage_unlock_internal();
            return FALSE;
        }
    }

    storage_unlock_internal();
    return TRUE;
}

STATUS_E STORAGE_read_bundle_file(
    STORAGE_SLOT_E slot_e,
    const CHAR* p_filename_c,
    CHAR** pp_out_buf_c,
    size_t* p_out_len
)
{
    if (pp_out_buf_c == NULL)
    {
        return STATUS_NULL_PTR;
    }
    *pp_out_buf_c = NULL;
    if (p_out_len != NULL)
    {
        *p_out_len = 0u;
    }

    CHAR path_c[STORAGE_PATH_BUF_LEN] = {0};
    if (build_slot_filepath(slot_e, p_filename_c, "", path_c, sizeof(path_c)) < STATUS_OK)
    {
        return STATUS_ERR_PARAM;
    }

    storage_lock_internal();
    STATUS_E status_e = read_bounded_file_cstr(path_c, STORAGE_MAX_BUNDLE_BYTES, STATUS_ERR, pp_out_buf_c, p_out_len);
    storage_unlock_internal();
    return status_e;
}

STATUS_E STORAGE_write_bundle_file(
    STORAGE_SLOT_E slot_e,
    const CHAR* p_filename_c,
    const UINT8* p_data_u8,
    size_t len
)
{
    storage_lock_internal();

    if (storage_mounted_b != TRUE)
    {
        storage_unlock_internal();
        return STATUS_ERR;
    }
    if ((len > 0u && p_data_u8 == NULL) || len > STORAGE_MAX_BUNDLE_BYTES)
    {
        storage_unlock_internal();
        return STATUS_ERR_PARAM;
    }

    CHAR path_c[STORAGE_PATH_BUF_LEN] = {0};
    CHAR tmp_c[STORAGE_PATH_BUF_LEN]  = {0};
    if (build_slot_filepath(slot_e, p_filename_c, "", path_c, sizeof(path_c)) < STATUS_OK ||
        build_slot_filepath(slot_e, p_filename_c, ".tmp", tmp_c, sizeof(tmp_c)) < STATUS_OK)
    {
        storage_unlock_internal();
        return STATUS_ERR_PARAM;
    }

    size_t current_total = 0;
    size_t existing_size = 0;
    (void)STORAGE_get_slot_bundle_size(slot_e, &current_total);
    (void)get_file_size_if_exists(path_c, &existing_size);

    size_t projected_total = (current_total - existing_size) + len;
    if (projected_total > STORAGE_MAX_BUNDLE_BYTES)
    {
        storage_unlock_internal();
        ESP_LOGE(LOG_TAG, "Bundle size %u exceeds 64 KB limit.", (unsigned)projected_total);
        return STATUS_ERR_PARAM;
    }

    if (ensure_directory_exists(slot_dirs_c[slot_e]) < STATUS_OK)
    {
        storage_unlock_internal();
        return STATUS_ERR;
    }

    STATUS_E status_e = write_atomic_file(path_c, tmp_c, p_data_u8, len);
    storage_unlock_internal();
    return status_e;
}

STATUS_E STORAGE_clear_slot(STORAGE_SLOT_E slot_e)
{
    storage_lock_internal();

    if (storage_mounted_b != TRUE || slot_e < 0 || slot_e >= NUM_STORAGE_SLOTS)
    {
        storage_unlock_internal();
        return STATUS_ERR_PARAM;
    }

    if (slot_e == STORAGE_SLOT_STAGING)
    {
        staging_active_b       = FALSE;
        staging_expected_bytes = 0u;
    }

    if (ensure_directory_exists(slot_dirs_c[slot_e]) < STATUS_OK)
    {
        storage_unlock_internal();
        return STATUS_ERR;
    }

    for (INT32 idx_i32 = 0; idx_i32 < NUM_BUNDLE_FILES; idx_i32++)
    {
        CHAR path_c[STORAGE_PATH_BUF_LEN] = {0};
        if (build_slot_filepath(slot_e, bundle_filenames_c[idx_i32], "", path_c, sizeof(path_c)) >= STATUS_OK)
        {
            (void)unlink(path_c);
        }
    }
    unlink_slot_tmp_files(slot_e);

    storage_unlock_internal();
    return STATUS_OK;
}

STATUS_E STORAGE_staging_begin(size_t declared_total_bytes)
{
    storage_lock_internal();

    staging_active_b       = FALSE;
    staging_expected_bytes = 0u;

    if (declared_total_bytes == 0u || declared_total_bytes > STORAGE_MAX_BUNDLE_BYTES)
    {
        storage_unlock_internal();
        return STATUS_ERR_PARAM;
    }

    STATUS_E status_e = STORAGE_clear_slot(STORAGE_SLOT_STAGING);
    if (status_e >= STATUS_OK)
    {
        staging_active_b       = TRUE;
        staging_expected_bytes = declared_total_bytes;
    }

    storage_unlock_internal();
    return status_e;
}

STATUS_E STORAGE_staging_write_chunk(
    const CHAR* p_filename_c,
    size_t offset,
    const UINT8* p_data_u8,
    size_t len
)
{
    storage_lock_internal();

    if (storage_mounted_b != TRUE || staging_active_b != TRUE)
    {
        storage_unlock_internal();
        return STATUS_ERR;
    }
    if ((len > 0u && p_data_u8 == NULL) ||
        offset > staging_expected_bytes ||
        len > (staging_expected_bytes - offset))
    {
        storage_unlock_internal();
        return STATUS_ERR_PARAM;
    }

    CHAR path_c[STORAGE_PATH_BUF_LEN] = {0};
    if (build_slot_filepath(STORAGE_SLOT_STAGING, p_filename_c, "", path_c, sizeof(path_c)) < STATUS_OK)
    {
        storage_unlock_internal();
        return STATUS_ERR_PARAM;
    }

    size_t staging_total = 0;
    size_t existing_file_size = 0;
    (void)STORAGE_get_slot_bundle_size(STORAGE_SLOT_STAGING, &staging_total);
    BOOL exists_b = get_file_size_if_exists(path_c, &existing_file_size);

    if (offset > 0u && (exists_b == FALSE || offset > existing_file_size))
    {
        storage_unlock_internal();
        return STATUS_ERR_PARAM;
    }

    size_t new_file_size = (offset == 0u)
        ? len
        : ((offset + len > existing_file_size) ? (offset + len) : existing_file_size);

    size_t other_files_bytes = (exists_b == TRUE) ? (staging_total - existing_file_size) : staging_total;
    if ((other_files_bytes + new_file_size) > staging_expected_bytes)
    {
        storage_unlock_internal();
        return STATUS_ERR_PARAM;
    }

    FILE* p_file = fopen(path_c, (offset == 0u) ? "wb" : "r+b");
    if (p_file == NULL)
    {
        storage_unlock_internal();
        return STATUS_ERR;
    }

    if (offset > 0u && fseek(p_file, (long)offset, SEEK_SET) != 0)
    {
        (void)fclose(p_file);
        storage_unlock_internal();
        return STATUS_ERR;
    }

    size_t written = (len > 0u) ? fwrite(p_data_u8, 1u, len, p_file) : 0u;
    int flush_rc = fflush(p_file);
    int close_rc = fclose(p_file);

    storage_unlock_internal();

    if (written != len || flush_rc != 0 || close_rc != 0)
    {
        return STATUS_ERR;
    }

    return STATUS_OK;
}

STATUS_E STORAGE_commit_staging_to_current(void)
{
    storage_lock_internal();

    if (storage_mounted_b != TRUE || staging_active_b != TRUE)
    {
        storage_unlock_internal();
        return STATUS_ERR;
    }

    size_t staged_total = 0;
    if (STORAGE_slot_has_entry(STORAGE_SLOT_STAGING) == FALSE ||
        STORAGE_get_slot_bundle_size(STORAGE_SLOT_STAGING, &staged_total) < STATUS_OK ||
        staged_total != staging_expected_bytes)
    {
        storage_unlock_internal();
        return STATUS_ERR;
    }

    if (ensure_directory_exists(slot_dirs_c[STORAGE_SLOT_CURRENT]) < STATUS_OK)
    {
        storage_unlock_internal();
        return STATUS_ERR;
    }

    unlink_slot_tmp_files(STORAGE_SLOT_CURRENT);

    BOOL present_b[NUM_BUNDLE_FILES] = { FALSE, FALSE, FALSE };
    for (INT32 idx_i32 = 0; idx_i32 < NUM_BUNDLE_FILES; idx_i32++)
    {
        CHAR staging_path_c[STORAGE_PATH_BUF_LEN] = {0};
        if (build_slot_filepath(STORAGE_SLOT_STAGING, bundle_filenames_c[idx_i32], "", staging_path_c, sizeof(staging_path_c)) < STATUS_OK)
        {
            storage_unlock_internal();
            return STATUS_ERR;
        }
        present_b[idx_i32] = get_file_size_if_exists(staging_path_c, NULL);
    }

    if (present_b[ENTRY_BUNDLE_FILE_IDX] != TRUE)
    {
        storage_unlock_internal();
        return STATUS_ERR;
    }

    CHAR staging_entry_c[STORAGE_PATH_BUF_LEN] = {0};
    CHAR current_entry_c[STORAGE_PATH_BUF_LEN] = {0};
    if (build_slot_filepath(
            STORAGE_SLOT_STAGING,
            bundle_filenames_c[ENTRY_BUNDLE_FILE_IDX],
            "",
            staging_entry_c,
            sizeof(staging_entry_c)
        ) < STATUS_OK ||
        build_slot_filepath(
            STORAGE_SLOT_CURRENT,
            bundle_filenames_c[ENTRY_BUNDLE_FILE_IDX],
            "",
            current_entry_c,
            sizeof(current_entry_c)
        ) < STATUS_OK)
    {
        storage_unlock_internal();
        return STATUS_ERR;
    }

    /* Unlink current clock.luau first so power loss mid-commit never leaves a bootable entry paired with mixed siblings. */
    (void)unlink(current_entry_c);

    for (INT32 idx_i32 = 0; idx_i32 < NUM_BUNDLE_FILES; idx_i32++)
    {
        if (idx_i32 != ENTRY_BUNDLE_FILE_IDX && present_b[idx_i32] == FALSE)
        {
            CHAR current_path_c[STORAGE_PATH_BUF_LEN] = {0};
            if (build_slot_filepath(STORAGE_SLOT_CURRENT, bundle_filenames_c[idx_i32], "", current_path_c, sizeof(current_path_c)) >= STATUS_OK)
            {
                (void)unlink(current_path_c);
            }
        }
    }

    for (INT32 idx_i32 = 0; idx_i32 < NUM_BUNDLE_FILES; idx_i32++)
    {
        if (idx_i32 == ENTRY_BUNDLE_FILE_IDX || present_b[idx_i32] == FALSE)
        {
            continue;
        }

        CHAR staging_path_c[STORAGE_PATH_BUF_LEN] = {0};
        CHAR current_path_c[STORAGE_PATH_BUF_LEN] = {0};
        (void)build_slot_filepath(STORAGE_SLOT_STAGING, bundle_filenames_c[idx_i32], "", staging_path_c, sizeof(staging_path_c));
        (void)build_slot_filepath(STORAGE_SLOT_CURRENT, bundle_filenames_c[idx_i32], "", current_path_c, sizeof(current_path_c));

        if (rename(staging_path_c, current_path_c) != 0)
        {
            ESP_LOGE(LOG_TAG, "Commit rename '%s' -> '%s' failed (errno=%d).", staging_path_c, current_path_c, errno);
            (void)STORAGE_clear_slot(STORAGE_SLOT_STAGING);
            storage_unlock_internal();
            return STATUS_ERR;
        }
    }

    if (rename(staging_entry_c, current_entry_c) != 0)
    {
        ESP_LOGE(LOG_TAG, "Commit entry rename '%s' -> '%s' failed (errno=%d).", staging_entry_c, current_entry_c, errno);
        (void)STORAGE_clear_slot(STORAGE_SLOT_STAGING);
        storage_unlock_internal();
        return STATUS_ERR;
    }

    staging_active_b       = FALSE;
    staging_expected_bytes = 0u;
    unlink_slot_tmp_files(STORAGE_SLOT_STAGING);

    storage_unlock_internal();
    return STATUS_OK;
}

STATUS_E STORAGE_promote_current_to_last_good(void)
{
    storage_lock_internal();
    STATUS_E status_e = copy_slot_to_slot(STORAGE_SLOT_CURRENT, STORAGE_SLOT_LAST_GOOD);
    storage_unlock_internal();
    return status_e;
}

STATUS_E STORAGE_rollback_last_good_to_current(void)
{
    storage_lock_internal();
    STATUS_E status_e = STATUS_OK;
    if (STORAGE_slot_has_entry(STORAGE_SLOT_LAST_GOOD) == TRUE)
    {
        status_e = copy_slot_to_slot(STORAGE_SLOT_LAST_GOOD, STORAGE_SLOT_CURRENT);
    }
    else
    {
        status_e = STORAGE_clear_slot(STORAGE_SLOT_CURRENT);
    }
    storage_unlock_internal();
    return status_e;
}

STATUS_E STORAGE_load_settings_json(CHAR** pp_json_c, size_t* p_len)
{
    storage_lock_internal();
    STATUS_E status_e = read_bounded_file_cstr(STORAGE_SETTINGS_PATH, STORAGE_MAX_SETTINGS_BYTES, STATUS_NO_CHANGE, pp_json_c, p_len);
    storage_unlock_internal();
    return status_e;
}

STATUS_E STORAGE_save_settings_json(const CHAR* p_json_c, size_t len)
{
    if (p_json_c == NULL)
    {
        return STATUS_NULL_PTR;
    }

    storage_lock_internal();

    if (storage_mounted_b != TRUE || len > STORAGE_MAX_SETTINGS_BYTES)
    {
        storage_unlock_internal();
        return STATUS_ERR_PARAM;
    }

    if (existing_file_matches_bytes(STORAGE_SETTINGS_PATH, (const UINT8*)p_json_c, len) == TRUE)
    {
        storage_unlock_internal();
        return STATUS_NO_CHANGE;
    }

    STATUS_E status_e = write_atomic_file(STORAGE_SETTINGS_PATH, STORAGE_SETTINGS_TMP_PATH, (const UINT8*)p_json_c, len);
    storage_unlock_internal();
    return status_e;
}
