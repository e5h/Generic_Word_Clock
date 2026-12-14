/*==============================================================================
 *==============================================================================
 * NAME:
 *      luau_runtime.cpp
 *
 * PURPOSE:
 *      Embedded Luau VM runtime implementing the shared v1 hardware contract,
 *      192 KB bounded heap allocator, 50 ms execution watchdog, deterministic
 *      bundle require, LittleFS A/B promotion/rollback, and ROM fallback.
 *
 * DEPENDENCIES:
 *      luau_runtime.h
 *      fallback_clock_rom.h
 *      indicator.h
 *      rgb_rmt.h
 *      storage.h
 *      cJSON.h
 *      Luau (lua.h, lualib.h, Luau/Parser.h, Luau/BytecodeBuilder.h, Luau/Compiler.h)
 *
 *==============================================================================
 * (C) Andrew Bright 2026, github.com/e5h
 *==============================================================================
 *=============================================================================*/

/*=============================================================================*/
/*][ Include Files ][==========================================================*/
/*=============================================================================*/

#include "luau_runtime.h"

#include <exception>
#include <math.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <string>

#include "cJSON.h"
#include "esp_heap_caps.h"
#include "esp_timer.h"

#include "fallback_clock_rom.h"
#include "indicator.h"
#include "rgb_rmt.h"
#include "storage.h"

#include "Luau/Allocator.h"
#include "Luau/BytecodeBuilder.h"
#include "Luau/Common.h"
#include "Luau/Compiler.h"
#include "Luau/Parser.h"
#include "Luau/StringUtils.h"
#include "lua.h"
#include "lualib.h"

LUAU_FASTINT(LuauRecursionLimit)

/*=============================================================================*/
/*][ LOCAL : Constants and Types ][============================================*/
/*=============================================================================*/

#define LOG_TAG                         "luau_rt"
#define LUAU_GC_GOAL_PCT                (125)
#define LUAU_GC_STEPMUL_PCT             (400)
#define LUAU_GC_STEP_KB                 (4)
#define LUAU_JSON_MAX_DEPTH             (16)
#define LUAU_PROMOTED_FAULT_THRESHOLD   (3u)
#define LUAU_AST_RECURSION_LIMIT        (24)
#define LUAU_COMPILE_HEAP_HEADROOM_BYTES (98304u)
#define LUAU_WATCHDOG_MAX_SLICE_US      (4000LL)
#define LUAU_WATCHDOG_WALL_BACKSTOP_US  (500000LL)
#define LUAU_WATCHDOG_MAX_IO_EXTEND_US  (300000LL)

namespace {

enum LuauSlotKind {
    LUAU_SLOT_UNINITIALIZED = 0,
    LUAU_SLOT_CURRENT       = 1,
    LUAU_SLOT_LAST_GOOD     = 2,
    LUAU_SLOT_ROM_FALLBACK  = 3,
};

struct LuauHeapTracker {
    size_t live_bytes;
    size_t peak_bytes;
    size_t limit_bytes;
};

struct LuauHandlerRefs {
    int on_init_ref;
    int on_tick_ref;
    int on_render_ref;
    int on_button_ref;
    int on_ambient_ref;
    int on_net_state_ref;
    int on_http_ref;
};

struct LuauVmContext {
    lua_State*          p_root_L;
    lua_State*          p_app_L;
    int                 app_thread_ref;
    int                 loaded_modules_ref;
    int                 loading_modules_ref;
    LuauHandlerRefs     handlers_s;
    LuauHeapTracker     heap_s;

    INT64               watchdog_accum_us_i64;
    INT64               watchdog_last_us_i64;
    INT64               watchdog_io_extend_us_i64;
    INT64               deadline_us_i64;
    UINT32              watchdog_io_pause_depth_u32;
    BOOL                watchdog_tripped_b;

    void*               p_pending_free;
    cJSON*              p_pending_cjson;

    CHAR*               p_layout_bc_c;
    size_t              layout_bc_len;
    CHAR*               p_schema_bc_c;
    size_t              schema_bc_len;

    LuauSlotKind        active_slot_e;
    BOOL                pending_promotion_b;
    BOOL                saw_clean_tick_b;
    BOOL                saw_clean_render_b;
    UINT8               consecutive_faults_u8;
    BOOL                in_recovery_b;
};

struct BootThunkCtx {
    const CHAR* p_chunk_name_c;
    CHAR*       p_bc_c;
    size_t      bc_len;
};

struct TickThunkCtx {
    const CLOCK_DATETIME_T* p_now_s;
};

struct RenderThunkCtx {
    FLOAT32 dt_sec_f32;
    BOOL    wants_frames_b;
};

struct ButtonThunkCtx {
    const CHAR* p_button_c;
    const CHAR* p_action_c;
};

struct AmbientThunkCtx {
    UINT8 brightness_pct_u8;
};

struct NetStateThunkCtx {
    const CLOCK_NET_STATE_T* p_state_s;
};

struct HttpThunkCtx {
    CLOCK_APP_HTTP_REQ_T*   p_req_s;
    const CHAR*             p_method_c;
    const CHAR*             p_path_c;
    const CHAR*             p_body_c;
    size_t                  body_len;
    BOOL                    invalid_return_b;
    BOOL                    malloc_failed_b;
};

/*=============================================================================*/
/*][ LOCAL : Variables ][======================================================*/
/*=============================================================================*/

static LuauVmContext    vm_s = {
    nullptr,
    nullptr,
    LUA_NOREF,
    LUA_NOREF,
    LUA_NOREF,
    { LUA_NOREF, LUA_NOREF, LUA_NOREF, LUA_NOREF, LUA_NOREF, LUA_NOREF, LUA_NOREF },
    { 0u, 0u, LUAU_HEAP_LIMIT_BYTES },
    0LL,
    0LL,
    0LL,
    0LL,
    0u,
    FALSE,
    nullptr,
    nullptr,
    nullptr,
    0u,
    nullptr,
    0u,
    LUAU_SLOT_UNINITIALIZED,
    FALSE,
    FALSE,
    FALSE,
    0u,
    FALSE,
};

static portMUX_TYPE     diag_spinlock_s = portMUX_INITIALIZER_UNLOCKED;
static LuauSlotKind     published_slot_e = LUAU_SLOT_UNINITIALIZED;
static size_t           published_live_bytes = 0u;
static size_t           published_peak_bytes = 0u;

static CHAR             recent_logs_c[LUAU_RECENT_LOG_LINES][LUAU_RECENT_LOG_LINE_BYTES] = {{0}};
static UINT32           recent_log_head_u32 = 0u;
static UINT32           recent_log_count_u32 = 0u;

/*=============================================================================*/
/*][ LOCAL : Forward Declarations ][===========================================*/
/*=============================================================================*/

static STATUS_E boot_slot_kind(LuauSlotKind slot_kind_e);
static STATUS_E load_best_available_program(BOOL rollback_first_b);
static void     recover_from_runtime_fault(const CHAR* p_phase_c, BOOL* p_out_recovered_b);

/*=============================================================================*/
/*][ LOCAL : Diagnostic Ring & Helpers ][======================================*/
/*=============================================================================*/

static const CHAR* slot_kind_to_name(LuauSlotKind slot_e)
{
    switch (slot_e)
    {
        case LUAU_SLOT_CURRENT:         return "app_current";
        case LUAU_SLOT_LAST_GOOD:       return "app_last_good";
        case LUAU_SLOT_ROM_FALLBACK:    return "rom_fallback";
        default:                        return "uninitialized";
    }
}

static void publish_diag_state(void)
{
    portENTER_CRITICAL(&diag_spinlock_s);
    published_slot_e     = vm_s.active_slot_e;
    published_live_bytes = vm_s.heap_s.live_bytes;
    published_peak_bytes = vm_s.heap_s.peak_bytes;
    portEXIT_CRITICAL(&diag_spinlock_s);
}

static void append_recent_log_line(const CHAR* p_level_c, const CHAR* p_msg_c)
{
    const CHAR* p_safe_level_c = (p_level_c != nullptr) ? p_level_c : "info";
    const CHAR* p_safe_msg_c   = (p_msg_c != nullptr) ? p_msg_c : "";
    const CHAR* p_slot_name_c  = slot_kind_to_name(vm_s.active_slot_e);

    CHAR formatted_c[LUAU_RECENT_LOG_LINE_BYTES] = {0};
    (void)snprintf(
        formatted_c,
        sizeof(formatted_c),
        "[%s:%s] %s",
        p_slot_name_c,
        p_safe_level_c,
        p_safe_msg_c
    );

    for (size_t idx = 0u; formatted_c[idx] != '\0'; idx++)
    {
        if (formatted_c[idx] == '\r' || formatted_c[idx] == '\n')
        {
            formatted_c[idx] = ' ';
        }
    }

    portENTER_CRITICAL(&diag_spinlock_s);
    memcpy(recent_logs_c[recent_log_head_u32], formatted_c, sizeof(formatted_c));
    recent_log_head_u32 = (recent_log_head_u32 + 1u) % LUAU_RECENT_LOG_LINES;
    if (recent_log_count_u32 < LUAU_RECENT_LOG_LINES)
    {
        recent_log_count_u32++;
    }
    portEXIT_CRITICAL(&diag_spinlock_s);

    CLOCK_ENGINE_console_push("luau", p_safe_level_c, p_slot_name_c, p_safe_msg_c);
}

static void log_luau_error_fmt(const CHAR* p_fmt_c, ...)
{
    CHAR buf_c[CLOCK_CONSOLE_MSG_BYTES] = {0};
    va_list args;
    va_start(args, p_fmt_c);
    (void)vsnprintf(buf_c, sizeof(buf_c), p_fmt_c, args);
    va_end(args);

    ESP_LOGE(LOG_TAG, "%s", buf_c);
    append_recent_log_line("error", buf_c);
}

static int clamp_int(int val, int lo, int hi)
{
    if (val < lo)
    {
        return lo;
    }
    if (val > hi)
    {
        return hi;
    }
    return val;
}

static void cleanup_pending_c_allocs(void)
{
    if (vm_s.p_pending_free != nullptr)
    {
        free(vm_s.p_pending_free);
        vm_s.p_pending_free = nullptr;
    }
    if (vm_s.p_pending_cjson != nullptr)
    {
        cJSON_Delete(vm_s.p_pending_cjson);
        vm_s.p_pending_cjson = nullptr;
    }
}

static void free_precompiled_module_bytecodes(void)
{
    if (vm_s.p_layout_bc_c != nullptr)
    {
        free(vm_s.p_layout_bc_c);
        vm_s.p_layout_bc_c = nullptr;
    }
    vm_s.layout_bc_len = 0u;

    if (vm_s.p_schema_bc_c != nullptr)
    {
        free(vm_s.p_schema_bc_c);
        vm_s.p_schema_bc_c = nullptr;
    }
    vm_s.schema_bc_len = 0u;
}

/*=============================================================================*/
/*][ LOCAL : Bounded Memory Allocator & 50 ms Watchdog ][======================*/
/*=============================================================================*/

static void* bounded_luau_alloc(void* ud, void* ptr, size_t osize, size_t nsize)
{
    LuauHeapTracker* p_heap = static_cast<LuauHeapTracker*>(ud);

    if (nsize == 0u)
    {
        if (ptr != nullptr)
        {
            if (p_heap->live_bytes >= osize)
            {
                p_heap->live_bytes -= osize;
            }
            else
            {
                p_heap->live_bytes = 0u;
            }
            free(ptr);
        }
        return nullptr;
    }

    size_t old_bytes = (ptr != nullptr) ? osize : 0u;
    if (nsize > old_bytes)
    {
        size_t grow_bytes = nsize - old_bytes;
        if (grow_bytes > (p_heap->limit_bytes - p_heap->live_bytes))
        {
            return nullptr;
        }
    }

    void* p_new = realloc(ptr, nsize);
    if (p_new == nullptr)
    {
        return nullptr;
    }

    p_heap->live_bytes = (p_heap->live_bytes - old_bytes) + nsize;
    if (p_heap->live_bytes > p_heap->peak_bytes)
    {
        p_heap->peak_bytes = p_heap->live_bytes;
    }

    return p_new;
}

static void luau_interrupt_callback(lua_State* L, int gc)
{
    if (gc >= 0)
    {
        return;
    }

    LuauVmContext* p_ctx = static_cast<LuauVmContext*>(lua_callbacks(L)->userdata);
    if (p_ctx != nullptr && p_ctx->deadline_us_i64 > 0LL)
    {
        INT64 now_us_i64 = esp_timer_get_time();
        if (p_ctx->watchdog_io_pause_depth_u32 == 0u)
        {
            INT64 slice_us_i64 = now_us_i64 - p_ctx->watchdog_last_us_i64;
            if (slice_us_i64 > LUAU_WATCHDOG_MAX_SLICE_US)
            {
                slice_us_i64 = LUAU_WATCHDOG_MAX_SLICE_US;
            }
            if (slice_us_i64 > 0LL)
            {
                p_ctx->watchdog_accum_us_i64 += slice_us_i64;
            }
        }
        p_ctx->watchdog_last_us_i64 = now_us_i64;

        if (p_ctx->watchdog_tripped_b == TRUE ||
            p_ctx->watchdog_accum_us_i64 > LUAU_WATCHDOG_TIMEOUT_US ||
            now_us_i64 > p_ctx->deadline_us_i64)
        {
            p_ctx->watchdog_tripped_b = TRUE;
            luaL_error(L, "watchdog timeout (>50ms)");
        }
    }
}

struct ScopedWatchdogIoPause {
    INT64 start_us_i64;
    BOOL  active_b;

    ScopedWatchdogIoPause()
        : start_us_i64(0LL)
        , active_b(FALSE)
    {
        if (vm_s.deadline_us_i64 > 0LL)
        {
            if (vm_s.watchdog_io_pause_depth_u32 == 0u)
            {
                start_us_i64 = esp_timer_get_time();
                INT64 pre_slice_us_i64 = start_us_i64 - vm_s.watchdog_last_us_i64;
                if (pre_slice_us_i64 < 0LL)
                {
                    pre_slice_us_i64 = 0LL;
                }
                else if (pre_slice_us_i64 > LUAU_WATCHDOG_MAX_SLICE_US)
                {
                    pre_slice_us_i64 = LUAU_WATCHDOG_MAX_SLICE_US;
                }
                vm_s.watchdog_accum_us_i64 += pre_slice_us_i64;
                vm_s.watchdog_last_us_i64   = start_us_i64;
            }
            vm_s.watchdog_io_pause_depth_u32++;
            active_b = TRUE;
        }
    }

    ~ScopedWatchdogIoPause()
    {
        if (active_b == TRUE && vm_s.watchdog_io_pause_depth_u32 > 0u)
        {
            vm_s.watchdog_io_pause_depth_u32--;
            if (vm_s.watchdog_io_pause_depth_u32 == 0u && vm_s.deadline_us_i64 > 0LL)
            {
                INT64 now_us_i64        = esp_timer_get_time();
                INT64 elapsed_us_i64    = now_us_i64 - start_us_i64;
                INT64 rem_extend_us_i64 = LUAU_WATCHDOG_MAX_IO_EXTEND_US - vm_s.watchdog_io_extend_us_i64;
                if (elapsed_us_i64 > 0LL && rem_extend_us_i64 > 0LL)
                {
                    INT64 extend_us_i64 = (elapsed_us_i64 < rem_extend_us_i64)
                        ? elapsed_us_i64
                        : rem_extend_us_i64;
                    vm_s.watchdog_io_extend_us_i64 += extend_us_i64;
                    vm_s.deadline_us_i64           += extend_us_i64;
                }
                vm_s.watchdog_last_us_i64 = now_us_i64;
            }
        }
    }
};

/*=============================================================================*/
/*][ LOCAL : Sandboxed Module Env & Zero-Copy Compiler ][======================*/
/*=============================================================================*/

static void push_fresh_sandboxed_env(lua_State* L)
{
    lua_createtable(L, 0, 0);

    lua_createtable(L, 0, 2);
    lua_pushvalue(vm_s.p_root_L, LUA_GLOBALSINDEX);
    if (vm_s.p_root_L != L)
    {
        lua_xmove(vm_s.p_root_L, L, 1);
    }
    lua_setfield(L, -2, "__index");
    lua_pushliteral(L, "locked");
    lua_setfield(L, -2, "__metatable");
    lua_setreadonly(L, -1, 1);

    lua_setmetatable(L, -2);
    lua_setsafeenv(L, -1, 1);
}

static STATUS_E read_bundle_file_protecting_largest_block(
    STORAGE_SLOT_E slot_e,
    const CHAR* p_filename_c,
    CHAR** pp_out_buf_c,
    size_t* p_out_len
)
{
    if (pp_out_buf_c == nullptr)
    {
        return STATUS_NULL_PTR;
    }
    *pp_out_buf_c = nullptr;
    if (p_out_len != nullptr)
    {
        *p_out_len = 0u;
    }

    STORAGE_lock();

    size_t   file_size = 0u;
    STATUS_E sz_e      = STORAGE_get_bundle_file_size(slot_e, p_filename_c, &file_size);
    if (sz_e < STATUS_OK || file_size > STORAGE_MAX_BUNDLE_BYTES)
    {
        STORAGE_unlock();
        return (sz_e == STATUS_NO_CHANGE) ? STATUS_ERR : sz_e;
    }

    const size_t min_alloc   = file_size + 1u;
    size_t       alloc_bytes = min_alloc;
    const size_t free_heap   = heap_caps_get_free_size(MALLOC_CAP_8BIT);
    const size_t largest_blk = heap_caps_get_largest_free_block(MALLOC_CAP_8BIT);

    if (largest_blk > min_alloc && free_heap > (min_alloc + LUAU_COMPILE_HEAP_HEADROOM_BYTES))
    {
        size_t target_hold = (file_size * 2u) + 4096u;
        if (target_hold > STORAGE_MAX_BUNDLE_BYTES)
        {
            target_hold = STORAGE_MAX_BUNDLE_BYTES;
        }

        size_t affordable_hold = free_heap - LUAU_COMPILE_HEAP_HEADROOM_BYTES;
        size_t hold_bytes      = largest_blk;
        if (hold_bytes > target_hold)
        {
            hold_bytes = target_hold;
        }
        if (hold_bytes > affordable_hold)
        {
            hold_bytes = affordable_hold;
        }
        if (hold_bytes > min_alloc)
        {
            /* Reserve the contiguous block up front so streaming compiler pages cannot
             * pin its tail sliver before finalizeFunctionsToMalloc claims it back. */
            alloc_bytes = hold_bytes;
        }
    }

    CHAR* p_buf_c = static_cast<CHAR*>(malloc(alloc_bytes));
    while (p_buf_c == nullptr && alloc_bytes > min_alloc)
    {
        if ((alloc_bytes - min_alloc) > 64u)
        {
            alloc_bytes -= 64u;
        }
        else
        {
            alloc_bytes = min_alloc;
        }
        p_buf_c = static_cast<CHAR*>(malloc(alloc_bytes));
    }

    if (p_buf_c == nullptr)
    {
        STORAGE_unlock();
        return STATUS_ERR;
    }

    if (file_size > 0u)
    {
        size_t   read_len   = 0u;
        size_t   total_size = 0u;
        STATUS_E rd_e       = STORAGE_read_bundle_file_slice(
            slot_e,
            p_filename_c,
            0u,
            reinterpret_cast<UINT8*>(p_buf_c),
            file_size,
            &read_len,
            &total_size
        );
        if (rd_e < STATUS_OK || read_len != file_size || total_size != file_size)
        {
            free(p_buf_c);
            STORAGE_unlock();
            return STATUS_ERR;
        }
    }

    STORAGE_unlock();

    p_buf_c[file_size] = '\0';
    *pp_out_buf_c      = p_buf_c;
    if (p_out_len != nullptr)
    {
        *p_out_len = file_size;
    }
    return STATUS_OK;
}

static void release_owned_heap_source(CHAR** pp_owned_heap_src_c, const CHAR** pp_src_c)
{
    if (pp_owned_heap_src_c != nullptr && *pp_owned_heap_src_c != nullptr)
    {
        free(*pp_owned_heap_src_c);
        *pp_owned_heap_src_c = nullptr;
    }
    if (pp_src_c != nullptr)
    {
        *pp_src_c = nullptr;
    }
}

static BOOL compile_source_to_c_bytecode(
    const CHAR* p_name_c,
    const CHAR* p_src_c,
    size_t src_len,
    CHAR** pp_owned_heap_src_c,
    CHAR** pp_out_bc_c,
    size_t* p_out_bc_len
)
{
    (void)p_name_c;
    *pp_out_bc_c  = nullptr;
    *p_out_bc_len = 0u;

    try
    {
        Luau::CompileOptions opts = {};
        opts.optimizationLevel      = 0;
        opts.debugLevel             = 1;
        opts.typeInfoLevel          = 0;
        opts.coverageLevel          = 0;
        opts.deferFinalizeFunctions = true;

        {
            Luau::BytecodeBuilder bcb;
            std::string           error_bc;
            bool                  has_error_bc_b = false;
            {
                const size_t initial_name_buckets =
                    (src_len > 16384u) ? 1024u : ((src_len > 4096u) ? 512u : 256u);
                Luau::Allocator    nameAllocator;
                Luau::AstNameTable names(nameAllocator, initial_name_buckets);
                {
                    Luau::Allocator    astAllocator;
                    Luau::ParseOptions parse_opts;
                    parse_opts.discardTypeAnnotations    = true;
                    parse_opts.perFunctionBodyAllocators = true;
                    parse_opts.stringDataAllocator       = &nameAllocator;

                    std::string parse_err;
                    bool        clean_parse_b = false;
                    try
                    {
                        clean_parse_b = Luau::compileStreamingOrThrow(
                            bcb,
                            p_src_c,
                            src_len,
                            names,
                            astAllocator,
                            opts,
                            parse_opts,
                            parse_err
                        );
                    }
                    catch (Luau::CompileError& err)
                    {
                        release_owned_heap_source(pp_owned_heap_src_c, &p_src_c);
                        bcb.clearStrings();
                        std::string error = Luau::format(":%d: %s", err.getLocation().begin.line + 1, err.what());
                        error_bc          = Luau::BytecodeBuilder::getError(error);
                        has_error_bc_b    = true;
                        clean_parse_b     = true;
                    }

                    if (!clean_parse_b)
                    {
                        release_owned_heap_source(pp_owned_heap_src_c, &p_src_c);
                        bcb.clearStrings();
                        error_bc       = Luau::BytecodeBuilder::getError(parse_err);
                        has_error_bc_b = true;
                    }
                }

                if (!has_error_bc_b)
                {
                    /* Hold *pp_owned_heap_src_c across finalizeHeader() so bcb's ~3.8 KB
                     * string-table header lands outside the protected contiguous block. */
                    bcb.finalizeHeader();
                }
            }

            release_owned_heap_source(pp_owned_heap_src_c, &p_src_c);

            if (has_error_bc_b)
            {
                if (error_bc.empty())
                {
                    return FALSE;
                }

                CHAR* p_copy_c = static_cast<CHAR*>(malloc(error_bc.size()));
                if (p_copy_c == nullptr)
                {
                    return FALSE;
                }

                memcpy(p_copy_c, error_bc.data(), error_bc.size());
                *pp_out_bc_c  = p_copy_c;
                *p_out_bc_len = error_bc.size();
            }
            else
            {
                CHAR*  p_bc_c = nullptr;
                size_t bc_len = 0u;
                if (!bcb.finalizeFunctionsToMalloc(&p_bc_c, &bc_len) || p_bc_c == nullptr || bc_len == 0u)
                {
                    if (p_bc_c != nullptr)
                    {
                        free(p_bc_c);
                    }
                    return FALSE;
                }

                *pp_out_bc_c  = p_bc_c;
                *p_out_bc_len = bc_len;
            }
        }

        return TRUE;
    }
    catch (const std::exception& err)
    {
        release_owned_heap_source(pp_owned_heap_src_c, &p_src_c);
        log_luau_error_fmt("Luau compiler exception (OOM): %s", err.what());
        return FALSE;
    }
    catch (...)
    {
        release_owned_heap_source(pp_owned_heap_src_c, &p_src_c);
        log_luau_error_fmt("Luau compiler exception (OOM).");
        return FALSE;
    }
}

static int load_bytecode_into_sandbox(
    lua_State* L,
    const CHAR* p_chunk_name_c,
    const CHAR* p_bc_c,
    size_t bc_len
)
{
    push_fresh_sandboxed_env(L);
    int env_idx = lua_absindex(L, -1);

    int load_rc = luau_load(L, p_chunk_name_c, p_bc_c, bc_len, env_idx);
    lua_remove(L, env_idx);
    return load_rc;
}

/*=============================================================================*/
/*][ LOCAL : Deterministic Bundle require() ][=================================*/
/*=============================================================================*/

static int host_require(lua_State* L)
{
    cleanup_pending_c_allocs();

    const CHAR* p_mod_c = luaL_checkstring(L, 1);

    const CHAR* p_filename_c = nullptr;
    const CHAR* p_chunk_c    = nullptr;
    BOOL        is_layout_b  = FALSE;
    if (strcmp(p_mod_c, "layout") == 0)
    {
        p_filename_c = "layout.luau";
        p_chunk_c    = "@layout.luau";
        is_layout_b  = TRUE;
    }
    else if (strcmp(p_mod_c, "settings_schema") == 0)
    {
        p_filename_c = "settings_schema.luau";
        p_chunk_c    = "@settings_schema.luau";
        is_layout_b  = FALSE;
    }
    else
    {
        luaL_argerror(L, 1, "only 'layout' and 'settings_schema' modules are permitted");
    }

    if (vm_s.active_slot_e != LUAU_SLOT_CURRENT && vm_s.active_slot_e != LUAU_SLOT_LAST_GOOD)
    {
        luaL_error(L, "module '%s' is not available in '%s'", p_mod_c, slot_kind_to_name(vm_s.active_slot_e));
    }

    /* Check _LOADED cache first. */
    lua_getref(L, vm_s.loaded_modules_ref);
    int loaded_tbl_idx = lua_absindex(L, -1);
    lua_rawgetfield(L, loaded_tbl_idx, p_mod_c);
    if (!lua_isnil(L, -1))
    {
        lua_remove(L, loaded_tbl_idx);
        return 1;
    }
    lua_pop(L, 1);

    /* Check circular require guard. */
    lua_getref(L, vm_s.loading_modules_ref);
    int loading_tbl_idx = lua_absindex(L, -1);
    lua_rawgetfield(L, loading_tbl_idx, p_mod_c);
    if (lua_toboolean(L, -1))
    {
        luaL_error(L, "circular require detected for '%s'", p_mod_c);
    }
    lua_pop(L, 1);

    CHAR*   p_bc_c  = nullptr;
    size_t  bc_len  = 0u;
    CHAR**  pp_precompiled_bc = (is_layout_b == TRUE) ? &vm_s.p_layout_bc_c : &vm_s.p_schema_bc_c;
    size_t* p_precompiled_len = (is_layout_b == TRUE) ? &vm_s.layout_bc_len : &vm_s.schema_bc_len;

    if (*pp_precompiled_bc != nullptr)
    {
        p_bc_c             = *pp_precompiled_bc;
        bc_len             = *p_precompiled_len;
        *pp_precompiled_bc = nullptr;
        *p_precompiled_len = 0u;
    }
    else
    {
        STORAGE_SLOT_E storage_slot_e = (vm_s.active_slot_e == LUAU_SLOT_CURRENT)
            ? STORAGE_SLOT_CURRENT
            : STORAGE_SLOT_LAST_GOOD;

        CHAR* p_src_c = nullptr;
        size_t src_len = 0u;
        STATUS_E rd_e = STATUS_ERR;
        BOOL compiled_b = FALSE;
        {
            ScopedWatchdogIoPause io_pause_s;
            rd_e = read_bundle_file_protecting_largest_block(storage_slot_e, p_filename_c, &p_src_c, &src_len);
            if (rd_e >= STATUS_OK && p_src_c != nullptr)
            {
                compiled_b = compile_source_to_c_bytecode(p_filename_c, p_src_c, src_len, &p_src_c, &p_bc_c, &bc_len);
            }
        }
        if (p_src_c != nullptr)
        {
            free(p_src_c);
            p_src_c = nullptr;
        }
        if (rd_e < STATUS_OK)
        {
            luaL_error(L, "failed to read '%s' from '%s'", p_filename_c, slot_kind_to_name(vm_s.active_slot_e));
        }

        if (compiled_b != TRUE || p_bc_c == nullptr)
        {
            if (p_bc_c != nullptr)
            {
                free(p_bc_c);
            }
            luaL_error(L, "out of memory compiling '%s'", p_filename_c);
        }
    }

    vm_s.p_pending_free = p_bc_c;
    int load_rc = load_bytecode_into_sandbox(L, p_chunk_c, p_bc_c, bc_len);
    free(p_bc_c);
    p_bc_c = nullptr;
    vm_s.p_pending_free = nullptr;

    if (load_rc != 0)
    {
        lua_error(L);
    }

    /* Mark module as in-flight only right before executing its closure. */
    lua_pushboolean(L, 1);
    lua_rawsetfield(L, loading_tbl_idx, p_mod_c);

    int call_rc = lua_pcall(L, 0, 1, 0);
    cleanup_pending_c_allocs();

    /* Clear in-flight marker unconditionally on both success and error. */
    lua_pushnil(L);
    lua_rawsetfield(L, loading_tbl_idx, p_mod_c);

    if (call_rc != LUA_OK)
    {
        lua_error(L);
    }

    if (lua_isnil(L, -1))
    {
        luaL_error(L, "module '%s' must return a non-nil value", p_mod_c);
    }

    /* Cache module return value in _LOADED[moduleName]. */
    lua_pushvalue(L, -1);
    lua_rawsetfield(L, loaded_tbl_idx, p_mod_c);

    lua_remove(L, loading_tbl_idx);
    lua_remove(L, loaded_tbl_idx);
    (void)lua_gc(L, LUA_GCCOLLECT, 0);
    return 1;
}

/*=============================================================================*/
/*][ LOCAL : Host Global Bindings — led.* ][===================================*/
/*=============================================================================*/

static int host_led_clear(lua_State* L)
{
    (void)L;
    (void)RGB_LED_clear();
    return 0;
}

static int host_led_set_count(lua_State* L)
{
    int count_i32 = clamp_int(luaL_checkinteger(L, 1), RGB_LED_MIN_COUNT, RGB_LED_MAX_COUNT);
    (void)RGB_LED_set_count((INT32)count_i32);
    return 0;
}

static int host_led_get_count(lua_State* L)
{
    lua_pushinteger(L, (int)RGB_LED_get_count());
    return 1;
}

static int host_led_set_pixel(lua_State* L)
{
    int index_i32 = luaL_checkinteger(L, 1);
    int r_i32     = clamp_int(luaL_checkinteger(L, 2), 0, 255);
    int g_i32     = clamp_int(luaL_checkinteger(L, 3), 0, 255);
    int b_i32     = clamp_int(luaL_checkinteger(L, 4), 0, 255);
    int brt_i32   = clamp_int(luaL_optinteger(L, 5, 100), 0, 100);

    if (index_i32 >= 0 && index_i32 < (int)RGB_LED_get_count())
    {
        (void)RGB_LED_set_pixel_rgb8(
            (INT32)index_i32,
            (UINT8)r_i32,
            (UINT8)g_i32,
            (UINT8)b_i32,
            (UINT8)brt_i32
        );
    }
    return 0;
}

static int host_led_set_global_brightness(lua_State* L)
{
    int pct_i32 = clamp_int(luaL_checkinteger(L, 1), 0, 100);
    (void)RGB_LED_set_global_brightness((UINT8)pct_i32);
    return 0;
}

static int host_led_get_global_brightness(lua_State* L)
{
    lua_pushinteger(L, (int)RGB_LED_get_global_brightness());
    return 1;
}

static int host_led_show(lua_State* L)
{
    (void)L;
    {
        ScopedWatchdogIoPause io_pause_s;
        (void)RGB_LED_TransmitColors();
    }
    return 0;
}

static int host_led_set_indicator(lua_State* L)
{
    const CHAR* p_which_c = luaL_checkstring(L, 1);
    const CHAR* p_mode_c  = luaL_checkstring(L, 2);

    INDICATOR_ID_E id_e = INDICATOR_INTERNET;
    if (strcmp(p_which_c, "internet") == 0)
    {
        id_e = INDICATOR_INTERNET;
    }
    else if (strcmp(p_which_c, "status") == 0)
    {
        id_e = INDICATOR_STATUS;
    }
    else
    {
        luaL_argerror(L, 1, "expected 'internet' or 'status'");
    }

    INDICATOR_MODE_E mode_e = INDICATOR_MODE_OFF;
    if (strcmp(p_mode_c, "off") == 0)
    {
        mode_e = INDICATOR_MODE_OFF;
    }
    else if (strcmp(p_mode_c, "on") == 0)
    {
        mode_e = INDICATOR_MODE_ON;
    }
    else if (strcmp(p_mode_c, "blink_fast") == 0)
    {
        mode_e = INDICATOR_MODE_BLINK_FAST;
    }
    else if (strcmp(p_mode_c, "blink_slow") == 0)
    {
        mode_e = INDICATOR_MODE_BLINK_SLOW;
    }
    else if (strcmp(p_mode_c, "breathe") == 0)
    {
        mode_e = INDICATOR_MODE_BREATHE;
    }
    else
    {
        luaL_argerror(L, 2, "expected 'off', 'on', 'blink_fast', 'blink_slow', or 'breathe'");
    }

    (void)INDICATOR_set_mode(id_e, mode_e);
    return 0;
}

/*=============================================================================*/
/*][ LOCAL : Host Global Bindings — time.* ][==================================*/
/*=============================================================================*/

static void push_datetime_table(lua_State* L, const CLOCK_DATETIME_T* p_dt_s)
{
    lua_createtable(L, 0, 9);

    lua_pushinteger(L, (int)p_dt_s->year_i32);
    lua_setfield(L, -2, "year");

    lua_pushinteger(L, (int)p_dt_s->month_u8);
    lua_setfield(L, -2, "month");

    lua_pushinteger(L, (int)p_dt_s->day_u8);
    lua_setfield(L, -2, "day");

    lua_pushinteger(L, (int)p_dt_s->hour_u8);
    lua_setfield(L, -2, "hour");

    lua_pushinteger(L, (int)p_dt_s->min_u8);
    lua_setfield(L, -2, "min");

    lua_pushinteger(L, (int)p_dt_s->sec_u8);
    lua_setfield(L, -2, "sec");

    lua_pushinteger(L, (int)p_dt_s->wday_u8);
    lua_setfield(L, -2, "wday");

    lua_pushboolean(L, (p_dt_s->valid_b == TRUE) ? 1 : 0);
    lua_setfield(L, -2, "valid");

    lua_pushboolean(L, (p_dt_s->battery_low_b == TRUE) ? 1 : 0);
    lua_setfield(L, -2, "batteryLow");
}

static int host_time_now(lua_State* L)
{
    CLOCK_DATETIME_T dt_s = {};
    CLOCK_ENGINE_get_datetime(&dt_s);
    push_datetime_table(L, &dt_s);
    return 1;
}

static int host_time_uptime_ms(lua_State* L)
{
    lua_pushnumber(L, (double)TIMER_GetTickMs());
    return 1;
}

/*=============================================================================*/
/*][ LOCAL : Host Global Bindings — store.* (LittleFS + cJSON) ][==============*/
/*=============================================================================*/

static int host_store_load_json(lua_State* L)
{
    cleanup_pending_c_allocs();

    CHAR* p_json_c = nullptr;
    size_t len = 0u;
    STATUS_E st_e = STATUS_ERR;
    {
        ScopedWatchdogIoPause io_pause_s;
        st_e = STORAGE_load_settings_json(&p_json_c, &len);
    }
    if (st_e < STATUS_OK || p_json_c == nullptr)
    {
        if (p_json_c != nullptr)
        {
            free(p_json_c);
        }
        lua_pushnil(L);
        return 1;
    }

    vm_s.p_pending_free = p_json_c;
    lua_pushlstring(L, p_json_c, len);
    free(p_json_c);
    vm_s.p_pending_free = nullptr;
    return 1;
}

static int host_store_save_json(lua_State* L)
{
    size_t len = 0u;
    const CHAR* p_json_c = luaL_checklstring(L, 1, &len);
    STATUS_E st_e = STATUS_ERR;
    {
        ScopedWatchdogIoPause io_pause_s;
        st_e = STORAGE_save_settings_json(p_json_c, len);
    }
    BOOL ok_b = (st_e >= STATUS_OK || st_e == STATUS_NO_CHANGE) ? TRUE : FALSE;
    lua_pushboolean(L, (ok_b == TRUE) ? 1 : 0);
    return 1;
}

struct JsonEncodeBuf {
    CHAR*   p_data_c;
    size_t  len;
    size_t  cap;
};

static void json_buf_reserve(lua_State* L, JsonEncodeBuf* p_buf, size_t extra_bytes)
{
    if (extra_bytes <= (p_buf->cap - p_buf->len))
    {
        return;
    }

    if (extra_bytes > (SIZE_MAX - p_buf->len))
    {
        cleanup_pending_c_allocs();
        luaL_error(L, "jsonEncode out of memory");
    }

    size_t req_cap = p_buf->len + extra_bytes;
    size_t new_cap = (p_buf->cap == 0u) ? 256u : p_buf->cap;
    while (new_cap < req_cap)
    {
        size_t step = (new_cap < 4096u) ? new_cap : (new_cap >> 1);
        if (step > (SIZE_MAX - new_cap))
        {
            new_cap = req_cap;
            break;
        }
        new_cap += step;
    }

    CHAR* p_new_c = static_cast<CHAR*>(realloc(p_buf->p_data_c, new_cap));
    if (p_new_c == nullptr && new_cap > req_cap)
    {
        new_cap = req_cap;
        p_new_c = static_cast<CHAR*>(realloc(p_buf->p_data_c, new_cap));
    }
    if (p_new_c == nullptr)
    {
        cleanup_pending_c_allocs();
        luaL_error(L, "jsonEncode out of memory");
    }

    p_buf->p_data_c     = p_new_c;
    p_buf->cap          = new_cap;
    vm_s.p_pending_free = p_new_c;
}

static void json_buf_append_char(lua_State* L, JsonEncodeBuf* p_buf, CHAR ch)
{
    json_buf_reserve(L, p_buf, 1u);
    p_buf->p_data_c[p_buf->len++] = ch;
}

static void json_buf_append_raw(lua_State* L, JsonEncodeBuf* p_buf, const CHAR* p_src_c, size_t src_len)
{
    if (src_len == 0u)
    {
        return;
    }
    json_buf_reserve(L, p_buf, src_len);
    memcpy(p_buf->p_data_c + p_buf->len, p_src_c, src_len);
    p_buf->len += src_len;
}

static void json_buf_append_escaped_string(
    lua_State* L,
    JsonEncodeBuf* p_buf,
    const CHAR* p_str_c,
    size_t str_len
)
{
    if (p_str_c == nullptr || strlen(p_str_c) != str_len)
    {
        cleanup_pending_c_allocs();
        luaL_error(L, "jsonEncode strings cannot contain embedded NUL bytes");
    }

    size_t escaped_len = 2u;
    for (size_t i = 0u; i < str_len; i++)
    {
        UINT8 ch_u8 = static_cast<UINT8>(p_str_c[i]);
        switch (ch_u8)
        {
            case '"':
            case '\\':
            case '\b':
            case '\f':
            case '\n':
            case '\r':
            case '\t':
                escaped_len += 2u;
                break;

            default:
                escaped_len += (ch_u8 < 0x20u) ? 6u : 1u;
                break;
        }
    }

    json_buf_reserve(L, p_buf, escaped_len);

    static const CHAR k_hex_c[] = "0123456789abcdef";
    CHAR* p_out_c = p_buf->p_data_c + p_buf->len;
    *p_out_c++ = '"';

    for (size_t i = 0u; i < str_len; i++)
    {
        UINT8 ch_u8 = static_cast<UINT8>(p_str_c[i]);
        switch (ch_u8)
        {
            case '"':   *p_out_c++ = '\\'; *p_out_c++ = '"';  break;
            case '\\':  *p_out_c++ = '\\'; *p_out_c++ = '\\'; break;
            case '\b':  *p_out_c++ = '\\'; *p_out_c++ = 'b';  break;
            case '\f':  *p_out_c++ = '\\'; *p_out_c++ = 'f';  break;
            case '\n':  *p_out_c++ = '\\'; *p_out_c++ = 'n';  break;
            case '\r':  *p_out_c++ = '\\'; *p_out_c++ = 'r';  break;
            case '\t':  *p_out_c++ = '\\'; *p_out_c++ = 't';  break;

            default:
                if (ch_u8 < 0x20u)
                {
                    *p_out_c++ = '\\';
                    *p_out_c++ = 'u';
                    *p_out_c++ = '0';
                    *p_out_c++ = '0';
                    *p_out_c++ = k_hex_c[(ch_u8 >> 4) & 0x0Fu];
                    *p_out_c++ = k_hex_c[ch_u8 & 0x0Fu];
                }
                else
                {
                    *p_out_c++ = static_cast<CHAR>(ch_u8);
                }
                break;
        }
    }

    *p_out_c++ = '"';
    p_buf->len += escaped_len;
}

static void encode_luau_value_to_json(
    lua_State* L,
    int idx,
    int depth,
    JsonEncodeBuf* p_buf
)
{
    if (depth > LUAU_JSON_MAX_DEPTH)
    {
        cleanup_pending_c_allocs();
        luaL_error(L, "jsonEncode exceeded maximum nesting depth (%d)", LUAU_JSON_MAX_DEPTH);
    }

    luaL_checkstack(L, 6, "jsonEncode stack");
    int abs_idx = lua_absindex(L, idx);
    int val_type = lua_type(L, abs_idx);

    switch (val_type)
    {
        case LUA_TNONE:
        case LUA_TNIL:
            json_buf_append_raw(L, p_buf, "null", 4u);
            break;

        case LUA_TBOOLEAN:
            if (lua_toboolean(L, abs_idx))
            {
                json_buf_append_raw(L, p_buf, "true", 4u);
            }
            else
            {
                json_buf_append_raw(L, p_buf, "false", 5u);
            }
            break;

        case LUA_TNUMBER:
        {
            double num = lua_tonumber(L, abs_idx);
            if (!isfinite(num))
            {
                cleanup_pending_c_allocs();
                luaL_error(L, "jsonEncode cannot serialize NaN or Inf");
            }

            CHAR num_buf_c[32] = {0};
            int num_len = 0;
            if (floor(num) == num && num >= -9007199254740992.0 && num <= 9007199254740992.0)
            {
                long long int_val = (num == 0.0) ? 0LL : static_cast<long long>(num);
                num_len = snprintf(num_buf_c, sizeof(num_buf_c), "%lld", int_val);
            }
            else
            {
                num_len = snprintf(num_buf_c, sizeof(num_buf_c), "%.15g", num);
            }

            if (num_len <= 0 || (size_t)num_len >= sizeof(num_buf_c))
            {
                cleanup_pending_c_allocs();
                luaL_error(L, "jsonEncode out of memory");
            }
            json_buf_append_raw(L, p_buf, num_buf_c, (size_t)num_len);
            break;
        }

        case LUA_TSTRING:
        {
            size_t str_len = 0u;
            const CHAR* p_str_c = lua_tolstring(L, abs_idx, &str_len);
            json_buf_append_escaped_string(L, p_buf, p_str_c, str_len);
            break;
        }

        case LUA_TTABLE:
        {
            size_t total_keys = 0u;
            size_t max_int_key = 0u;
            BOOL all_positive_ints_b = TRUE;
            BOOL all_strings_b = TRUE;

            lua_pushnil(L);
            while (lua_next(L, abs_idx) != 0)
            {
                total_keys++;
                int key_type = lua_type(L, -2);
                if (key_type == LUA_TNUMBER)
                {
                    all_strings_b = FALSE;
                    double k = lua_tonumber(L, -2);
                    double k_floor = floor(k);
                    if (!isfinite(k) || k != k_floor || k < 1.0 || k > 65535.0)
                    {
                        all_positive_ints_b = FALSE;
                    }
                    else
                    {
                        size_t ik = (size_t)k;
                        if (ik > max_int_key)
                        {
                            max_int_key = ik;
                        }
                    }
                }
                else if (key_type == LUA_TSTRING)
                {
                    all_positive_ints_b = FALSE;
                }
                else
                {
                    all_positive_ints_b = FALSE;
                    all_strings_b = FALSE;
                }
                lua_pop(L, 1);
            }

            if (total_keys == 0u)
            {
                json_buf_append_raw(L, p_buf, "{}", 2u);
                break;
            }

            if (all_positive_ints_b == TRUE && max_int_key == total_keys)
            {
                json_buf_append_char(L, p_buf, '[');
                for (size_t i = 1u; i <= total_keys; i++)
                {
                    if (i > 1u)
                    {
                        json_buf_append_char(L, p_buf, ',');
                    }
                    lua_rawgeti(L, abs_idx, (int)i);
                    encode_luau_value_to_json(L, -1, depth + 1, p_buf);
                    lua_pop(L, 1);
                }
                json_buf_append_char(L, p_buf, ']');
                break;
            }

            if (all_strings_b == TRUE)
            {
                json_buf_append_char(L, p_buf, '{');
                BOOL first_field_b = TRUE;
                lua_pushnil(L);
                while (lua_next(L, abs_idx) != 0)
                {
                    if (lua_type(L, -2) != LUA_TSTRING)
                    {
                        cleanup_pending_c_allocs();
                        luaL_error(L, "jsonEncode table must be a contiguous 1..N array or string-keyed object");
                    }
                    size_t key_len = 0u;
                    const CHAR* p_key_c = lua_tolstring(L, -2, &key_len);
                    if (first_field_b == FALSE)
                    {
                        json_buf_append_char(L, p_buf, ',');
                    }
                    first_field_b = FALSE;
                    json_buf_append_escaped_string(L, p_buf, p_key_c, key_len);
                    json_buf_append_char(L, p_buf, ':');
                    encode_luau_value_to_json(L, -1, depth + 1, p_buf);
                    lua_pop(L, 1);
                }
                json_buf_append_char(L, p_buf, '}');
                break;
            }

            cleanup_pending_c_allocs();
            luaL_error(L, "jsonEncode table must be a contiguous 1..N array or string-keyed object");
        }

        default:
            cleanup_pending_c_allocs();
            luaL_error(L, "jsonEncode unsupported type '%s'", luaL_typename(L, abs_idx));
    }
}

static int host_store_json_encode(lua_State* L)
{
    luaL_checkany(L, 1);
    cleanup_pending_c_allocs();

    JsonEncodeBuf buf_s = { nullptr, 0u, 0u };
    encode_luau_value_to_json(L, 1, 0, &buf_s);

    lua_pushlstring(L, (buf_s.p_data_c != nullptr) ? buf_s.p_data_c : "", buf_s.len);
    if (buf_s.p_data_c != nullptr)
    {
        free(buf_s.p_data_c);
        buf_s.p_data_c = nullptr;
    }
    vm_s.p_pending_free = nullptr;
    return 1;
}

static void push_cjson_to_luau(lua_State* L, const cJSON* p_item, int depth)
{
    if (depth > LUAU_JSON_MAX_DEPTH)
    {
        cleanup_pending_c_allocs();
        luaL_error(L, "jsonDecode exceeded maximum nesting depth (%d)", LUAU_JSON_MAX_DEPTH);
    }

    luaL_checkstack(L, 6, "jsonDecode stack");

    if (p_item == nullptr || cJSON_IsNull(p_item))
    {
        lua_pushnil(L);
    }
    else if (cJSON_IsBool(p_item))
    {
        lua_pushboolean(L, cJSON_IsTrue(p_item) ? 1 : 0);
    }
    else if (cJSON_IsNumber(p_item))
    {
        lua_pushnumber(L, p_item->valuedouble);
    }
    else if (cJSON_IsString(p_item))
    {
        lua_pushstring(L, (p_item->valuestring != nullptr) ? p_item->valuestring : "");
    }
    else if (cJSON_IsArray(p_item))
    {
        int count = 0;
        for (const cJSON* p_cur = p_item->child; p_cur != nullptr; p_cur = p_cur->next)
        {
            count++;
        }
        lua_createtable(L, count, 0);
        int idx = 1;
        for (const cJSON* p_cur = p_item->child; p_cur != nullptr; p_cur = p_cur->next)
        {
            push_cjson_to_luau(L, p_cur, depth + 1);
            lua_rawseti(L, -2, idx++);
        }
    }
    else if (cJSON_IsObject(p_item))
    {
        int count = 0;
        for (const cJSON* p_cur = p_item->child; p_cur != nullptr; p_cur = p_cur->next)
        {
            count++;
        }
        lua_createtable(L, 0, count);
        for (const cJSON* p_cur = p_item->child; p_cur != nullptr; p_cur = p_cur->next)
        {
            if (p_cur->string != nullptr)
            {
                push_cjson_to_luau(L, p_cur, depth + 1);
                lua_rawsetfield(L, -2, p_cur->string);
            }
        }
    }
    else
    {
        lua_pushnil(L);
    }
}

static int host_store_json_decode(lua_State* L)
{
    size_t len = 0u;
    const CHAR* p_json_c = luaL_checklstring(L, 1, &len);
    cleanup_pending_c_allocs();

    cJSON* p_root = cJSON_ParseWithLength(p_json_c, len);
    if (p_root == nullptr)
    {
        luaL_error(L, "jsonDecode failed to parse JSON input");
    }

    vm_s.p_pending_cjson = p_root;
    push_cjson_to_luau(L, p_root, 0);
    cJSON_Delete(p_root);
    vm_s.p_pending_cjson = nullptr;
    return 1;
}

/*=============================================================================*/
/*][ LOCAL : Host Global Bindings — net.* ][===================================*/
/*=============================================================================*/

static void push_net_state_table(lua_State* L, const CLOCK_NET_STATE_T* p_st_s)
{
    lua_createtable(L, 0, 8);

    lua_pushstring(L, CLOCK_ENGINE_wifi_mode_to_str(p_st_s->mode_e));
    lua_setfield(L, -2, "mode");

    lua_pushboolean(L, (p_st_s->sta_connected_b == TRUE) ? 1 : 0);
    lua_setfield(L, -2, "staConnected");

    lua_pushboolean(L, (p_st_s->ap_active_b == TRUE) ? 1 : 0);
    lua_setfield(L, -2, "apActive");

    lua_pushboolean(L, (p_st_s->portal_active_b == TRUE) ? 1 : 0);
    lua_setfield(L, -2, "portalActive");

    lua_pushstring(L, p_st_s->ip_c);
    lua_setfield(L, -2, "ip");

    lua_pushstring(L, p_st_s->ssid_c);
    lua_setfield(L, -2, "ssid");

    lua_pushboolean(L, (p_st_s->has_saved_credentials_b == TRUE) ? 1 : 0);
    lua_setfield(L, -2, "hasSavedCredentials");

    lua_pushstring(L, SHELL_CONFIG_jp1_mode_to_str(p_st_s->jp1_mode_e));
    lua_setfield(L, -2, "jp1Mode");
}

static int host_net_get_state(lua_State* L)
{
    CLOCK_NET_STATE_T st_s = {};
    CLOCK_ENGINE_get_net_state(&st_s);
    push_net_state_table(L, &st_s);
    return 1;
}

static int host_net_set_portal(lua_State* L)
{
    BOOL enabled_b  = luaL_checkboolean(L, 1) ? TRUE : FALSE;
    BOOL force_ap_b = luaL_optboolean(L, 2, 0) ? TRUE : FALSE;
    (void)CLOCK_ENGINE_request_portal(enabled_b, force_ap_b);
    return 0;
}

static int host_net_request_sync(lua_State* L)
{
    (void)L;
    (void)CLOCK_ENGINE_request_net_sync();
    return 0;
}

static int host_net_fetch(lua_State* L)
{
    (void)luaL_checkstring(L, 1);
    /* TODO: Implement async outbound HTTP fetch for weather/integrations. */
    lua_pushboolean(L, 0);
    lua_pushliteral(L, "TODO: outbound HTTP fetch");
    return 2;
}

/*=============================================================================*/
/*][ LOCAL : Host Global Bindings — clock.* & print() ][=======================*/
/*=============================================================================*/

static void reset_handler_ref_values(void)
{
    vm_s.handlers_s.on_init_ref      = LUA_NOREF;
    vm_s.handlers_s.on_tick_ref      = LUA_NOREF;
    vm_s.handlers_s.on_render_ref    = LUA_NOREF;
    vm_s.handlers_s.on_button_ref    = LUA_NOREF;
    vm_s.handlers_s.on_ambient_ref   = LUA_NOREF;
    vm_s.handlers_s.on_net_state_ref = LUA_NOREF;
    vm_s.handlers_s.on_http_ref      = LUA_NOREF;
}

static void unref_slot_if_valid(lua_State* L, int* p_ref)
{
    if (L != nullptr && p_ref != nullptr && *p_ref != LUA_NOREF)
    {
        lua_unref(L, *p_ref);
        *p_ref = LUA_NOREF;
    }
}

static void clear_all_handler_refs(lua_State* L)
{
    unref_slot_if_valid(L, &vm_s.handlers_s.on_init_ref);
    unref_slot_if_valid(L, &vm_s.handlers_s.on_tick_ref);
    unref_slot_if_valid(L, &vm_s.handlers_s.on_render_ref);
    unref_slot_if_valid(L, &vm_s.handlers_s.on_button_ref);
    unref_slot_if_valid(L, &vm_s.handlers_s.on_ambient_ref);
    unref_slot_if_valid(L, &vm_s.handlers_s.on_net_state_ref);
    unref_slot_if_valid(L, &vm_s.handlers_s.on_http_ref);
}

static int extract_optional_handler_ref(lua_State* L, int tbl_idx, const CHAR* p_field_c)
{
    lua_getfield(L, tbl_idx, p_field_c);
    if (lua_isnil(L, -1))
    {
        lua_pop(L, 1);
        return LUA_NOREF;
    }
    if (!lua_isfunction(L, -1))
    {
        lua_pop(L, 1);
        luaL_error(L, "clock.register field '%s' must be a function or nil", p_field_c);
    }
    int ref = lua_ref(L, -1);
    lua_pop(L, 1);
    return ref;
}

static int host_clock_register(lua_State* L)
{
    luaL_checktype(L, 1, LUA_TTABLE);
    clear_all_handler_refs(L);

    vm_s.handlers_s.on_init_ref      = extract_optional_handler_ref(L, 1, "onInit");
    vm_s.handlers_s.on_tick_ref      = extract_optional_handler_ref(L, 1, "onTick");
    vm_s.handlers_s.on_render_ref    = extract_optional_handler_ref(L, 1, "onRender");
    vm_s.handlers_s.on_button_ref    = extract_optional_handler_ref(L, 1, "onButton");
    vm_s.handlers_s.on_ambient_ref   = extract_optional_handler_ref(L, 1, "onAmbient");
    vm_s.handlers_s.on_net_state_ref = extract_optional_handler_ref(L, 1, "onNetState");
    vm_s.handlers_s.on_http_ref      = extract_optional_handler_ref(L, 1, "onHttp");
    return 0;
}

static int host_clock_log(lua_State* L)
{
    const CHAR* p_level_c = luaL_checkstring(L, 1);
    const CHAR* p_msg_c   = luaL_checkstring(L, 2);

    int level_kind = 0;
    if (strcmp(p_level_c, "info") == 0)
    {
        level_kind = 1;
    }
    else if (strcmp(p_level_c, "warn") == 0)
    {
        level_kind = 2;
    }
    else if (strcmp(p_level_c, "error") == 0)
    {
        level_kind = 3;
    }
    else
    {
        luaL_argerror(L, 1, "expected 'info', 'warn', or 'error'");
    }

    {
        ScopedWatchdogIoPause io_pause_s;
        if (level_kind == 1)
        {
            ESP_LOGI(LOG_TAG, "[luau] %s", p_msg_c);
        }
        else if (level_kind == 2)
        {
            ESP_LOGW(LOG_TAG, "[luau] %s", p_msg_c);
        }
        else
        {
            ESP_LOGE(LOG_TAG, "[luau] %s", p_msg_c);
        }
        append_recent_log_line(p_level_c, p_msg_c);
    }
    return 0;
}

static int host_print(lua_State* L)
{
    int nargs = lua_gettop(L);
    CHAR line_c[CLOCK_CONSOLE_MSG_BYTES] = {0};
    size_t used = 0u;

    for (int i = 1; i <= nargs; i++)
    {
        size_t part_len = 0u;
        const CHAR* p_part_c = luaL_tolstring(L, i, &part_len);
        if (i > 1 && used + 1u < sizeof(line_c))
        {
            line_c[used++] = ' ';
        }
        if (p_part_c != nullptr && used + 1u < sizeof(line_c))
        {
            size_t avail = (sizeof(line_c) - 1u) - used;
            size_t copy_len = (part_len < avail) ? part_len : avail;
            memcpy(line_c + used, p_part_c, copy_len);
            used += copy_len;
            line_c[used] = '\0';
        }
        lua_pop(L, 1);
    }

    {
        ScopedWatchdogIoPause io_pause_s;
        ESP_LOGI(LOG_TAG, "[print] %s", line_c);
        append_recent_log_line("info", line_c);
    }
    return 0;
}

static void register_host_libraries(lua_State* L)
{
    static const luaL_Reg k_led_funcs[] = {
        { "clear",                  host_led_clear },
        { "setCount",               host_led_set_count },
        { "getCount",               host_led_get_count },
        { "setPixel",               host_led_set_pixel },
        { "setGlobalBrightness",    host_led_set_global_brightness },
        { "getGlobalBrightness",    host_led_get_global_brightness },
        { "show",                   host_led_show },
        { "setIndicator",           host_led_set_indicator },
        { nullptr,                  nullptr },
    };

    static const luaL_Reg k_time_funcs[] = {
        { "now",        host_time_now },
        { "uptimeMs",   host_time_uptime_ms },
        { nullptr,      nullptr },
    };

    static const luaL_Reg k_store_funcs[] = {
        { "loadJson",   host_store_load_json },
        { "saveJson",   host_store_save_json },
        { "jsonEncode", host_store_json_encode },
        { "jsonDecode", host_store_json_decode },
        { nullptr,      nullptr },
    };

    static const luaL_Reg k_net_funcs[] = {
        { "getState",       host_net_get_state },
        { "setPortal",      host_net_set_portal },
        { "requestSync",    host_net_request_sync },
        { "fetch",          host_net_fetch },
        { nullptr,          nullptr },
    };

    static const luaL_Reg k_clock_funcs[] = {
        { "register",   host_clock_register },
        { "log",        host_clock_log },
        { nullptr,      nullptr },
    };

    luaL_register(L, "led", k_led_funcs);
    lua_pop(L, 1);

    luaL_register(L, "time", k_time_funcs);
    lua_pop(L, 1);

    luaL_register(L, "store", k_store_funcs);
    lua_pop(L, 1);

    luaL_register(L, "net", k_net_funcs);
    lua_pop(L, 1);

    luaL_register(L, "clock", k_clock_funcs);
    lua_pop(L, 1);

    lua_pushcfunction(L, host_require, "require");
    lua_setglobal(L, "require");

    lua_pushcfunction(L, host_print, "print");
    lua_setglobal(L, "print");
}

/*=============================================================================*/
/*][ LOCAL : Protected C-Thunk Execution & Lifecycle ][========================*/
/*=============================================================================*/

static void destroy_vm(void)
{
    cleanup_pending_c_allocs();
    free_precompiled_module_bytecodes();

    reset_handler_ref_values();
    vm_s.loaded_modules_ref  = LUA_NOREF;
    vm_s.loading_modules_ref = LUA_NOREF;
    vm_s.app_thread_ref      = LUA_NOREF;

    if (vm_s.p_root_L != nullptr)
    {
        lua_close(vm_s.p_root_L);
        vm_s.p_root_L = nullptr;
        vm_s.p_app_L  = nullptr;

        if (vm_s.heap_s.live_bytes != 0u)
        {
            ESP_LOGE(LOG_TAG, "Luau heap tracker non-zero after lua_close: %u bytes!", (unsigned)vm_s.heap_s.live_bytes);
            vm_s.heap_s.live_bytes = 0u;
        }
    }

    vm_s.watchdog_accum_us_i64       = 0LL;
    vm_s.watchdog_last_us_i64        = 0LL;
    vm_s.watchdog_io_extend_us_i64   = 0LL;
    vm_s.deadline_us_i64             = 0LL;
    vm_s.watchdog_io_pause_depth_u32 = 0u;
    vm_s.watchdog_tripped_b          = FALSE;
    publish_diag_state();
}

static int cpcall_with_watchdog(
    lua_State* L,
    lua_CFunction fn,
    void* ud,
    const CHAR* p_phase_c
)
{
    INT64 call_start_us_i64          = esp_timer_get_time();
    vm_s.watchdog_io_pause_depth_u32 = 0u;
    vm_s.watchdog_tripped_b          = FALSE;
    vm_s.watchdog_accum_us_i64       = 0LL;
    vm_s.watchdog_last_us_i64        = call_start_us_i64;
    vm_s.watchdog_io_extend_us_i64   = 0LL;
    vm_s.deadline_us_i64             = call_start_us_i64 + LUAU_WATCHDOG_WALL_BACKSTOP_US;

    int rc = lua_cpcall(L, fn, ud);

    vm_s.watchdog_accum_us_i64       = 0LL;
    vm_s.watchdog_last_us_i64        = 0LL;
    vm_s.watchdog_io_extend_us_i64   = 0LL;
    vm_s.deadline_us_i64             = 0LL;
    vm_s.watchdog_io_pause_depth_u32 = 0u;
    cleanup_pending_c_allocs();

    if (rc == LUA_OK && vm_s.watchdog_tripped_b == TRUE)
    {
        rc = LUA_ERRRUN;
        log_luau_error_fmt("%s failed: watchdog timeout (>50ms) caught inside script.", p_phase_c);
    }
    else if (rc != LUA_OK)
    {
        const CHAR* p_err_c = (lua_type(L, -1) == LUA_TSTRING) ? lua_tostring(L, -1) : nullptr;
        if (p_err_c == nullptr)
        {
            p_err_c = (rc == LUA_ERRMEM) ? "out of memory (>192KB ceiling)" : "non-string Luau error";
        }

        log_luau_error_fmt("%s failed (rc=%d): %s", p_phase_c, rc, p_err_c);
        lua_pop(L, 1);

        if (rc == LUA_ERRMEM)
        {
            (void)lua_gc(L, LUA_GCCOLLECT, 0);
        }
    }

    publish_diag_state();
    return rc;
}

static void step_incremental_gc(void)
{
    if (vm_s.p_app_L != nullptr)
    {
        (void)lua_gc(vm_s.p_app_L, LUA_GCSTEP, LUAU_GC_STEP_KB);
        publish_diag_state();
    }
}

/*=============================================================================*/
/*][ LOCAL : Protected C Thunks for Boot & Callbacks ][========================*/
/*=============================================================================*/

static void open_sandbox_stdlibs(lua_State* L)
{
    static const luaL_Reg k_sandbox_stdlibs[] = {
        { "",                luaopen_base },
        { LUA_TABLIBNAME,    luaopen_table },
        { LUA_STRLIBNAME,    luaopen_string },
        { LUA_MATHLIBNAME,   luaopen_math },
        { LUA_UTF8LIBNAME,   luaopen_utf8 },
        { LUA_BITLIBNAME,    luaopen_bit32 },
        { LUA_BUFFERLIBNAME, luaopen_buffer },
        { nullptr,           nullptr },
    };

    for (const luaL_Reg* p_lib = k_sandbox_stdlibs; p_lib->func != nullptr; p_lib++)
    {
        lua_pushcfunction(L, p_lib->func, nullptr);
        lua_pushstring(L, p_lib->name);
        lua_call(L, 1, 0);
    }
}

static int setup_root_vm_thunk(lua_State* root_L)
{
    open_sandbox_stdlibs(root_L);
    register_host_libraries(root_L);
    luaL_sandbox(root_L);

    lua_createtable(root_L, 0, 2);
    vm_s.loaded_modules_ref = lua_ref(root_L, -1);
    lua_pop(root_L, 1);

    lua_createtable(root_L, 0, 2);
    vm_s.loading_modules_ref = lua_ref(root_L, -1);
    lua_pop(root_L, 1);

    lua_State* app_L = lua_newthread(root_L);
    vm_s.app_thread_ref = lua_ref(root_L, -1);
    lua_pop(root_L, 1);

    luaL_sandboxthread(app_L);
    vm_s.p_app_L = app_L;
    return 0;
}

static int load_app_chunk_thunk(lua_State* app_L)
{
    BootThunkCtx* p_ctx = static_cast<BootThunkCtx*>(lua_tolightuserdata(app_L, 1));

    CHAR* p_bc_c = p_ctx->p_bc_c;
    p_ctx->p_bc_c = nullptr;
    vm_s.p_pending_free = p_bc_c;

    int load_rc = load_bytecode_into_sandbox(app_L, p_ctx->p_chunk_name_c, p_bc_c, p_ctx->bc_len);
    free(p_bc_c);
    vm_s.p_pending_free = nullptr;

    if (load_rc != 0)
    {
        lua_error(app_L);
    }

    lua_call(app_L, 0, 0);
    return 0;
}

static int init_app_thunk(lua_State* app_L)
{
    lua_getref(app_L, vm_s.handlers_s.on_init_ref);
    lua_call(app_L, 0, 0);
    return 0;
}

static int on_tick_thunk(lua_State* app_L)
{
    TickThunkCtx* p_ctx = static_cast<TickThunkCtx*>(lua_tolightuserdata(app_L, 1));
    lua_getref(app_L, vm_s.handlers_s.on_tick_ref);
    push_datetime_table(app_L, p_ctx->p_now_s);
    lua_call(app_L, 1, 0);
    return 0;
}

static int on_render_thunk(lua_State* app_L)
{
    RenderThunkCtx* p_ctx = static_cast<RenderThunkCtx*>(lua_tolightuserdata(app_L, 1));
    lua_getref(app_L, vm_s.handlers_s.on_render_ref);
    lua_pushnumber(app_L, (double)p_ctx->dt_sec_f32);
    lua_call(app_L, 1, 1);
    p_ctx->wants_frames_b = lua_toboolean(app_L, -1) ? TRUE : FALSE;
    lua_pop(app_L, 1);
    return 0;
}

static int on_button_thunk(lua_State* app_L)
{
    ButtonThunkCtx* p_ctx = static_cast<ButtonThunkCtx*>(lua_tolightuserdata(app_L, 1));
    lua_getref(app_L, vm_s.handlers_s.on_button_ref);
    lua_pushstring(app_L, p_ctx->p_button_c);
    lua_pushstring(app_L, p_ctx->p_action_c);
    lua_call(app_L, 2, 0);
    return 0;
}

static int on_ambient_thunk(lua_State* app_L)
{
    AmbientThunkCtx* p_ctx = static_cast<AmbientThunkCtx*>(lua_tolightuserdata(app_L, 1));
    lua_getref(app_L, vm_s.handlers_s.on_ambient_ref);
    lua_pushinteger(app_L, (int)p_ctx->brightness_pct_u8);
    lua_call(app_L, 1, 0);
    return 0;
}

static int on_net_state_thunk(lua_State* app_L)
{
    NetStateThunkCtx* p_ctx = static_cast<NetStateThunkCtx*>(lua_tolightuserdata(app_L, 1));
    lua_getref(app_L, vm_s.handlers_s.on_net_state_ref);
    push_net_state_table(app_L, p_ctx->p_state_s);
    lua_call(app_L, 1, 0);
    return 0;
}

static int on_http_thunk(lua_State* app_L)
{
    HttpThunkCtx* p_ctx = static_cast<HttpThunkCtx*>(lua_tolightuserdata(app_L, 1));
    CLOCK_APP_HTTP_REQ_T* p_req_s = p_ctx->p_req_s;

    lua_getref(app_L, vm_s.handlers_s.on_http_ref);
    lua_pushstring(app_L, p_ctx->p_method_c);
    lua_pushstring(app_L, p_ctx->p_path_c);
    lua_pushlstring(app_L, p_ctx->p_body_c, p_ctx->body_len);
    lua_call(app_L, 3, 1);

    if (!lua_istable(app_L, -1))
    {
        p_ctx->invalid_return_b = TRUE;
        lua_pop(app_L, 1);
        return 0;
    }

    lua_rawgetfield(app_L, -1, "status");
    int status_i32 = lua_isnumber(app_L, -1) ? clamp_int(lua_tointeger(app_L, -1), 100, 599) : 200;
    lua_pop(app_L, 1);

    lua_rawgetfield(app_L, -1, "contentType");
    const CHAR* p_ctype_c = lua_isstring(app_L, -1) ? lua_tostring(app_L, -1) : "application/json";
    (void)snprintf(
        p_req_s->resp_content_type_c,
        sizeof(p_req_s->resp_content_type_c),
        "%s",
        (p_ctype_c != nullptr && p_ctype_c[0] != '\0') ? p_ctype_c : "application/json"
    );
    lua_pop(app_L, 1);

    lua_rawgetfield(app_L, -1, "body");
    size_t resp_len = 0u;
    const CHAR* p_resp_c = lua_isstring(app_L, -1) ? lua_tolstring(app_L, -1, &resp_len) : "";
    if (p_resp_c == nullptr)
    {
        p_resp_c = "";
        resp_len = 0u;
    }

    p_req_s->p_resp_body_c = static_cast<CHAR*>(malloc(resp_len + 1u));
    if (p_req_s->p_resp_body_c != nullptr)
    {
        if (resp_len > 0u)
        {
            memcpy(p_req_s->p_resp_body_c, p_resp_c, resp_len);
        }
        p_req_s->p_resp_body_c[resp_len] = '\0';
        p_req_s->resp_body_len   = resp_len;
        p_req_s->resp_status_u16 = (UINT16)status_i32;
    }
    else
    {
        p_ctx->malloc_failed_b   = TRUE;
        p_req_s->resp_status_u16 = 500u;
        p_req_s->resp_body_len   = 0u;
    }

    lua_pop(app_L, 2);
    return 0;
}

/*=============================================================================*/
/*][ LOCAL : Slot Boot, Promotion & Rollback ][================================*/
/*=============================================================================*/

static BOOL are_current_and_last_good_identical(void)
{
    ScopedWatchdogIoPause io_pause_s;
    return STORAGE_slots_are_identical(STORAGE_SLOT_CURRENT, STORAGE_SLOT_LAST_GOOD);
}

static void maybe_promote_current_slot(void)
{
    if (vm_s.active_slot_e != LUAU_SLOT_CURRENT ||
        vm_s.pending_promotion_b != TRUE ||
        vm_s.saw_clean_tick_b != TRUE ||
        vm_s.saw_clean_render_b != TRUE ||
        vm_s.consecutive_faults_u8 != 0u)
    {
        return;
    }

    STATUS_E prom_e = STORAGE_promote_current_to_last_good();
    vm_s.pending_promotion_b = FALSE;
    if (prom_e >= STATUS_OK)
    {
        ESP_LOGI(LOG_TAG, "Promoted app_current -> app_last_good after clean init, tick, and render.");
        append_recent_log_line("info", "Promoted app_current to app_last_good.");
    }
    else
    {
        log_luau_error_fmt("Failed to promote app_current to app_last_good (status=%d).", (int)prom_e);
    }
}

static STATUS_E precompile_optional_slot_module(
    STORAGE_SLOT_E st_slot_e,
    const CHAR* p_filename_c,
    LuauSlotKind slot_kind_e,
    CHAR** pp_out_bc_c,
    size_t* p_out_bc_len
)
{
    *pp_out_bc_c  = nullptr;
    *p_out_bc_len = 0u;

    size_t file_size = 0u;
    STATUS_E sz_e = STORAGE_get_bundle_file_size(st_slot_e, p_filename_c, &file_size);
    if (sz_e == STATUS_NO_CHANGE)
    {
        return STATUS_OK;
    }
    if (sz_e < STATUS_OK)
    {
        return STATUS_ERR;
    }

    CHAR* p_src_c = nullptr;
    size_t src_len = 0u;
    if (read_bundle_file_protecting_largest_block(st_slot_e, p_filename_c, &p_src_c, &src_len) < STATUS_OK ||
        p_src_c == nullptr)
    {
        if (p_src_c != nullptr)
        {
            free(p_src_c);
        }
        log_luau_error_fmt("Failed to read '%s' from '%s'.", p_filename_c, slot_kind_to_name(slot_kind_e));
        return STATUS_ERR;
    }

    BOOL compiled_b = compile_source_to_c_bytecode(p_filename_c, p_src_c, src_len, &p_src_c, pp_out_bc_c, p_out_bc_len);
    if (p_src_c != nullptr)
    {
        free(p_src_c);
        p_src_c = nullptr;
    }

    if (compiled_b != TRUE || *pp_out_bc_c == nullptr)
    {
        if (*pp_out_bc_c != nullptr)
        {
            free(*pp_out_bc_c);
            *pp_out_bc_c = nullptr;
        }
        *p_out_bc_len = 0u;
        log_luau_error_fmt(
            "Out of memory compiling '%s' in '%s'.",
            p_filename_c,
            slot_kind_to_name(slot_kind_e)
        );
        return STATUS_ERR;
    }

    return STATUS_OK;
}

static STATUS_E boot_slot_kind(LuauSlotKind slot_kind_e)
{
    destroy_vm();

    vm_s.active_slot_e          = slot_kind_e;
    vm_s.pending_promotion_b    = FALSE;
    vm_s.saw_clean_tick_b       = FALSE;
    vm_s.saw_clean_render_b     = FALSE;
    vm_s.consecutive_faults_u8  = 0u;
    vm_s.heap_s.live_bytes      = 0u;
    vm_s.heap_s.peak_bytes      = 0u;
    vm_s.heap_s.limit_bytes     = LUAU_HEAP_LIMIT_BYTES;

    ESP_LOGI(
        LOG_TAG,
        "Booting slot '%s' (free_heap=%u B, largest_blk=%u B)...",
        slot_kind_to_name(slot_kind_e),
        (unsigned)heap_caps_get_free_size(MALLOC_CAP_8BIT),
        (unsigned)heap_caps_get_largest_free_block(MALLOC_CAP_8BIT)
    );

    const CHAR* p_chunk_name_c = "@clock.luau";
    CHAR*       p_clock_bc_c   = nullptr;
    size_t      clock_bc_len   = 0u;

    if (slot_kind_e == LUAU_SLOT_ROM_FALLBACK)
    {
        p_chunk_name_c = "@fallback_clock.luau";
        BOOL compiled_b = compile_source_to_c_bytecode(
            "fallback_clock.luau",
            FALLBACK_CLOCK_LUAU_SRC,
            FALLBACK_CLOCK_LUAU_LEN,
            nullptr,
            &p_clock_bc_c,
            &clock_bc_len
        );
        if (compiled_b != TRUE || p_clock_bc_c == nullptr)
        {
            if (p_clock_bc_c != nullptr)
            {
                free(p_clock_bc_c);
            }
            log_luau_error_fmt("Out of memory compiling '%s'.", slot_kind_to_name(slot_kind_e));
            vm_s.active_slot_e = LUAU_SLOT_UNINITIALIZED;
            publish_diag_state();
            return STATUS_ERR;
        }
    }
    else
    {
        STORAGE_SLOT_E st_slot_e = (slot_kind_e == LUAU_SLOT_CURRENT)
            ? STORAGE_SLOT_CURRENT
            : STORAGE_SLOT_LAST_GOOD;

        if (STORAGE_slot_has_entry(st_slot_e) != TRUE)
        {
            vm_s.active_slot_e = LUAU_SLOT_UNINITIALIZED;
            publish_diag_state();
            return STATUS_ERR;
        }

        CHAR* p_clock_src_c = nullptr;
        size_t clock_src_len = 0u;
        if (read_bundle_file_protecting_largest_block(st_slot_e, "clock.luau", &p_clock_src_c, &clock_src_len) < STATUS_OK ||
            p_clock_src_c == nullptr)
        {
            if (p_clock_src_c != nullptr)
            {
                free(p_clock_src_c);
            }
            vm_s.active_slot_e = LUAU_SLOT_UNINITIALIZED;
            publish_diag_state();
            return STATUS_ERR;
        }

        /* Precompile each bundle file sequentially while live Luau VM heap is 0 B. */
        BOOL compiled_b = compile_source_to_c_bytecode(
            "clock.luau",
            p_clock_src_c,
            clock_src_len,
            &p_clock_src_c,
            &p_clock_bc_c,
            &clock_bc_len
        );
        if (p_clock_src_c != nullptr)
        {
            free(p_clock_src_c);
            p_clock_src_c = nullptr;
        }

        if (compiled_b != TRUE || p_clock_bc_c == nullptr)
        {
            if (p_clock_bc_c != nullptr)
            {
                free(p_clock_bc_c);
            }
            log_luau_error_fmt("Out of memory compiling '%s'.", slot_kind_to_name(slot_kind_e));
            vm_s.active_slot_e = LUAU_SLOT_UNINITIALIZED;
            publish_diag_state();
            return STATUS_ERR;
        }

        if (precompile_optional_slot_module(
                st_slot_e,
                "layout.luau",
                slot_kind_e,
                &vm_s.p_layout_bc_c,
                &vm_s.layout_bc_len
            ) < STATUS_OK ||
            precompile_optional_slot_module(
                st_slot_e,
                "settings_schema.luau",
                slot_kind_e,
                &vm_s.p_schema_bc_c,
                &vm_s.schema_bc_len
            ) < STATUS_OK)
        {
            free(p_clock_bc_c);
            free_precompiled_module_bytecodes();
            vm_s.active_slot_e = LUAU_SLOT_UNINITIALIZED;
            publish_diag_state();
            return STATUS_ERR;
        }
    }

    lua_State* root_L = lua_newstate(bounded_luau_alloc, &vm_s.heap_s);
    if (root_L == nullptr)
    {
        free(p_clock_bc_c);
        free_precompiled_module_bytecodes();
        log_luau_error_fmt("lua_newstate failed for '%s'.", slot_kind_to_name(slot_kind_e));
        vm_s.active_slot_e = LUAU_SLOT_UNINITIALIZED;
        publish_diag_state();
        return STATUS_ERR;
    }

    vm_s.p_root_L = root_L;
    (void)lua_gc(root_L, LUA_GCSETGOAL, LUAU_GC_GOAL_PCT);
    (void)lua_gc(root_L, LUA_GCSETSTEPMUL, LUAU_GC_STEPMUL_PCT);
    lua_Callbacks* p_cb = lua_callbacks(root_L);
    p_cb->userdata  = &vm_s;
    p_cb->interrupt = luau_interrupt_callback;

    if (cpcall_with_watchdog(root_L, setup_root_vm_thunk, nullptr, "vm_setup") != LUA_OK ||
        vm_s.p_app_L == nullptr)
    {
        free(p_clock_bc_c);
        destroy_vm();
        vm_s.active_slot_e = LUAU_SLOT_UNINITIALIZED;
        publish_diag_state();
        return STATUS_ERR;
    }

    /* Reset LED count, global brightness, and framebuffer to clean baseline before script boot. */
    (void)RGB_LED_set_count(RGB_LED_DEFAULT_COUNT);
    (void)RGB_LED_set_global_brightness(100u);
    (void)RGB_LED_clear();

    BootThunkCtx boot_ctx_s = {
        p_chunk_name_c,
        p_clock_bc_c,
        clock_bc_len,
    };

    if (cpcall_with_watchdog(vm_s.p_app_L, load_app_chunk_thunk, &boot_ctx_s, "vm_load") != LUA_OK)
    {
        if (boot_ctx_s.p_bc_c != nullptr)
        {
            free(boot_ctx_s.p_bc_c);
        }
        destroy_vm();
        vm_s.active_slot_e = LUAU_SLOT_UNINITIALIZED;
        publish_diag_state();
        return STATUS_ERR;
    }

    (void)lua_gc(vm_s.p_app_L, LUA_GCCOLLECT, 0);

    if (vm_s.handlers_s.on_init_ref != LUA_NOREF)
    {
        if (cpcall_with_watchdog(vm_s.p_app_L, init_app_thunk, nullptr, "onInit") != LUA_OK)
        {
            destroy_vm();
            vm_s.active_slot_e = LUAU_SLOT_UNINITIALIZED;
            publish_diag_state();
            return STATUS_ERR;
        }
    }

    free_precompiled_module_bytecodes();

    if (slot_kind_e == LUAU_SLOT_CURRENT)
    {
        vm_s.pending_promotion_b = (are_current_and_last_good_identical() == TRUE) ? FALSE : TRUE;
    }

    (void)lua_gc(vm_s.p_app_L, LUA_GCCOLLECT, 0);
    publish_diag_state();

    ESP_LOGI(
        LOG_TAG,
        "Loaded Luau slot '%s' (luau_heap=%u/%u B, peak=%u B, free_heap=%u B, largest_blk=%u B, pending_promotion=%d).",
        slot_kind_to_name(vm_s.active_slot_e),
        (unsigned)vm_s.heap_s.live_bytes,
        (unsigned)vm_s.heap_s.limit_bytes,
        (unsigned)vm_s.heap_s.peak_bytes,
        (unsigned)heap_caps_get_free_size(MALLOC_CAP_8BIT),
        (unsigned)heap_caps_get_largest_free_block(MALLOC_CAP_8BIT),
        (int)vm_s.pending_promotion_b
    );

    return STATUS_OK;
}

static STATUS_E load_best_available_program(BOOL rollback_first_b)
{
    if (rollback_first_b == TRUE)
    {
        (void)STORAGE_rollback_last_good_to_current();
    }
    else if (STORAGE_slot_has_entry(STORAGE_SLOT_CURRENT) == TRUE)
    {
        if (boot_slot_kind(LUAU_SLOT_CURRENT) >= STATUS_OK)
        {
            return STATUS_OK;
        }

        log_luau_error_fmt("app_current failed to boot; rolling back to app_last_good.");
        (void)STORAGE_rollback_last_good_to_current();
    }

    if (STORAGE_slot_has_entry(STORAGE_SLOT_LAST_GOOD) == TRUE)
    {
        if (boot_slot_kind(LUAU_SLOT_LAST_GOOD) >= STATUS_OK)
        {
            return STATUS_OK;
        }

        log_luau_error_fmt("app_last_good failed to boot; falling back to ROM clock.");
    }

    return boot_slot_kind(LUAU_SLOT_ROM_FALLBACK);
}

static void finish_recovered_vm_seed(BOOL* p_out_recovered_b)
{
    CLOCK_ENGINE_seed_luau_state();

    if (p_out_recovered_b != nullptr)
    {
        *p_out_recovered_b = TRUE;
    }
    else
    {
        BOOL wants_b = FALSE;
        (void)LUAU_RUNTIME_on_render(0.0f, &wants_b);
    }
}

static void recover_from_runtime_fault(const CHAR* p_phase_c, BOOL* p_out_recovered_b)
{
    if (p_out_recovered_b != nullptr)
    {
        *p_out_recovered_b = FALSE;
    }
    if (vm_s.in_recovery_b == TRUE)
    {
        return;
    }

    vm_s.consecutive_faults_u8++;

    UINT8 threshold_u8 = (vm_s.active_slot_e == LUAU_SLOT_CURRENT && vm_s.pending_promotion_b == TRUE)
        ? 1u
        : LUAU_PROMOTED_FAULT_THRESHOLD;

    if (vm_s.consecutive_faults_u8 < threshold_u8)
    {
        return;
    }

    vm_s.in_recovery_b = TRUE;

    if (vm_s.active_slot_e == LUAU_SLOT_ROM_FALLBACK)
    {
        (void)boot_slot_kind(LUAU_SLOT_ROM_FALLBACK);
        finish_recovered_vm_seed(p_out_recovered_b);
        vm_s.in_recovery_b = FALSE;
        return;
    }

    if (vm_s.active_slot_e == LUAU_SLOT_CURRENT)
    {
        BOOL has_last_good_b = STORAGE_slot_has_entry(STORAGE_SLOT_LAST_GOOD);
        BOOL identical_b = (has_last_good_b == TRUE) ? are_current_and_last_good_identical() : FALSE;
        BOOL had_distinct_last_good_b = (has_last_good_b == TRUE && identical_b == FALSE) ? TRUE : FALSE;

        log_luau_error_fmt(
            "Rolling back from app_current after %u fault(s) in %s.",
            (unsigned)vm_s.consecutive_faults_u8,
            p_phase_c
        );

        if (had_distinct_last_good_b == TRUE)
        {
            (void)STORAGE_rollback_last_good_to_current();
            if (boot_slot_kind(LUAU_SLOT_LAST_GOOD) >= STATUS_OK)
            {
                finish_recovered_vm_seed(p_out_recovered_b);
                vm_s.in_recovery_b = FALSE;
                return;
            }
        }
        else if (has_last_good_b == FALSE)
        {
            (void)STORAGE_clear_slot(STORAGE_SLOT_CURRENT);
        }
    }

    log_luau_error_fmt("Activating ROM fallback clock after faults in %s.", p_phase_c);
    (void)boot_slot_kind(LUAU_SLOT_ROM_FALLBACK);
    finish_recovered_vm_seed(p_out_recovered_b);
    vm_s.in_recovery_b = FALSE;
}

static const CHAR* button_id_to_string(BUTTON_E button_e)
{
    switch (button_e)
    {
        case BTN_WIFI:  return "wifi";
        case BTN_COLOR: return "color";
        case BTN_LIGHT: return "light";
        default:        return nullptr;
    }
}

static const CHAR* button_action_to_string(BUTTON_EVENT_E action_e)
{
    switch (action_e)
    {
        case BTN_PRESSED:           return "pressed";
        case BTN_PRESS_RELEASED:    return "press_released";
        case BTN_HELD:              return "held";
        case BTN_REPEAT:            return "repeat";
        case BTN_HOLD_RELEASED:     return "hold_released";
        default:                    return nullptr;
    }
}

static void populate_static_http_json(
    CLOCK_APP_HTTP_REQ_T* p_req_s,
    UINT16 status_u16,
    const CHAR* p_json_c
)
{
    size_t len = strlen(p_json_c);
    (void)snprintf(p_req_s->resp_content_type_c, sizeof(p_req_s->resp_content_type_c), "application/json");
    p_req_s->p_resp_body_c = static_cast<CHAR*>(malloc(len + 1u));
    if (p_req_s->p_resp_body_c != nullptr)
    {
        memcpy(p_req_s->p_resp_body_c, p_json_c, len + 1u);
        p_req_s->resp_body_len   = len;
        p_req_s->resp_status_u16 = status_u16;
    }
    else
    {
        p_req_s->resp_status_u16 = 500u;
        p_req_s->resp_body_len   = 0u;
    }
}

} /* namespace */

/*=============================================================================*/
/*][ GLOBAL : Function Definitions ][==========================================*/
/*=============================================================================*/

extern "C" STATUS_E LUAU_RUNTIME_init(void)
{
    FInt::LuauRecursionLimit.value = LUAU_AST_RECURSION_LIMIT;

    (void)RGB_LED_set_count(RGB_LED_DEFAULT_COUNT);
    (void)RGB_LED_set_global_brightness(100u);
    (void)RGB_LED_clear();
    (void)RGB_LED_TransmitColors();
    (void)INDICATOR_set_mode(INDICATOR_INTERNET, INDICATOR_MODE_OFF);
    (void)INDICATOR_set_mode(INDICATOR_STATUS, INDICATOR_MODE_BREATHE);

    return load_best_available_program(FALSE);
}

extern "C" STATUS_E LUAU_RUNTIME_reload(BOOL rollback_first_b)
{
    return load_best_available_program(rollback_first_b);
}

extern "C" STATUS_E LUAU_RUNTIME_on_tick(const CLOCK_DATETIME_T* p_now_s)
{
    if (p_now_s == nullptr)
    {
        return STATUS_NULL_PTR;
    }
    if (vm_s.p_app_L == nullptr)
    {
        return STATUS_ERR;
    }

    if (vm_s.handlers_s.on_tick_ref == LUA_NOREF)
    {
        vm_s.saw_clean_tick_b = TRUE;
        maybe_promote_current_slot();
        return STATUS_OK;
    }

    TickThunkCtx ctx_s = { p_now_s };
    if (cpcall_with_watchdog(vm_s.p_app_L, on_tick_thunk, &ctx_s, "onTick") != LUA_OK)
    {
        recover_from_runtime_fault("onTick", nullptr);
        return STATUS_ERR;
    }

    vm_s.consecutive_faults_u8 = 0u;
    vm_s.saw_clean_tick_b = TRUE;
    maybe_promote_current_slot();
    step_incremental_gc();
    return STATUS_OK;
}

extern "C" STATUS_E LUAU_RUNTIME_on_render(FLOAT32 dt_sec_f32, BOOL* p_wants_frames_b)
{
    if (p_wants_frames_b != nullptr)
    {
        *p_wants_frames_b = FALSE;
    }
    if (vm_s.p_app_L == nullptr)
    {
        return STATUS_ERR;
    }

    if (vm_s.handlers_s.on_render_ref == LUA_NOREF)
    {
        vm_s.saw_clean_render_b = TRUE;
        maybe_promote_current_slot();
        return STATUS_OK;
    }

    RenderThunkCtx ctx_s = { dt_sec_f32, FALSE };
    if (cpcall_with_watchdog(vm_s.p_app_L, on_render_thunk, &ctx_s, "onRender") != LUA_OK)
    {
        BOOL recovered_b = FALSE;
        recover_from_runtime_fault("onRender", &recovered_b);
        if (recovered_b == TRUE)
        {
            (void)LUAU_RUNTIME_on_render(0.0f, p_wants_frames_b);
        }
        return STATUS_ERR;
    }

    if (p_wants_frames_b != nullptr)
    {
        *p_wants_frames_b = ctx_s.wants_frames_b;
    }

    vm_s.consecutive_faults_u8 = 0u;
    vm_s.saw_clean_render_b = TRUE;
    maybe_promote_current_slot();
    step_incremental_gc();
    return STATUS_OK;
}

extern "C" STATUS_E LUAU_RUNTIME_on_button(BUTTON_E button_e, BUTTON_EVENT_E action_e)
{
    if (vm_s.p_app_L == nullptr)
    {
        return STATUS_ERR;
    }
    if (vm_s.handlers_s.on_button_ref == LUA_NOREF)
    {
        return STATUS_OK;
    }

    const CHAR* p_btn_c = button_id_to_string(button_e);
    const CHAR* p_act_c = button_action_to_string(action_e);
    if (p_btn_c == nullptr || p_act_c == nullptr)
    {
        return STATUS_ERR_PARAM;
    }

    ButtonThunkCtx ctx_s = { p_btn_c, p_act_c };
    if (cpcall_with_watchdog(vm_s.p_app_L, on_button_thunk, &ctx_s, "onButton") != LUA_OK)
    {
        recover_from_runtime_fault("onButton", nullptr);
        return STATUS_ERR;
    }

    vm_s.consecutive_faults_u8 = 0u;
    step_incremental_gc();
    return STATUS_OK;
}

extern "C" STATUS_E LUAU_RUNTIME_on_ambient(UINT8 brightness_pct_u8)
{
    if (vm_s.p_app_L == nullptr)
    {
        return STATUS_ERR;
    }
    if (vm_s.handlers_s.on_ambient_ref == LUA_NOREF)
    {
        return STATUS_OK;
    }

    AmbientThunkCtx ctx_s = { brightness_pct_u8 };
    if (cpcall_with_watchdog(vm_s.p_app_L, on_ambient_thunk, &ctx_s, "onAmbient") != LUA_OK)
    {
        recover_from_runtime_fault("onAmbient", nullptr);
        return STATUS_ERR;
    }

    vm_s.consecutive_faults_u8 = 0u;
    step_incremental_gc();
    return STATUS_OK;
}

extern "C" STATUS_E LUAU_RUNTIME_on_net_state(const CLOCK_NET_STATE_T* p_state_s)
{
    if (p_state_s == nullptr)
    {
        return STATUS_NULL_PTR;
    }
    if (vm_s.p_app_L == nullptr)
    {
        return STATUS_ERR;
    }
    if (vm_s.handlers_s.on_net_state_ref == LUA_NOREF)
    {
        return STATUS_OK;
    }

    NetStateThunkCtx ctx_s = { p_state_s };
    if (cpcall_with_watchdog(vm_s.p_app_L, on_net_state_thunk, &ctx_s, "onNetState") != LUA_OK)
    {
        recover_from_runtime_fault("onNetState", nullptr);
        return STATUS_ERR;
    }

    vm_s.consecutive_faults_u8 = 0u;
    step_incremental_gc();
    return STATUS_OK;
}

extern "C" STATUS_E LUAU_RUNTIME_on_http(CLOCK_APP_HTTP_REQ_T* p_req_s)
{
    if (p_req_s == nullptr)
    {
        return STATUS_NULL_PTR;
    }

    p_req_s->p_resp_body_c   = nullptr;
    p_req_s->resp_body_len   = 0u;
    p_req_s->resp_status_u16 = 500u;

    if (vm_s.p_app_L == nullptr || vm_s.handlers_s.on_http_ref == LUA_NOREF)
    {
        populate_static_http_json(p_req_s, 501u, "{\"error\":\"onHttp_not_registered\"}");
        return STATUS_OK;
    }

    HttpThunkCtx ctx_s = {
        p_req_s,
        (p_req_s->p_method_c != nullptr) ? p_req_s->p_method_c : "GET",
        (p_req_s->p_path_c != nullptr) ? p_req_s->p_path_c : "/",
        (p_req_s->p_body_c != nullptr) ? p_req_s->p_body_c : "",
        (p_req_s->p_body_c != nullptr) ? p_req_s->body_len : 0u,
        FALSE,
        FALSE,
    };

    if (cpcall_with_watchdog(vm_s.p_app_L, on_http_thunk, &ctx_s, "onHttp") != LUA_OK)
    {
        if (p_req_s->p_resp_body_c != nullptr)
        {
            free(p_req_s->p_resp_body_c);
            p_req_s->p_resp_body_c = nullptr;
            p_req_s->resp_body_len = 0u;
        }
        populate_static_http_json(p_req_s, 500u, "{\"error\":\"luau_onHttp_fault\"}");
        recover_from_runtime_fault("onHttp", nullptr);
        return STATUS_ERR;
    }

    if (ctx_s.invalid_return_b == TRUE)
    {
        log_luau_error_fmt("onHttp must return HttpResponseTable.");
        populate_static_http_json(p_req_s, 500u, "{\"error\":\"invalid_onHttp_return\"}");
        recover_from_runtime_fault("onHttp", nullptr);
        return STATUS_ERR;
    }

    (void)lua_gc(vm_s.p_app_L, LUA_GCCOLLECT, 0);
    publish_diag_state();

    if (ctx_s.malloc_failed_b == TRUE)
    {
        p_req_s->resp_status_u16 = 500u;
        p_req_s->resp_body_len   = 0u;
        return STATUS_ERR;
    }

    vm_s.consecutive_faults_u8 = 0u;
    return STATUS_OK;
}

extern "C" const CHAR* LUAU_RUNTIME_get_active_slot_name(void)
{
    LuauSlotKind slot_e = LUAU_SLOT_UNINITIALIZED;
    portENTER_CRITICAL(&diag_spinlock_s);
    slot_e = published_slot_e;
    portEXIT_CRITICAL(&diag_spinlock_s);
    return slot_kind_to_name(slot_e);
}

extern "C" size_t LUAU_RUNTIME_get_recent_logs(CHAR* p_out_buf_c, size_t out_cap)
{
    if (p_out_buf_c == nullptr || out_cap == 0u)
    {
        return 0u;
    }

    p_out_buf_c[0] = '\0';

    UINT32 count_u32 = 0u;
    UINT32 head_u32  = 0u;

    portENTER_CRITICAL(&diag_spinlock_s);
    count_u32 = recent_log_count_u32;
    head_u32  = recent_log_head_u32;
    portEXIT_CRITICAL(&diag_spinlock_s);

    size_t written = 0u;
    UINT32 start_u32 = (head_u32 + LUAU_RECENT_LOG_LINES - count_u32) % LUAU_RECENT_LOG_LINES;
    CHAR line_c[LUAU_RECENT_LOG_LINE_BYTES] = {0};

    for (UINT32 i = 0u; i < count_u32; i++)
    {
        UINT32 slot_u32 = (start_u32 + i) % LUAU_RECENT_LOG_LINES;

        portENTER_CRITICAL(&diag_spinlock_s);
        memcpy(line_c, recent_logs_c[slot_u32], sizeof(line_c));
        portEXIT_CRITICAL(&diag_spinlock_s);

        line_c[sizeof(line_c) - 1u] = '\0';
        size_t line_len = strlen(line_c);

        if (i > 0u && written + 1u < out_cap)
        {
            p_out_buf_c[written++] = '\n';
        }

        if (written + 1u >= out_cap)
        {
            break;
        }

        size_t avail = (out_cap - 1u) - written;
        size_t copy_len = (line_len < avail) ? line_len : avail;
        memcpy(p_out_buf_c + written, line_c, copy_len);
        written += copy_len;
    }

    p_out_buf_c[written] = '\0';
    return written;
}

extern "C" void LUAU_RUNTIME_get_heap_usage(
    size_t* p_live_bytes,
    size_t* p_peak_bytes,
    size_t* p_limit_bytes
)
{
    size_t live = 0u;
    size_t peak = 0u;

    portENTER_CRITICAL(&diag_spinlock_s);
    live = published_live_bytes;
    peak = published_peak_bytes;
    portEXIT_CRITICAL(&diag_spinlock_s);

    if (p_live_bytes != nullptr)
    {
        *p_live_bytes = live;
    }
    if (p_peak_bytes != nullptr)
    {
        *p_peak_bytes = peak;
    }
    if (p_limit_bytes != nullptr)
    {
        *p_limit_bytes = LUAU_HEAP_LIMIT_BYTES;
    }
}
