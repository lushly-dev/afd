cmake_minimum_required(VERSION 3.25)

project(
    afd
    VERSION 0.3.0
    DESCRIPTION "Agent-First Development (AFD) core for C++"
    HOMEPAGE_URL "https://github.com/lushly-dev/afd"
    LANGUAGES CXX)

option(AFD_BUILD_TESTS "Build the afd-cpp tests" ${PROJECT_IS_TOP_LEVEL})
option(AFD_BUILD_BENCHMARKS "Build the manual performance benchmarks" OFF)
option(AFD_BUILD_EXAMPLES "Build packages/cpp/examples" ${PROJECT_IS_TOP_LEVEL})
option(AFD_INSTALL "Generate install rules and the afd CMake package" ${PROJECT_IS_TOP_LEVEL})
option(AFD_WARNINGS_AS_ERRORS "Treat compiler warnings as errors" OFF)
option(AFD_BUILD_FUZZERS "Build the fuzz targets (libFuzzer with Clang, corpus replay elsewhere)" OFF)
option(AFD_USE_SYSTEM_JSON "Require nlohmann_json from find_package instead of downloading it" OFF)
set(AFD_VERIFY_CLANG_CL_VERSION
    ""
    CACHE STRING
          "Require this exact Clang 21+ version with the MSVC frontend for regression CI")
mark_as_advanced(AFD_VERIFY_CLANG_CL_VERSION)
if(EMSCRIPTEN)
    set(afd_threads_default OFF)
    set(afd_exceptions_default OFF)
else()
    set(afd_threads_default ON)
    set(afd_exceptions_default ON)
endif()
option(AFD_ENABLE_THREADS "Build ThreadTaskRunner (std::thread)" ${afd_threads_default})
option(AFD_ENABLE_EXCEPTIONS "Build afd-cpp with C++ exceptions enabled" ${afd_exceptions_default})
option(AFD_ENABLE_RTTI "Build afd-cpp with C++ RTTI enabled" ON)
# The MCP stdio server (afd/mcp_stdio.hpp), a separate target: afd::afd stays transport-free.
option(AFD_BUILD_MCP_STDIO "Build the afd::mcp_stdio target, an MCP server over stdio" OFF)
option(AFD_JOURNAL_FILE "Build FileJournalSink (afd/journal_file.hpp), which uses std::filesystem" ON)
option(AFD_MACRO_HYGIENE_CHECK
       "Force-include common macro collisions (windows.h min/max, AssertMacros.h check/verify/require)"
       OFF)

# Standard C++ everywhere (-std=c++20, not gnu++20), for every target in this project.
set(CMAKE_CXX_EXTENSIONS OFF)

list(APPEND CMAKE_MODULE_PATH ${CMAKE_CURRENT_SOURCE_DIR}/cmake)
include(AfdTargetOptions)
afd_require_supported_compiler("${CMAKE_CXX_COMPILER_ID}" "${CMAKE_CXX_COMPILER_VERSION}")
if(AFD_VERIFY_CLANG_CL_VERSION)
    afd_require_clang_cl_regression_toolchain(
        "${CMAKE_CXX_COMPILER_ID}" "${CMAKE_CXX_COMPILER_VERSION}"
        "${CMAKE_CXX_COMPILER_FRONTEND_VARIANT}" "${AFD_VERIFY_CLANG_CL_VERSION}")
    message(
        STATUS
            "Verified clang-cl regression toolchain: ${CMAKE_CXX_COMPILER_ID} ${CMAKE_CXX_COMPILER_VERSION}, ${CMAKE_CXX_COMPILER_FRONTEND_VARIANT} frontend")
endif()
include(AfdDependencies)

configure_file(cmake/version.hpp.in ${CMAKE_CURRENT_BINARY_DIR}/include/afd/version.hpp @ONLY)

if(AFD_BUILD_FUZZERS)
    include(CheckCXXSourceCompiles)
    if(MSVC)
        set(AFD_HAS_LIBFUZZER FALSE)
    else()
        set(CMAKE_REQUIRED_FLAGS "-fsanitize=fuzzer")
        check_cxx_source_compiles(
            "#include <cstddef>
             #include <cstdint>
             extern \"C\" int LLVMFuzzerTestOneInput(const std::uint8_t*, std::size_t) { return 0; }"
            AFD_HAS_LIBFUZZER)
        unset(CMAKE_REQUIRED_FLAGS)
    endif()
endif()

# afd-cpp is static-only: its public surface exposes STL and nlohmann::json value types, so
# shared-library ABI stability across compilers/CRTs is not supported. Explicit STATIC ignores
# a parent project's BUILD_SHARED_LIBS, while PIC lets consumers link afd into shared libraries.
add_library(
    afd STATIC
    src/actor.cpp
    src/approval.cpp
    src/approval_display.cpp
    src/atomic_guard.cpp
    src/batch.cpp
    src/batch_execution.cpp
    src/bootstrap.cpp
    src/canonical_json.cpp
    src/command.cpp
    src/context_fields.cpp
    src/contexts.cpp
    src/contract.cpp
    src/detail/json_io.cpp
    src/direct_client.cpp
    src/dispatch_id.cpp
    src/errors.cpp
    src/expected.cpp
    src/handoff.cpp
    src/idempotency.cpp
    src/journal.cpp
    src/journal_replay.cpp
    src/json.cpp
    src/mcp.cpp
    src/meta_keys.cpp
    src/metadata.cpp
    src/middleware.cpp
    src/output_budget.cpp
    src/pipeline.cpp
    src/pipeline_execution.cpp
    src/registry.cpp
    src/result.cpp
    src/runtime.cpp
    src/schema.cpp
    src/similarity.cpp
    src/stream_execution.cpp
    src/streaming.cpp
    src/telemetry.cpp
    src/version.cpp)
add_library(afd::afd ALIAS afd)
if(AFD_JOURNAL_FILE)
    target_sources(afd PRIVATE src/journal_file.cpp)
    target_compile_definitions(afd PUBLIC AFD_JOURNAL_FILE=1)
else()
    target_compile_definitions(afd PUBLIC AFD_JOURNAL_FILE=0)
endif()
target_compile_features(afd PUBLIC cxx_std_20)
include(GNUInstallDirs)
set_target_properties(afd PROPERTIES EXPORT_NAME afd POSITION_INDEPENDENT_CODE ON)
target_include_directories(
    afd
    PUBLIC $<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/include>
           $<BUILD_INTERFACE:${CMAKE_CURRENT_BINARY_DIR}/include>
           $<INSTALL_INTERFACE:${CMAKE_INSTALL_INCLUDEDIR}>
    PRIVATE ${CMAKE_CURRENT_SOURCE_DIR}/src)
target_link_libraries(afd PUBLIC nlohmann_json::nlohmann_json)
if(WIN32)
    # `BCryptGenRandom`, the entropy source of dispatch and trace ids on Windows (src/dispatch_id.cpp).
    target_link_libraries(afd PRIVATE bcrypt)
endif()
if(AFD_ENABLE_EXCEPTIONS)
    target_compile_definitions(afd PUBLIC AFD_ENABLE_EXCEPTIONS=1)
else()
    target_compile_definitions(afd PUBLIC AFD_ENABLE_EXCEPTIONS=0 JSON_NOEXCEPTION)
    if(MSVC)
        target_compile_definitions(afd PUBLIC _HAS_EXCEPTIONS=0)
        target_compile_options(afd PUBLIC /EHs-c-)
    else()
        target_compile_options(afd PUBLIC -fno-exceptions)
    endif()
endif()
if(AFD_ENABLE_RTTI)
    target_compile_definitions(afd PUBLIC AFD_ENABLE_RTTI=1)
else()
    target_compile_definitions(afd PUBLIC AFD_ENABLE_RTTI=0)
    if(MSVC)
        target_compile_options(afd PUBLIC /GR-)
    else()
        target_compile_options(afd PUBLIC -fno-rtti)
    endif()
endif()
if(AFD_ENABLE_THREADS)
    find_package(Threads REQUIRED)
    target_link_libraries(afd PUBLIC Threads::Threads)
    target_compile_definitions(afd PUBLIC AFD_ENABLE_THREADS=1)
else()
    target_compile_definitions(afd PUBLIC AFD_ENABLE_THREADS=0)
endif()
afd_configure_target(afd)
if(AFD_MACRO_HYGIENE_CHECK)
    afd_apply_macro_hygiene(afd)
endif()
if(AFD_BUILD_FUZZERS AND AFD_HAS_LIBFUZZER)
    # Instrument the library itself with libFuzzer coverage and ASan/UBSan so fuzzing explores
    # afd internals, not just the harness entry points (#1767).
    target_compile_options(afd PRIVATE -fsanitize=fuzzer-no-link,address,undefined
                                       -fno-omit-frame-pointer)
    target_link_options(
        afd INTERFACE $<$<NOT:$<BOOL:$<TARGET_PROPERTY:AFD_IS_FUZZ_TARGET>>>:-fsanitize=fuzzer-no-link>
        -fsanitize=address,undefined)
endif()

if(AFD_BUILD_MCP_STDIO)
    if(NOT AFD_ENABLE_THREADS)
        message(FATAL_ERROR "AFD_BUILD_MCP_STDIO needs AFD_ENABLE_THREADS: the server reads "
                            "cancellations on a thread of its own")
    endif()
    add_library(afd_mcp_stdio STATIC src/mcp_stdio/frontmatter.cpp src/mcp_stdio/frontmatter_scalar.cpp
                                     src/mcp_stdio/resources.cpp src/mcp_stdio/server.cpp
                                     src/mcp_stdio/subscriptions.cpp src/mcp_stdio/tools.cpp
                                     src/mcp_stdio/uri_template.cpp)
    add_library(afd::mcp_stdio ALIAS afd_mcp_stdio)
    set_target_properties(afd_mcp_stdio PROPERTIES EXPORT_NAME mcp_stdio
                                                   POSITION_INDEPENDENT_CODE ON)
    target_include_directories(afd_mcp_stdio PRIVATE ${CMAKE_CURRENT_SOURCE_DIR}/src)
    target_link_libraries(afd_mcp_stdio PUBLIC afd::afd)
    afd_configure_target(afd_mcp_stdio)
    if(AFD_MACRO_HYGIENE_CHECK)
        afd_apply_macro_hygiene(afd_mcp_stdio)
    endif()
    if(AFD_BUILD_FUZZERS AND AFD_HAS_LIBFUZZER)
        target_compile_options(afd_mcp_stdio PRIVATE -fsanitize=fuzzer-no-link,address,undefined
                                                     -fno-omit-frame-pointer)
    endif()
endif()

if(AFD_BUILD_TESTS)
    enable_testing()
    add_subdirectory(tests)
endif()

if(AFD_BUILD_EXAMPLES)
    add_subdirectory(examples)
endif()

if(AFD_BUILD_BENCHMARKS)
    add_subdirectory(benchmarks)
endif()

# Install: the library, its headers (including the generated version.hpp), and a CMake package
# so consumers can `find_package(afd 0.3 CONFIG REQUIRED)` and link `afd::afd`.
if(AFD_INSTALL)
    include(CMakePackageConfigHelpers)
    set(AFD_INSTALL_CMAKEDIR ${CMAKE_INSTALL_LIBDIR}/cmake/afd)
    set(afd_install_targets afd)
    if(AFD_BUILD_MCP_STDIO)
        list(APPEND afd_install_targets afd_mcp_stdio)
    else()
        list(APPEND afd_header_exclude PATTERN mcp_stdio.hpp EXCLUDE)
    endif()
    install(TARGETS ${afd_install_targets} EXPORT afdTargets
            ARCHIVE DESTINATION ${CMAKE_INSTALL_LIBDIR}
            LIBRARY DESTINATION ${CMAKE_INSTALL_LIBDIR}
            RUNTIME DESTINATION ${CMAKE_INSTALL_BINDIR})
    if(NOT AFD_JOURNAL_FILE)
        list(APPEND afd_header_exclude PATTERN journal_file.hpp EXCLUDE)
    endif()
    install(DIRECTORY include/afd ${CMAKE_CURRENT_BINARY_DIR}/include/afd
            DESTINATION ${CMAKE_INSTALL_INCLUDEDIR} ${afd_header_exclude})
    install(EXPORT afdTargets NAMESPACE afd:: DESTINATION ${AFD_INSTALL_CMAKEDIR})
    configure_package_config_file(cmake/afdConfig.cmake.in ${CMAKE_CURRENT_BINARY_DIR}/afdConfig.cmake
                                  INSTALL_DESTINATION ${AFD_INSTALL_CMAKEDIR})
    # 0.x: only the same minor version is compatible, as semver treats 0.x minors as breaking.
    write_basic_package_version_file(${CMAKE_CURRENT_BINARY_DIR}/afdConfigVersion.cmake
                                     COMPATIBILITY SameMinorVersion)
    install(FILES ${CMAKE_CURRENT_BINARY_DIR}/afdConfig.cmake
                  ${CMAKE_CURRENT_BINARY_DIR}/afdConfigVersion.cmake
            DESTINATION ${AFD_INSTALL_CMAKEDIR})
endif()

if(AFD_BUILD_FUZZERS)
    enable_testing()
    add_subdirectory(fuzz)
endif()
