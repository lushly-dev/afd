//! The `umbel` binary: the command line of [`umbel::cli`].

fn main() {
    umbel::cli::run_main(None, |builder| builder);
}
