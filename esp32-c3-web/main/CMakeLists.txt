idf_component_register(
    SRCS
        "ambient.c"
        "build_info.c"
        "button.c"
        "indicator.c"
        "lib_timer.c"
        "luau_runtime.cpp"
        "main.c"
        "networking.c"
        "portal_http.c"
        "rgb_rmt.c"
        "rtc.c"
        "serial_cmd.c"
        "shell_config.c"
        "shell_rpc.c"
        "storage.c"

    INCLUDE_DIRS "."

    PRIV_REQUIRES
        app_update
        driver
        esp_adc
        esp_app_format
        esp_event
        esp_http_server
        esp_netif
        esp_partition
        esp_timer
        esp_wifi
        hal
        json
        luau
        lwip
        mbedtls
        nvs_flash
        spi_flash
)

set(WC_GEN_GIT_DIR "${CMAKE_CURRENT_BINARY_DIR}/generated")
set(WC_GEN_GIT_HDR "${WC_GEN_GIT_DIR}/build_git_info.h")

add_custom_target(wc_gen_git_info ALL
    COMMAND "${CMAKE_COMMAND}"
        "-DSRC_DIR=${CMAKE_CURRENT_SOURCE_DIR}"
        "-DOUT_FILE=${WC_GEN_GIT_HDR}"
        -P "${CMAKE_CURRENT_SOURCE_DIR}/gen_git_info.cmake"
    BYPRODUCTS "${WC_GEN_GIT_HDR}"
    COMMENT "Checking git metadata for build_info"
    VERBATIM
)

target_include_directories(${COMPONENT_LIB} PRIVATE "${WC_GEN_GIT_DIR}")
add_dependencies(${COMPONENT_LIB} wc_gen_git_info)
