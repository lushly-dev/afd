# libFuzzer targets for code that handles untrusted input (quality review Theme 5).
#
# With a compiler that supports -fsanitize=fuzzer (Clang on Linux), the libraries (afd and
# afd_mcp_stdio) are instrumented with -fsanitize=fuzzer-no-link,address,undefined in the parent
# CMakeLists.txt and each target is linked as a libFuzzer binary; CI runs each for a fixed time.
# Elsewhere (Apple Clang, GCC, MSVC) each target is built with standalone_main.cpp, which replays
# the seed corpus, so the targets still compile and run.
if(NOT DEFINED AFD_HAS_LIBFUZZER)
    set(AFD_HAS_LIBFUZZER FALSE)
endif()

set(afd_fuzz_targets approval frontmatter journal parse_bounded pipeline schema similarity wire)
if(AFD_BUILD_MCP_STDIO)
    list(APPEND afd_fuzz_targets mcp_stdio)
endif()

foreach(target ${afd_fuzz_targets})
    set(name afd_fuzz_${target})
    set(extra_sources)
    if(target STREQUAL "frontmatter")
        list(APPEND extra_sources ${PROJECT_SOURCE_DIR}/src/mcp_stdio/frontmatter.cpp
                                  ${PROJECT_SOURCE_DIR}/src/mcp_stdio/frontmatter_scalar.cpp)
    endif()
    if(AFD_HAS_LIBFUZZER)
        add_executable(${name} fuzz_${target}.cpp ${extra_sources})
        set_target_properties(${name} PROPERTIES AFD_IS_FUZZ_TARGET TRUE)
        target_compile_options(${name} PRIVATE -fsanitize=fuzzer,address,undefined
                                               -fno-omit-frame-pointer)
        target_link_options(${name} PRIVATE -fsanitize=fuzzer,address,undefined)
    else()
        add_executable(${name} fuzz_${target}.cpp ${extra_sources} standalone_main.cpp)
    endif()
    if(target STREQUAL "frontmatter")
        target_include_directories(${name} PRIVATE ${PROJECT_SOURCE_DIR}/src)
    endif()
    if(target STREQUAL "mcp_stdio")
        target_link_libraries(${name} PRIVATE afd::mcp_stdio)
    else()
        target_link_libraries(${name} PRIVATE afd::afd)
    endif()
    afd_configure_target(${name})
    if(BUILD_TESTING OR AFD_BUILD_TESTS)
        # Replaying the seed corpus is a regression test either way.
        add_test(NAME ${name}_corpus COMMAND ${name} ${CMAKE_CURRENT_SOURCE_DIR}/corpus/${target})
    endif()
endforeach()
