# vcpkg overlay port for afd-cpp (static-only C++20 library).
#
# Usage (from a repository checkout or after downloading a cpp-v<version> release tarball):
#   vcpkg install afd-cpp --overlay-ports=path/to/packages/cpp/packaging/vcpkg/ports
#
# For local development before a release archive is published, set AFD_VCPKG_SOURCE_PATH
# to the local `packages/cpp` directory (for example via vcpkg's VCPKG_ENV_PASSTHROUGH).
vcpkg_check_linkage(ONLY_STATIC_LIBRARY)

if(DEFINED ENV{AFD_VCPKG_SOURCE_PATH} AND EXISTS "$ENV{AFD_VCPKG_SOURCE_PATH}/CMakeLists.txt")
    set(SOURCE_PATH "$ENV{AFD_VCPKG_SOURCE_PATH}")
else()
    # Tag cpp-v0.3.0 predates the standalone afd-cpp-<version>.tar.gz release asset (added for
    # cpp-v0.4.0+ by publish-cpp.yml), so fetch the tagged GitHub archive and build packages/cpp.
    vcpkg_from_github(
        OUT_SOURCE_PATH REPO_ROOT
        REPO lushly-dev/afd
        REF "cpp-v${VERSION}"
        SHA512 ee27ee5706aafa1c4b3fda608bc57b6a515f6a66e4e14afabba8a0ee12f524ceae39c3c2583c545a37b18a975948c9e188e6189e6b434989168dfbc28331f36a
        HEAD_REF main
    )
    set(SOURCE_PATH "${REPO_ROOT}/packages/cpp")
endif()

vcpkg_check_features(
    OUT_FEATURE_OPTIONS FEATURE_OPTIONS
    FEATURES
        mcp-stdio AFD_BUILD_MCP_STDIO
)

set(AFD_EXCEPTIONS_OPTION ON)
if("no-exceptions" IN_LIST FEATURES)
    file(READ "${SOURCE_PATH}/CMakeLists.txt" AFD_CMAKELISTS)
    string(FIND "${AFD_CMAKELISTS}" "AFD_ENABLE_EXCEPTIONS" AFD_HAS_EXCEPTIONS_OPTION)
    if(AFD_HAS_EXCEPTIONS_OPTION EQUAL -1)
        message(FATAL_ERROR "afd-cpp[no-exceptions] requires afd-cpp >= 0.4.0, --head, or AFD_VCPKG_SOURCE_PATH")
    endif()
    set(AFD_EXCEPTIONS_OPTION OFF)
endif()

vcpkg_cmake_configure(
    SOURCE_PATH "${SOURCE_PATH}"
    OPTIONS
        -DAFD_BUILD_TESTS=OFF
        -DAFD_BUILD_EXAMPLES=OFF
        -DAFD_BUILD_BENCHMARKS=OFF
        -DAFD_BUILD_FUZZERS=OFF
        -DAFD_INSTALL=ON
        -DAFD_USE_SYSTEM_JSON=ON
        -DAFD_ENABLE_EXCEPTIONS=${AFD_EXCEPTIONS_OPTION}
        ${FEATURE_OPTIONS}
)

vcpkg_cmake_install()
vcpkg_cmake_config_fixup(PACKAGE_NAME afd CONFIG_PATH lib/cmake/afd)

file(REMOVE_RECURSE "${CURRENT_PACKAGES_DIR}/debug/include")

if(EXISTS "${SOURCE_PATH}/LICENSE")
    vcpkg_install_copyright(FILE_LIST "${SOURCE_PATH}/LICENSE")
elseif(EXISTS "${SOURCE_PATH}/../../LICENSE")
    vcpkg_install_copyright(FILE_LIST "${SOURCE_PATH}/../../LICENSE")
endif()
