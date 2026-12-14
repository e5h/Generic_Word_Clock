set(LUAU_NOEXCEPT_SRCS
    "Common/src/BytecodeWire.cpp"
    "Common/src/TimeTrace.cpp"
    "Ast/src/Confusables.cpp"
    "Ast/src/Cst.cpp"
    "Ast/src/Location.cpp"
    "VM/src/lapi.cpp"
    "VM/src/laux.cpp"
    "VM/src/lbaselib.cpp"
    "VM/src/lbitlib.cpp"
    "VM/src/lbuffer.cpp"
    "VM/src/lbuflib.cpp"
    "VM/src/lbuiltins.cpp"
    "VM/src/lclass.cpp"
    "VM/src/lclasslib.cpp"
    "VM/src/lcorolib.cpp"
    "VM/src/ldblib.cpp"
    "VM/src/ldebug.cpp"
    "VM/src/ldo.cpp"
    "VM/src/lfunc.cpp"
    "VM/src/lgc.cpp"
    "VM/src/lgcdebug.cpp"
    "VM/src/linit.cpp"
    "VM/src/lmathlib.cpp"
    "VM/src/lmem.cpp"
    "VM/src/lnumprint.cpp"
    "VM/src/lobject.cpp"
    "VM/src/loslib.cpp"
    "VM/src/lperf.cpp"
    "VM/src/lstate.cpp"
    "VM/src/lstring.cpp"
    "VM/src/lstrlib.cpp"
    "VM/src/ltable.cpp"
    "VM/src/ltablib.cpp"
    "VM/src/ltm.cpp"
    "VM/src/ludata.cpp"
    "VM/src/lutf8lib.cpp"
    "VM/src/lveclib.cpp"
    "VM/src/lvmexecute.cpp"
    "VM/src/lvmload.cpp"
    "VM/src/lvmutils.cpp"
)

idf_component_register(
    SRCS
        "Common/src/StringUtils.cpp"
        "Ast/src/Allocator.cpp"
        "Ast/src/Ast.cpp"
        "Ast/src/Lexer.cpp"
        "Ast/src/Parser.cpp"
        "Bytecode/src/BytecodeBuilder.cpp"
        "Compiler/src/BuiltinFolding.cpp"
        "Compiler/src/Builtins.cpp"
        "Compiler/src/Compiler.cpp"
        "Compiler/src/ConstantFolding.cpp"
        "Compiler/src/CostModel.cpp"
        "Compiler/src/lcode.cpp"
        "Compiler/src/TableShape.cpp"
        "Compiler/src/Types.cpp"
        "Compiler/src/ValueTracking.cpp"
        ${LUAU_NOEXCEPT_SRCS}

    INCLUDE_DIRS
        "Common/include"
        "Ast/include"
        "Bytecode/include"
        "Compiler/include"
        "VM/include"

    PRIV_INCLUDE_DIRS
        "Compiler/src"
        "VM/src"
)

set_source_files_properties(${LUAU_NOEXCEPT_SRCS} PROPERTIES COMPILE_OPTIONS "-fno-exceptions")

target_compile_definitions(${COMPONENT_LIB} PUBLIC
    LUA_USE_LONGJMP=1
    LUAI_MAXCCALLS=32
    LUA_UTAG_LIMIT=16
    LUA_LUTAG_LIMIT=16
    LUA_MEMORY_CATEGORIES=16
    LUA_EXECUTION_CALLBACK_STORAGE=64
)

target_compile_definitions(${COMPONENT_LIB} PRIVATE
    NDEBUG=1
)

target_compile_options(${COMPONENT_LIB} PRIVATE
    -std=gnu++17
    -Os
    -fno-rtti
    -Wno-sign-compare
    -Wno-unused-parameter
    -Wno-format
    -Wno-missing-field-initializers
    -Wno-implicit-fallthrough
    -Wno-maybe-uninitialized
    -Wno-type-limits
)
