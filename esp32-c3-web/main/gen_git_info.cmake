execute_process(
    COMMAND git describe --tags --always
    WORKING_DIRECTORY "${SRC_DIR}"
    OUTPUT_VARIABLE WC_GIT_DESCRIBE
    OUTPUT_STRIP_TRAILING_WHITESPACE
    ERROR_QUIET
)
if(NOT WC_GIT_DESCRIBE)
    set(WC_GIT_DESCRIBE "unknown")
endif()

execute_process(
    COMMAND git rev-parse --short=8 HEAD
    WORKING_DIRECTORY "${SRC_DIR}"
    OUTPUT_VARIABLE WC_GIT_SHA
    OUTPUT_STRIP_TRAILING_WHITESPACE
    ERROR_QUIET
)
if(NOT WC_GIT_SHA)
    set(WC_GIT_SHA "unknown")
endif()

execute_process(
    COMMAND git rev-list --count HEAD
    WORKING_DIRECTORY "${SRC_DIR}"
    OUTPUT_VARIABLE WC_GIT_COUNT
    OUTPUT_STRIP_TRAILING_WHITESPACE
    ERROR_QUIET
)
if(NOT WC_GIT_COUNT MATCHES "^[0-9]+$")
    set(WC_GIT_COUNT 0)
endif()

execute_process(
    COMMAND git status --porcelain
    WORKING_DIRECTORY "${SRC_DIR}"
    OUTPUT_VARIABLE WC_GIT_STATUS
    OUTPUT_STRIP_TRAILING_WHITESPACE
    ERROR_QUIET
)
if(WC_GIT_STATUS STREQUAL "")
    set(WC_GIT_DIRTY 0)
else()
    set(WC_GIT_DIRTY 1)
endif()

set(NEW_HEADER
"#ifndef WC_BUILD_GIT_INFO_H
#define WC_BUILD_GIT_INFO_H

#define WC_GIT_DESCRIBE \"${WC_GIT_DESCRIBE}\"
#define WC_GIT_SHA \"${WC_GIT_SHA}\"
#define WC_GIT_COMMIT_COUNT (${WC_GIT_COUNT}u)
#define WC_GIT_DIRTY (${WC_GIT_DIRTY})

#endif
")

get_filename_component(OUT_DIR "${OUT_FILE}" DIRECTORY)
file(MAKE_DIRECTORY "${OUT_DIR}")

set(WRITE_NEEDED TRUE)
if(EXISTS "${OUT_FILE}")
    file(READ "${OUT_FILE}" OLD_HEADER)
    if(OLD_HEADER STREQUAL NEW_HEADER)
        set(WRITE_NEEDED FALSE)
    endif()
endif()

if(WRITE_NEEDED)
    file(WRITE "${OUT_FILE}" "${NEW_HEADER}")
endif()
