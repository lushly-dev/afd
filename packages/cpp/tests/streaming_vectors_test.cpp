#include <fstream>
#include <memory>
#include <string>
#include <vector>

#include <afd/afd.hpp>
#include <doctest.h>

namespace streaming_vectors_test {

afd::Json load_vectors(const char* filename) {
    const std::string path = std::string(AFD_VECTORS_DIR) + "/" + filename;
    std::ifstream in(path);
    REQUIRE_MESSAGE(in.good(), "could not open " << path);
    return afd::Json::parse(in);
}

afd::StreamChunk to_chunk(const afd::Json& raw) {
    const std::string type = raw.at("type").get<std::string>();
    if (type == "progress") {
        afd::ProgressChunk opts;
        if (raw.contains("message")) {
            opts.message = raw.at("message").get<std::string>();
        }
        return afd::create_progress_chunk(raw.at("progress").get<double>(), std::move(opts));
    }
    if (type == "data") {
        return afd::create_data_chunk(raw.at("data"), raw.at("index").get<std::int64_t>(),
                                      raw.at("isLast").get<bool>());
    }
    if (type == "complete") {
        return afd::create_complete_chunk(raw.at("totalChunks").get<std::int64_t>(),
                                          raw.at("totalDurationMs").get<double>());
    }
    const auto& err_val = raw.at("error");
    afd::ErrorOptions err_opts;
    if (err_val.contains("suggestion")) {
        err_opts.suggestion = err_val.at("suggestion").get<std::string>();
    }
    if (err_val.contains("retryable")) {
        err_opts.retryable = err_val.at("retryable").get<bool>();
    }
    return afd::create_error_chunk(
        afd::create_error(err_val.at("code").get<std::string>(),
                          err_val.at("message").get<std::string>(), std::move(err_opts)),
        raw.at("chunksBeforeError").get<std::int64_t>(), raw.at("recoverable").get<bool>());
}

} // namespace streaming_vectors_test

TEST_CASE("spec/vectors/streaming.json: executor") {
    const afd::Json vectors = streaming_vectors_test::load_vectors("streaming.json");
    for (const auto& tc : vectors.at("executor")) {
        const std::string id = tc.at("id").get<std::string>();
        INFO("case: " << id);

        auto clock = std::make_shared<afd::ManualClock>();
        afd::CancellationSource caller;
        if (tc.value("preCancelled", false)) {
            caller.cancel();
        }
        const bool cancel_during = tc.value("cancelDuringExecution", false);
        const double delay_ms = tc.contains("delayMs") ? tc.at("delayMs").get<double>() : 0.0;
        const auto& behavior = tc.at("behavior");
        const std::string kind = behavior.at("kind").get<std::string>();

        bool called = false;
        const afd::CommandExecutor executor = [&](std::string_view, const afd::Json&,
                                                  afd::CommandContext&) -> afd::CommandResult {
            called = true;
            if (delay_ms > 0.0) {
                clock->advance(delay_ms);
            }
            if (cancel_during) {
                caller.cancel();
            }
            if (kind == "success") {
                return afd::success(behavior.at("data"));
            }
            if (kind == "failure") {
                const auto& err_val = behavior.at("error");
                afd::ErrorOptions opts;
                if (err_val.contains("suggestion")) {
                    opts.suggestion = err_val.at("suggestion").get<std::string>();
                }
                if (err_val.contains("retryable")) {
                    opts.retryable = err_val.at("retryable").get<bool>();
                }
                return afd::failure(afd::create_error(err_val.at("code").get<std::string>(),
                                                      err_val.at("message").get<std::string>(),
                                                      std::move(opts)));
            }
            afd::CommandResult res;
            res.success = false;
            return res;
        };

        afd::CommandContext ctx;
        ctx.cancellation = caller.token();
        afd::StreamOptions options;
        options.clock = clock;
        if (tc.contains("timeoutMs")) {
            options.timeout = tc.at("timeoutMs").get<double>();
        }

        const auto chunks =
            afd::execute_stream("item-stream", afd::Json::object(), executor, ctx, options);

        const auto& exp = tc.at("expect");
        CHECK(called == exp.at("commandCalled").get<bool>());
        REQUIRE(chunks.size() == exp.at("chunks").size());

        for (std::size_t i = 0; i < chunks.size(); ++i) {
            const afd::Json wire = chunks[i];
            const auto& exp_chunk = exp.at("chunks").at(i);
            CHECK(wire.at("type") == exp_chunk.at("type"));
            if (const auto* d = std::get_if<afd::DataChunk>(&chunks[i])) {
                CHECK(d->data == exp_chunk.at("data"));
                CHECK(d->index == exp_chunk.at("index").get<std::int64_t>());
                CHECK(d->is_last == exp_chunk.at("isLast").get<bool>());
            } else if (const auto* c = std::get_if<afd::CompleteChunk>(&chunks[i])) {
                CHECK(c->total_chunks == exp_chunk.at("totalChunks").get<std::int64_t>());
                CHECK(c->total_duration_ms >= 0.0);
            } else if (const auto* e = std::get_if<afd::ErrorChunk>(&chunks[i])) {
                CHECK(e->error.code == exp_chunk.at("errorCode").get<std::string>());
                CHECK(e->chunks_before_error ==
                      exp_chunk.at("chunksBeforeError").get<std::int64_t>());
                CHECK(e->recoverable == exp_chunk.at("recoverable").get<bool>());
                if (exp_chunk.contains("retryable")) {
                    CHECK(e->error.retryable == exp_chunk.at("retryable").get<bool>());
                }
                if (exp_chunk.contains("recovery")) {
                    const afd::Json actual_rec = wire.at("error").contains("recovery")
                                                     ? wire.at("error").at("recovery")
                                                     : afd::Json(nullptr);
                    CHECK(actual_rec == exp_chunk.at("recovery"));
                }
                if (exp_chunk.contains("hasResumeFrom")) {
                    CHECK(e->resume_from.has_value() == exp_chunk.at("hasResumeFrom").get<bool>());
                }
            }
        }
    }
}

TEST_CASE("spec/vectors/streaming.json: consumer") {
    const afd::Json vectors = streaming_vectors_test::load_vectors("streaming.json");
    for (const auto& tc : vectors.at("consumer")) {
        const std::string id = tc.at("id").get<std::string>();
        INFO("case: " << id);

        std::vector<afd::StreamChunk> chunks;
        for (const auto& raw : tc.at("chunks")) {
            chunks.push_back(streaming_vectors_test::to_chunk(raw));
        }

        int data_count = 0;
        int progress_count = 0;
        const auto terminal = afd::consume_stream(
            chunks, {.on_progress = [&](const afd::ProgressChunk&) { ++progress_count; },
                     .on_data = [&](const afd::DataChunk&) { ++data_count; }});

        const auto& exp = tc.at("expectConsume");
        CHECK(data_count == exp.at("dataCount").get<int>());
        CHECK(progress_count == exp.at("progressCount").get<int>());
        if (exp.at("type") == "complete") {
            REQUIRE(std::holds_alternative<afd::CompleteChunk>(terminal));
            CHECK(std::get<afd::CompleteChunk>(terminal).total_chunks ==
                  exp.at("totalChunks").get<std::int64_t>());
        } else {
            REQUIRE(std::holds_alternative<afd::ErrorChunk>(terminal));
            const auto& err = std::get<afd::ErrorChunk>(terminal);
            const afd::Json wire = err;
            CHECK(err.error.code == exp.at("errorCode").get<std::string>());
            CHECK(err.chunks_before_error == exp.at("chunksBeforeError").get<std::int64_t>());
            CHECK(err.recoverable == exp.at("recoverable").get<bool>());
            if (exp.contains("retryable")) {
                CHECK(err.error.retryable == exp.at("retryable").get<bool>());
            }
            if (exp.contains("recovery")) {
                const afd::Json actual_rec = wire.at("error").contains("recovery")
                                                 ? wire.at("error").at("recovery")
                                                 : afd::Json(nullptr);
                CHECK(actual_rec == exp.at("recovery"));
            }
        }

        if (tc.contains("expectCollect")) {
            const auto collected = afd::collect_stream_data(chunks);
            REQUIRE(collected.has_value());
            CHECK(afd::Json(*collected) == tc.at("expectCollect"));
        }
    }
}
