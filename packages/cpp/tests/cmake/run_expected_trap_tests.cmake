if(NOT DEFINED AFD_TESTS_BIN)
    message(FATAL_ERROR "AFD_TESTS_BIN is required")
endif()

function(run_probe mode expected_message)
    set(cmd)
    if(DEFINED AFD_EMULATOR AND NOT AFD_EMULATOR STREQUAL "")
        list(APPEND cmd ${AFD_EMULATOR})
    endif()
    list(APPEND cmd "${AFD_TESTS_BIN}" "--afd-trap-probe=${mode}")

    execute_process(
        COMMAND ${cmd}
        RESULT_VARIABLE result
        OUTPUT_VARIABLE stdout
        ERROR_VARIABLE stderr)

    if(result EQUAL 0)
        message(
            FATAL_ERROR
                "probe '${mode}' exited 0 instead of aborting\nstdout:\n${stdout}\nstderr:\n${stderr}")
    endif()

    set(combined "${stdout}${stderr}")
    if(NOT combined MATCHES "${expected_message}")
        message(
            FATAL_ERROR
                "probe '${mode}' exited '${result}' without expected message '${expected_message}'\n"
                "stdout:\n${stdout}\nstderr:\n${stderr}")
    endif()
endfunction()

run_probe("value" "afd::Expected: value\\(\\) called on an error")
run_probe("value-const" "afd::Expected: value\\(\\) called on an error")
run_probe("value-rvalue" "afd::Expected: value\\(\\) called on an error")
run_probe("deref" "afd::Expected: value\\(\\) called on an error")
run_probe("error" "afd::Expected: error\\(\\) called on a value")
run_probe("error-rvalue" "afd::Expected: error\\(\\) called on a value")
if(AFD_ENABLE_EXCEPTIONS)
    run_probe("valueless-error" "afd::Expected: error\\(\\) called on a value")
    run_probe("valueless-and-then" "afd::Expected: error\\(\\) called on a value")
endif()
