//! Docker prints a container's size with three digits, so 999.6 MB is `1e+03MB`.

use loam_os_host::runtime::parse_size;

#[test]
fn a_size_below_the_rounding_step_is_read() {
    assert_eq!(parse_size("999MB"), Some(999_000_000));
}

#[test]
fn a_size_docker_rounds_up_to_an_exponent_is_read() {
    for (printed, bytes) in [
        ("1e+03kB", 1_000_000),
        ("1e+03MB", 1_000_000_000),
        ("1e+03GB", 1_000_000_000_000),
    ] {
        assert_eq!(
            parse_size(printed),
            Some(bytes),
            "the size Docker printed as {printed} was not read"
        );
    }
}
